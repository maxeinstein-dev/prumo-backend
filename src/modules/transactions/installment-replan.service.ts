/**
 * P48 04 and 05: `PUT /transactions/:transactionId/installment-plan`. A card purchase gets another number of installments
 * (in cash -> N, N -> in cash, N -> M), with a preview computed here (the screen only shows it).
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
 * - P48 06: a paid invoice whose amount would change (the purchase's own invoice included) is refused (409 with the list
 *   `paidInvoices`) unless the body says `acknowledgePaidInvoices: true`. Then it is written and the payment is never
 *   touched: the invoice keeps a credit (it covers the next invoices) or a difference to pay, by the one invoice calculation.
 * - P48 05, a purchase already in installments, from any of its installments: installment 1 is the kept row (it takes
 *   the total, or the new installment 1, and the new plan fields, or none in cash); installments 2..N leave through the
 *   one delete (`deleteTransaction` inside this database transaction) and the new ones are born as above. The refunds
 *   linked to an installment that leaves move to the kept row. Refused (409, nothing written) when the series is not
 *   whole, was edited by hand (another account, category or split) or an installment that leaves carries a reconciled bank
 *   line, a capture or a settlement (installment-replan.ts, `seriesProblem`). The same number of installments changes
 *   nothing.
 * - P50 14, `installmentAmountCents`: every installment is that amount (as the bank charges it) and the total of the
 *   purchase becomes N x installment; description, date, category, proportional split and references stay. The preview
 *   answers the total before and after. A change of the total over 5 cents per installment is refused (409
 *   INSTALLMENT_PLAN_TOTAL_CHANGE) unless the body says `acknowledgeTotalChange: true`. The card then moves by exactly
 *   the change (checked at the end, like the equal total without it). The same number of installments with other
 *   amounts is written too (a series of 29,00 + 28,99 that the bank charges 2 x 29,00).
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { AccountType } from '../../shared/enums/index.js';
import { recalculateCreditCardLimit, updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import { saoPauloTodayDate } from '../../shared/utils/sao-paulo-today.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { isProportional, recalculateSharesOnAmountEdit, scaleParts } from '../people/shares.service.js';
import { storedToCents } from '../people/money.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';
import { calculateCreditCardInvoice } from './credit-card-invoice.service.js';
import { futureInstallmentRef, installmentPlan, invoiceMonthOfDay, seriesProblem, totalAdjustLimitCents, totalAdjustWithinLimit, type InstallmentPlanRow } from './installment-replan.js';
import { isPlainPurchase, PURCHASE_FACTS_SELECT } from './refund-link.js';
import { createInstallmentRowsInTx, deleteTransaction } from './transactions.service.js';

export type InvoiceState = 'open' | 'closed' | 'paid';

export interface InstallmentPlanResult {
  transactionId: string;
  preview: boolean;
  installments: number;
  /** The new plan id; null in a preview. */
  installmentId: string | null;
  /** Total of the purchase after the plan, in reais (it only changes with installmentAmountCents, P50 14). */
  total: number;
  /** P50 14: total of the purchase now, in reais, and what the plan changes (total - totalBefore; 0 without installmentAmountCents). */
  totalBefore: number;
  totalAdjustment: number;
  /** P50 14: the most the total may change without acknowledgeTotalChange, in reais. */
  totalAdjustLimit: number;
  rows: Array<{ number: number; amount: number; date: string; invoiceMonth: string; invoiceState: InvoiceState }>;
  /** Paid invoices whose amount would change: before and after, in reais. */
  paidInvoices: Array<{ month: string; before: number; after: number; difference: number }>;
  /** Ids of the installments, in order (installment 1 is the original row); empty in a preview. */
  transactionIds: string[];
  /** P48 05: what the purchase is now (1 installment when in cash), so the screen says what leaves and what comes in. */
  current: { installments: number; rows: Array<{ number: number; amount: number; date: string; invoiceMonth: string }> };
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
  shares: { select: { personId: true, direction: true } },
  _count: { select: { splits: true, externalRefs: true, capturedNotifications: true, capturePayments: true } },
} as const;

type Row = Prisma.TransactionGetPayload<{ select: typeof ROW_SELECT }>;

const fromCents = (cents: number) => cents / 100;
const monthOf = (month: string) => ({ year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) });

/** The refusals that only depend on one row of the purchase (before any plan is computed). */
function assertReplannable(row: Row): asserts row is Row & { account: NonNullable<Row['account']> } {
  if (!isPlainPurchase(row) || row.recurringTransactionId || !row.paid) {
    throw new CodedError('INSTALLMENT_PLAN_NOT_PURCHASE', 'Only a plain purchase (not an income, a refund, a transfer, an invoice payment, an expense paid by another person or an occurrence of a recurrence) can be split in installments');
  }
  if (!row.account || row.account.type !== AccountType.CREDIT) {
    throw new CodedError('INSTALLMENT_ONLY_CARD', 'Installments are only for a credit card account');
  }
  if (row.isSplit || row._count.splits > 0) {
    throw new CodedError('INSTALLMENT_PLAN_SPLIT_NOT_PROPORTIONAL', 'Remove the split of this purchase between members before splitting it in installments');
  }
}

const sharesKey = (row: Row) => row.shares.map((s) => `${s.personId}:${s.direction}`).sort().join('|');

/**
 * The rows of the purchase of `transactionId`, installment 1 first: the row itself when in cash, its whole series (the
 * expenses with its plan id in the household) otherwise. Every refusal is checked here, so the preview refuses too.
 */
async function purchaseRows(db: Prisma.TransactionClient | typeof prisma, transactionId: string, householdId: string): Promise<Array<Row & { account: NonNullable<Row['account']> }>> {
  const row = await db.transaction.findFirst({ where: { id: transactionId, householdId }, select: ROW_SELECT });
  if (!row) throw new NotFoundError('Transaction');
  assertReplannable(row);
  if (!row.installmentId) return [row];
  const series = await db.transaction.findMany({
    where: { householdId, installmentId: row.installmentId, type: row.type },
    select: ROW_SELECT,
    orderBy: [{ installmentNumber: 'asc' }, { id: 'asc' }],
  });
  const problem = seriesProblem(
    series.map((r) => ({
      id: r.id,
      installmentNumber: r.installmentNumber,
      totalInstallments: r.totalInstallments,
      accountId: r.account?.id ?? null,
      categoryName: r.categoryName,
      bankLine: r._count.externalRefs > 0,
      capture: r._count.capturedNotifications > 0 || r._count.capturePayments > 0,
      settlement: r.settlement !== null,
      sharesKey: sharesKey(r),
    })),
  );
  if (problem) {
    const why = {
      INSTALLMENT_PLAN_SERIES_INCOMPLETE: 'The series of installments is not whole (it starts in the middle): it cannot be replanned',
      INSTALLMENT_PLAN_SERIES_MIXED: 'The installments are in different accounts, categories or splits: make them equal first',
      INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE: 'The bank already showed an installment that would leave',
      INSTALLMENT_PLAN_INSTALLMENT_CAPTURE: 'An installment that would leave came from a capture',
      INSTALLMENT_PLAN_INSTALLMENT_SETTLEMENT: 'An installment that would leave is linked to a settlement with a person',
    }[problem.code];
    throw new CodedError(problem.code, why, problem.params);
  }
  for (const r of series) assertReplannable(r);
  return series as Array<Row & { account: NonNullable<Row['account']> }>;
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

/** How much each invoice changes (cents): every current row leaves the invoice of its date, the new installments enter theirs. */
function invoiceDeltas(current: Array<{ cents: number; invoiceMonth: string }>, plan: InstallmentPlanRow[]): Map<string, number> {
  const deltas = new Map<string, number>();
  for (const row of current) deltas.set(row.invoiceMonth, (deltas.get(row.invoiceMonth) ?? 0) - row.cents);
  for (const row of plan) deltas.set(row.invoiceMonth, (deltas.get(row.invoiceMonth) ?? 0) + row.amountCents);
  return deltas;
}

export async function replanInstallments(transactionId: string, householdId: string, input: { installments: number; preview?: boolean; acknowledgePaidInvoices?: boolean; installmentAmountCents?: number; acknowledgeTotalChange?: boolean }): Promise<InstallmentPlanResult> {
  const preview = input.preview === true;
  const rows = await purchaseRows(prisma, transactionId, householdId);
  const kept = rows[0]!;
  const card = kept.account;
  const closingDay = effectiveClosingDay(card);
  const currentCount = kept.installmentId ? rows.length : 1;
  const current = rows.map((r) => {
    const date = r.date.toISOString().slice(0, 10);
    return { number: r.installmentNumber ?? 1, cents: Math.abs(storedToCents(r.amount)), date, invoiceMonth: invoiceMonthOfDay(date, closingDay) };
  });
  const totalCents = current.reduce((sum, r) => sum + r.cents, 0);
  const keptCents = current[0]!.cents;
  const purchaseDay = current[0]!.date;
  const plan = installmentPlan({
    totalCents,
    installments: input.installments,
    date: purchaseDay,
    closingDay,
    ...(input.installmentAmountCents !== undefined ? { installmentAmountCents: input.installmentAmountCents } : {}),
  });
  const planCents = plan.reduce((sum, r) => sum + r.amountCents, 0);
  const adjustCents = planCents - totalCents;
  if (plan.some((r) => r.amountCents < 1)) {
    throw new CodedError('INSTALLMENT_AMOUNT_TOO_SMALL', 'The amount is too small to be divided in that many installments');
  }

  const deltas = invoiceDeltas(current, plan);
  const states = await invoiceStates(householdId, card, [...new Set([...deltas.keys(), ...plan.map((r) => r.invoiceMonth)])]);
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
    total: fromCents(planCents),
    totalBefore: fromCents(totalCents),
    totalAdjustment: fromCents(adjustCents),
    totalAdjustLimit: fromCents(totalAdjustLimitCents(input.installments)),
    rows: plan.map((r) => ({ number: r.number, amount: fromCents(r.amountCents), date: r.date, invoiceMonth: r.invoiceMonth, invoiceState: states.get(r.invoiceMonth)!.state })),
    paidInvoices,
    transactionIds: [],
    current: { installments: currentCount, rows: current.map((r) => ({ number: r.number, amount: fromCents(r.cents), date: r.date, invoiceMonth: r.invoiceMonth })) },
  };
  if (preview) return result;
  // The same number of installments with the same amounts: nothing to change, nothing written
  const sameAmounts = current.length === plan.length && current.every((r, i) => r.cents === plan[i]!.amountCents);
  if (input.installments === currentCount && (input.installmentAmountCents === undefined || sameAmounts)) return { ...result, installmentId: kept.installmentId, transactionIds: rows.map((r) => r.id) };

  if (paidInvoices.length > 0 && input.acknowledgePaidInvoices !== true) {
    const first = paidInvoices[0]!;
    throw new CodedError('INSTALLMENT_PLAN_PAID_INVOICE', 'An invoice that was already paid would change: confirm it (acknowledgePaidInvoices) to save', {
      month: first.month,
      count: paidInvoices.length,
      before: first.before,
      after: first.after,
      difference: first.difference,
      paidInvoices,
    });
  }

  if (input.installmentAmountCents !== undefined && !totalAdjustWithinLimit(totalCents, input.installments, input.installmentAmountCents) && input.acknowledgeTotalChange !== true) {
    throw new CodedError('INSTALLMENT_PLAN_TOTAL_CHANGE', 'The installments of the bank change the total of the purchase by more than the limit: confirm it (acknowledgeTotalChange) to save', {
      before: fromCents(totalCents),
      after: fromCents(planCents),
      difference: fromCents(adjustCents),
      limit: fromCents(totalAdjustLimitCents(input.installments)),
    });
  }

  const rowIds = rows.map((r) => r.id);
  const leaving = rowIds.slice(1);
  const futureRefs = plan.slice(1).map((r) => futureInstallmentRef(kept.sourceRef, r.number));
  const taken = futureRefs.filter((ref): ref is string => ref !== null);
  if (taken.length > 0 && (await prisma.transaction.count({ where: { householdId, sourceRef: { in: taken }, id: { notIn: rowIds } } })) > 0) {
    throw new CodedError('INSTALLMENT_PLAN_REF_TAKEN', 'An installment of this purchase already exists (it came from the bank): reconcile it instead');
  }

  const installmentId = plan.length > 1 ? `inst:${randomUUID()}` : null;
  const ids = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      // The card first, then the rows in id order (the order every writer of the card uses), then the rows are read again
      await lockAccountsInOrder(tx, [card.id]);
      const sortedIds = [...rowIds].sort();
      await tx.$queryRaw`SELECT id FROM transactions WHERE id IN (${Prisma.join(sortedIds.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
      const fresh = await purchaseRows(tx, transactionId, householdId);
      const freshCents = fresh.reduce((sum, r) => sum + Math.abs(storedToCents(r.amount)), 0);
      if (
        fresh.map((r) => r.id).join() !== rowIds.join() ||
        freshCents !== totalCents ||
        fresh[0]!.date.getTime() !== kept.date.getTime() ||
        fresh.some((r) => r.account.id !== card.id)
      ) {
        throw new CodedError('TRANSACTION_CHANGED_ELSEWHERE', 'The purchase changed meanwhile; reload and try again.');
      }

      const allShares = await tx.transactionShare.findMany({ where: { householdId, transactionId: { in: rowIds } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      const byRowAndDirection = (id: string) =>
        (['THEY_OWE_ME', 'I_OWE_THEM'] as const).map((d) => allShares.filter((s) => s.transactionId === id && s.direction === d)).filter((list) => list.length > 0);
      if (rowIds.some((id) => byRowAndDirection(id).some((list) => !isProportional(list)))) {
        throw new CodedError('INSTALLMENT_PLAN_SPLIT_NOT_PROPORTIONAL', 'The split of this purchase was typed as exact amounts: undo it before splitting the purchase in installments');
      }
      // The split of installment 1 is the model of every new installment (the others have the same people, seriesProblem)
      const directions = byRowAndDirection(kept.id);
      // The parts of every installment, before anything is written: each one must still fit (at least one cent each)
      const sharesOf = plan.map((p) =>
        directions.flatMap((list) => {
          const scaled = scaleParts(list.map((s) => storedToCents(s.amount)), keptCents, p.amountCents);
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

      // P48 05: the installments that leave hand their refunds to the kept row, then go through the one delete
      if (leaving.length > 0) {
        await tx.transaction.updateMany({ where: { householdId, refundOfTransactionId: { in: leaving } }, data: { refundOfTransactionId: kept.id } });
        for (const id of leaving) await deleteTransaction(id, householdId, { tx });
      }

      // Installment 1: the same row, with its own amount and the plan fields (none in cash)
      await tx.transaction.update({
        where: { id: kept.id },
        data: {
          amount: new Prisma.Decimal(plan[0]!.amountCents).div(100),
          installmentId,
          installmentNumber: installmentId ? 1 : null,
          totalInstallments: installmentId ? input.installments : null,
        },
      });
      if (directions.length > 0 && plan[0]!.amountCents !== keptCents) {
        await recalculateSharesOnAmountEdit(tx, householdId, kept.id, fromCents(keptCents), fromCents(plan[0]!.amountCents));
      }
      // What installment 1 gained or lost moves the card debt here; the installments that left and the ones born below
      // move it themselves: no net change
      if (plan[0]!.amountCents !== keptCents) {
        await updateBalanceForNormalTransaction(tx, card.id, fromCents(plan[0]!.amountCents - keptCents));
        await recalculateCreditCardLimit(tx, card.id);
      }

      const created =
        plan.length > 1
          ? await createInstallmentRowsInTx(tx, {
              householdId,
              account: { id: card.id, type: card.type },
              categoryName: kept.categoryName!,
              description: kept.description ?? undefined,
              notes: kept.notes ?? undefined,
              installmentId: installmentId!,
              totalInstallments: input.installments,
              rows: plan.slice(1).map((p, i) => ({ installmentNumber: p.number, amountCents: p.amountCents, date: new Date(`${p.date}T00:00:00.000Z`), sourceRef: futureRefs[i]! })),
            })
          : [];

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

      // The card must end exactly where it was, moved only by the change of the total (P50 14; none without
      // installmentAmountCents). A failure rolls everything back. The limit is floored at zero, so it is only checked
      // when it was not there and is not there.
      const cardAfter = await tx.account.findUniqueOrThrow({ where: { id: card.id }, select: { balance: true, totalBalance: true, availableBalance: true, availableLimit: true } });
      const expectedMove = { balance: adjustCents, totalBalance: adjustCents, availableBalance: adjustCents, availableLimit: -adjustCents } as const;
      for (const key of ['balance', 'totalBalance', 'availableBalance', 'availableLimit'] as const) {
        const before = storedToCents(cardBefore[key] ?? 0);
        const after = storedToCents(cardAfter[key] ?? 0);
        if (key === 'availableLimit' && adjustCents !== 0 && (before === 0 || after === 0)) continue;
        if (after - before !== expectedMove[key]) {
          throw new Error(`installment plan moved the card ${key}: ${String(cardBefore[key])} -> ${String(cardAfter[key])}`);
        }
      }
      return [kept.id, ...created];
    },
    { maxWait: 10_000, timeout: 60_000 },
  );

  return { ...result, installmentId, transactionIds: ids };
}
