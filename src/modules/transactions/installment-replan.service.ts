/**
 * P48 04: `PUT /transactions/:transactionId/installment-plan`. A card purchase made in cash becomes a purchase in N
 * installments, with a preview computed here (the screen only shows it).
 *
 * - The original row BECOMES installment 1: it is updated (amount of installment 1, a new `inst:<uuid>` plan, number 1
 *   of N), never recreated, so everything linked to it stays where it is (bank lines, the capture it came from,
 *   `sourceRef`, reference month, split, linked refunds). Its date does not change.
 * - Installments 2..N are born by `createInstallmentRowsInTx`, from the one rule of P31 (installment-replan.ts), with the
 *   description, category and notes of the purchase and the future shape of its reference.
 * - A split that follows the amount (percent, equal, shares) is recalculated on installment 1 and copied to the others;
 *   an exact split (or one with no recorded way) is refused.
 * - The total does not change, so the card balance and limit must end where they were: checked at the end, inside the
 *   ONE database transaction (a failure leaves nothing half done).
 * - Refused until ticket 06: any paid invoice whose amount would change (the purchase's own invoice included).
 * - Refused until ticket 05: a purchase that is already in installments.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { AccountType } from '../../shared/enums/index.js';
import { updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import { saoPauloTodayDate } from '../../shared/utils/sao-paulo-today.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { isProportional, recalculateSharesOnAmountEdit, scaleParts } from '../people/shares.service.js';
import { storedToCents } from '../people/money.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';
import { calculateCreditCardInvoice } from './credit-card-invoice.service.js';
import { futureInstallmentRef, installmentPlan, type InstallmentPlanRow } from './installment-replan.js';
import { isPlainPurchase, PURCHASE_FACTS_SELECT } from './refund-link.js';
import { createInstallmentRowsInTx } from './transactions.service.js';

export type InvoiceState = 'open' | 'closed' | 'paid';

export interface InstallmentPlanResult {
  transactionId: string;
  preview: boolean;
  installments: number;
  /** The new plan id; null in a preview. */
  installmentId: string | null;
  /** Total of the purchase, in reais (it does not change). */
  total: number;
  rows: Array<{ number: number; amount: number; date: string; invoiceMonth: string; invoiceState: InvoiceState }>;
  /** Paid invoices whose amount would change: before and after, in reais. */
  paidInvoices: Array<{ month: string; before: number; after: number; difference: number }>;
  /** Ids of the installments, in order (installment 1 is the original row); empty in a preview. */
  transactionIds: string[];
}

const ROW_SELECT = {
  id: true,
  householdId: true,
  amount: true,
  date: true,
  description: true,
  notes: true,
  categoryName: true,
  sourceRef: true,
  paid: true,
  isSplit: true,
  recurringTransactionId: true,
  installmentId: true,
  installmentNumber: true,
  totalInstallments: true,
  ...PURCHASE_FACTS_SELECT,
  account: { select: { id: true, type: true, closingDay: true, dueDay: true } },
  _count: { select: { splits: true } },
} as const;

type Row = Prisma.TransactionGetPayload<{ select: typeof ROW_SELECT }>;

const fromCents = (cents: number) => cents / 100;
const monthOf = (month: string) => ({ year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) });

/** The refusals that only depend on the row itself (before any plan is computed). */
function assertReplannable(row: Row): asserts row is Row & { account: NonNullable<Row['account']> } {
  if (!isPlainPurchase(row) || row.recurringTransactionId || !row.paid) {
    throw new CodedError('INSTALLMENT_PLAN_NOT_PURCHASE', 'Only a plain purchase (not an income, a refund, a transfer, an invoice payment, an expense paid by another person or an occurrence of a recurrence) can be split in installments');
  }
  if (!row.account || row.account.type !== AccountType.CREDIT) {
    throw new CodedError('INSTALLMENT_ONLY_CARD', 'Installments are only for a credit card account');
  }
  if (row.installmentId || row.installmentNumber || row.totalInstallments) {
    throw new CodedError('INSTALLMENT_PLAN_ALREADY_INSTALLMENTS', 'This purchase is already in installments');
  }
  if (row.isSplit || row._count.splits > 0) {
    throw new CodedError('INSTALLMENT_PLAN_SPLIT_NOT_PROPORTIONAL', 'Remove the split of this purchase between members before splitting it in installments');
  }
}

/**
 * State of each invoice of the plan, and what a paid one is now. An invoice whose closing day has not come is open
 * without reading anything; a closed one is read from the one calculation of the invoice.
 */
async function invoiceStates(householdId: string, card: NonNullable<Row['account']>, months: string[]) {
  const closingDay = effectiveClosingDay(card);
  const today = dayString(saoPauloTodayDate());
  const states = new Map<string, { state: InvoiceState; statementCents: number }>();
  for (const month of new Set(months)) {
    const { year, month: m } = monthOf(month);
    const window = creditCardInvoiceWindow(year, m, closingDay);
    if (today <= dayString(window.end)) {
      states.set(month, { state: 'open', statementCents: 0 });
      continue;
    }
    const invoice = await calculateCreditCardInvoice(card.id, month, householdId, { limit: 1 });
    const data = invoice.data as { state: InvoiceState; statementTotal: number };
    states.set(month, { state: data.state, statementCents: Math.round(data.statementTotal * 100) });
  }
  return states;
}

/** How much each invoice changes (cents): the whole purchase leaves the invoice of its date, the installments enter theirs. */
function invoiceDeltas(totalCents: number, originalMonth: string, plan: InstallmentPlanRow[]): Map<string, number> {
  const deltas = new Map<string, number>([[originalMonth, -totalCents]]);
  for (const row of plan) deltas.set(row.invoiceMonth, (deltas.get(row.invoiceMonth) ?? 0) + row.amountCents);
  return deltas;
}

export async function replanInstallments(transactionId: string, householdId: string, input: { installments: number; preview?: boolean }): Promise<InstallmentPlanResult> {
  const preview = input.preview === true;
  const row = await prisma.transaction.findFirst({ where: { id: transactionId, householdId }, select: ROW_SELECT });
  if (!row) throw new NotFoundError('Transaction');
  assertReplannable(row);

  const card = row.account;
  const closingDay = effectiveClosingDay(card);
  const totalCents = Math.abs(storedToCents(row.amount));
  const purchaseDay = row.date.toISOString().slice(0, 10);
  const plan = installmentPlan({ totalCents, installments: input.installments, date: purchaseDay, closingDay });
  if (plan.some((r) => r.amountCents < 1)) {
    throw new CodedError('INSTALLMENT_AMOUNT_TOO_SMALL', 'The amount is too small to be divided in that many installments');
  }

  // The invoice of the purchase is the invoice of installment 1 (same date): it goes from the total to installment 1.
  const deltas = invoiceDeltas(totalCents, plan[0]!.invoiceMonth, plan);
  const states = await invoiceStates(householdId, card, [...deltas.keys()]);
  const paidInvoices = [...deltas.entries()]
    .filter(([month, delta]) => delta !== 0 && states.get(month)!.state === 'paid')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, delta]) => {
      const before = states.get(month)!.statementCents;
      return { month, before: fromCents(before), after: fromCents(before + delta), difference: fromCents(delta) };
    });

  const result: InstallmentPlanResult = {
    transactionId,
    preview,
    installments: input.installments,
    installmentId: null,
    total: fromCents(totalCents),
    rows: plan.map((r) => ({ number: r.number, amount: fromCents(r.amountCents), date: r.date, invoiceMonth: r.invoiceMonth, invoiceState: states.get(r.invoiceMonth)!.state })),
    paidInvoices,
    transactionIds: [],
  };
  if (preview) return result;

  if (paidInvoices.length > 0) {
    throw new CodedError('INSTALLMENT_PLAN_PAID_INVOICE', 'An invoice that was already paid would change: this is not accepted yet', {
      month: paidInvoices[0]!.month,
      count: paidInvoices.length,
    });
  }

  const futureRefs = plan.slice(1).map((r) => futureInstallmentRef(row.sourceRef, r.number));
  const taken = futureRefs.filter((ref): ref is string => ref !== null);
  if (taken.length > 0 && (await prisma.transaction.count({ where: { householdId, sourceRef: { in: taken } } })) > 0) {
    throw new CodedError('INSTALLMENT_PLAN_REF_TAKEN', 'An installment of this purchase already exists (it came from the bank): reconcile it instead');
  }

  const installmentId = `inst:${randomUUID()}`;
  const ids = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      // The card first, then the row (the order every writer of the card uses), then the row is read again
      await lockAccountsInOrder(tx, [card.id]);
      await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE`;
      const fresh = await tx.transaction.findFirst({ where: { id: transactionId, householdId }, select: ROW_SELECT });
      if (!fresh) throw new NotFoundError('Transaction');
      assertReplannable(fresh);
      if (storedToCents(fresh.amount) !== storedToCents(row.amount) || fresh.date.getTime() !== row.date.getTime() || fresh.account.id !== card.id) {
        throw new CodedError('TRANSACTION_CHANGED_ELSEWHERE', 'The purchase changed meanwhile; reload and try again.');
      }

      const shares = await tx.transactionShare.findMany({ where: { householdId, transactionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      const directions = (['THEY_OWE_ME', 'I_OWE_THEM'] as const).map((d) => shares.filter((s) => s.direction === d)).filter((list) => list.length > 0);
      if (directions.some((list) => !isProportional(list))) {
        throw new CodedError('INSTALLMENT_PLAN_SPLIT_NOT_PROPORTIONAL', 'The split of this purchase was typed as exact amounts: undo it before splitting the purchase in installments');
      }
      // The parts of every installment, before anything is written: each one must still fit (at least one cent each)
      const sharesOf = plan.map((p) =>
        directions.flatMap((list) => {
          const scaled = scaleParts(list.map((s) => storedToCents(s.amount)), totalCents, p.amountCents);
          if (!scaled.fits) {
            throw new CodedError('SPLIT_AMOUNT_TOO_SMALL', 'An installment is too small for the parts of this split. Remove the shares first.', {
              amount: fromCents(p.amountCents),
              parts: list.length,
              direction: list[0]!.direction,
            });
          }
          return list.map((s, i) => ({ share: s, cents: scaled.cents[i]! }));
        }),
      );

      const cardBefore = await tx.account.findUniqueOrThrow({ where: { id: card.id }, select: { balance: true, totalBalance: true, availableBalance: true, availableLimit: true } });

      // Installment 1: the same row, with its own amount and the plan fields
      await tx.transaction.update({
        where: { id: transactionId },
        data: { amount: new Prisma.Decimal(plan[0]!.amountCents).div(100), installmentId, installmentNumber: 1, totalInstallments: input.installments },
      });
      if (directions.length > 0) await recalculateSharesOnAmountEdit(tx, householdId, transactionId, fromCents(totalCents), fromCents(plan[0]!.amountCents));
      // What left installment 1 leaves the card debt here and comes back with installments 2..N below: no net change
      await updateBalanceForNormalTransaction(tx, card.id, -fromCents(totalCents - plan[0]!.amountCents));

      const created = await createInstallmentRowsInTx(tx, {
        householdId,
        account: { id: card.id, type: card.type },
        categoryName: fresh.categoryName!,
        description: fresh.description ?? undefined,
        notes: fresh.notes ?? undefined,
        installmentId,
        totalInstallments: input.installments,
        rows: plan.slice(1).map((p, i) => ({ installmentNumber: p.number, amountCents: p.amountCents, date: new Date(`${p.date}T00:00:00.000Z`), sourceRef: futureRefs[i]! })),
      });

      for (let i = 1; i < plan.length; i++) {
        const parts = sharesOf[i]!;
        if (parts.length === 0) continue;
        await tx.transactionShare.createMany({
          data: parts.map(({ share, cents }) => ({
            householdId,
            transactionId: created[i - 1]!,
            personId: share.personId,
            direction: share.direction,
            amount: new Prisma.Decimal(cents).div(100),
            source: share.source,
            strategy: share.strategy,
            note: share.note,
          })),
        });
      }

      // The total did not change: the card must end exactly where it was (a failure rolls everything back)
      const cardAfter = await tx.account.findUniqueOrThrow({ where: { id: card.id }, select: { balance: true, totalBalance: true, availableBalance: true, availableLimit: true } });
      for (const key of ['balance', 'totalBalance', 'availableBalance', 'availableLimit'] as const) {
        if (storedToCents(cardBefore[key] ?? 0) !== storedToCents(cardAfter[key] ?? 0)) {
          throw new Error(`installment plan moved the card ${key}: ${String(cardBefore[key])} -> ${String(cardAfter[key])}`);
        }
      }
      return [transactionId, ...created];
    },
    { maxWait: 10_000, timeout: 60_000 },
  );

  return { ...result, installmentId, transactionIds: ids };
}

