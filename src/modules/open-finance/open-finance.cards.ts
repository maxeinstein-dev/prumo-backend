/**
 * Card check (P25, decision 3: Open Finance only checks the card; purchases and installments keep coming from the
 * invoice OFX, nothing is created here). For each Pluggy card account linked to a Prumo card:
 * - the closed bills the bank lists (GET /bills) against the Prumo invoice with the same due day: the bank total
 *   against `statementTotal` (the net purchases of the invoice window, the figure comparable with the bank);
 * - the card's balance and limit at the bank beside Prumo's, as information (Pluggy does not document what a card's
 *   balance holds).
 * - the installments of the card at the bank against Prumo's (P25 L7, open-finance.installments.ts).
 * Reads only.
 */
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { blockedText } from './open-finance.analyze.js';
import { applyIgnores, compareInstallments, invoiceMonthOf, invoiceRange, type BankRefund, type InstallmentCheck } from './open-finance.installments.js';
import { PluggyError, type PluggyBill, type PluggyClient } from './pluggy.client.js';
import type { AppLocale } from '../../shared/i18n/locale.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Installments are checked from the last closed invoice to 11 after the open one (Pluggy lists up to ~400 days ahead).
 * Older invoices are paid and their totals are already checked by the bills; on the real card they also held the
 * sheet-era rows (MaxFin), whose amounts do not match the bank's installment by installment (01/12/2026).
 */
const INSTALLMENT_MONTHS_BACK = 1;
const INSTALLMENT_MONTHS_AHEAD = 11;
/**
 * The bank is asked from one more month back: Pluggy filters by the transaction date and the check by the bill month,
 * so an installment dated before its bill's window still comes (on the real card each date fell inside its window).
 */
const BANK_EXTRA_DAYS_BACK = 31;
/** How far before the window the refunds of an old series are looked for (months). */
const MAX_REFUND_MONTHS_BACK = 24;

export const BILLS_SHOWN = 4;
const DUE_SLACK_DAYS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PrumoInvoice {
  /** 'YYYY-MM-DD' */
  dueDate: string;
  /** Reais: the net purchases of the invoice window. */
  statementTotal: number;
  state: string;
}

export interface BillLine {
  dueDate: string;
  /** Prumo invoice month ('YYYY-MM') with the same due day; null when none is near. */
  month: string | null;
  bankCents: number;
  prumoCents: number | null;
  diffCents: number | null;
  state: string | null;
}

const toCents = (reais: number | null | undefined): number | null =>
  reais === null || reais === undefined || !Number.isFinite(Number(reais)) ? null : Math.round(Number(reais) * 100);

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

const daysApart = (a: string, b: string): number => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;

export async function compareBills(bills: readonly PluggyBill[], loadInvoice: (month: string) => Promise<PrumoInvoice>): Promise<BillLine[]> {
  const recent = [...bills].sort((a, b) => b.dueDate.localeCompare(a.dueDate)).slice(0, BILLS_SHOWN);
  const lines: BillLine[] = [];
  for (const b of recent) {
    const bankCents = Math.round(b.totalAmount * 100);
    let found: { month: string; invoice: PrumoInvoice } | null = null;
    for (const month of [b.dueDate.slice(0, 7), shiftMonth(b.dueDate.slice(0, 7), -1)]) {
      const invoice = await loadInvoice(month);
      if (daysApart(invoice.dueDate, b.dueDate) <= DUE_SLACK_DAYS) {
        found = { month, invoice };
        break;
      }
    }
    if (!found) {
      lines.push({ dueDate: b.dueDate, month: null, bankCents, prumoCents: null, diffCents: null, state: null });
      continue;
    }
    const prumoCents = Math.round(found.invoice.statementTotal * 100);
    lines.push({ dueDate: b.dueDate, month: found.month, bankCents, prumoCents, diffCents: bankCents - prumoCents, state: found.invoice.state });
  }
  return lines;
}

export interface CardsDb {
  openFinanceLink: { findMany(args: unknown): Promise<Array<{ pluggyItemId: string; pluggyAccountId: string | null; accountId: string | null }>> };
  account: {
    findMany(args: unknown): Promise<
      Array<{ id: string; name: string; type: string; totalBalance: unknown; creditLimit: unknown; closingDay?: number | null; dueDay?: number | null }>
    >;
  };
  /** The series the user ignored ("Ignorar esta diferença"). */
  installmentIgnore: { findMany(args: unknown): Promise<Array<{ description: string; total: number; amountCents: number }>> };
  transaction: {
    findMany(args: unknown): Promise<
      Array<{ id: string; description: string | null; date: Date; amount: unknown; installmentNumber: number | null; totalInstallments: number | null; sourceRef?: string | null; createdAt?: Date | null }>
    >;
  };
}

export type CardCheck =
  | { prumoAccountId: string; accountName: string; blocked: string }
  | {
      prumoAccountId: string;
      accountName: string;
      blocked: null;
      card: {
        bankBalanceCents: number | null;
        prumoBalanceCents: number | null;
        bankLimitCents: number | null;
        bankAvailableCents: number | null;
        prumoLimitCents: number | null;
        closeDate: string | null;
        dueDate: string | null;
      };
      bills: BillLine[];
      /** null when the bank transactions could not be read (the bills still come). */
      installments: InstallmentCheck | null;
    };

export async function checkCards(input: {
  householdId: string;
  db: CardsDb;
  client: PluggyClient;
  loadInvoice: (accountId: string, month: string) => Promise<PrumoInvoice>;
  /** 'YYYY-MM-DD'; defaults to the UTC day. */
  today?: string;
  /** Keeps the installment check of a card (the log of differences); a failure here never breaks the check. */
  record?: (accountId: string, check: InstallmentCheck) => Promise<void>;
  /** Language of the account asking, for the "blocked" text; Portuguese when absent (the daily job). */
  locale?: AppLocale;
}): Promise<CardCheck[]> {
  const today = input.today ?? saoPauloToday();
  const links = (
    await input.db.openFinanceLink.findMany({
      where: { householdId: input.householdId, pluggyAccountId: { not: null }, accountId: { not: null } },
      select: { pluggyItemId: true, pluggyAccountId: true, accountId: true },
      orderBy: { createdAt: 'asc' },
    })
  ).filter((l) => l.pluggyAccountId && l.accountId);
  if (links.length === 0) return [];
  const accounts = await input.db.account.findMany({
    where: { id: { in: links.map((l) => l.accountId!) }, householdId: input.householdId, type: 'CREDIT' },
    select: { id: true, name: true, type: true, totalBalance: true, creditLimit: true, closingDay: true, dueDay: true },
  });

  const checks: CardCheck[] = [];
  for (const link of links) {
    const account = accounts.find((a) => a.id === link.accountId && a.type === 'CREDIT');
    if (!account) continue;
    const item = await input.client.getItem(link.pluggyItemId);
    const blocked = blockedText(item.status, item.executionStatus, input.locale);
    if (blocked) {
      checks.push({ prumoAccountId: account.id, accountName: account.name, blocked });
      continue;
    }
    const cards = await input.client.listCards(link.pluggyItemId);
    const card = cards.find((c) => c.id === link.pluggyAccountId);
    const installments = await checkInstallments(input.db, input.client, input.householdId, account, link.pluggyAccountId!, today);
    if (installments && input.record) {
      try {
        await input.record(account.id, installments);
      } catch {
        // The log only helps to look back: the screen still gets its check.
      }
    }
    const bills = await compareBills(await input.client.listBills(link.pluggyAccountId!), (month) => input.loadInvoice(account.id, month));
    checks.push({
      prumoAccountId: account.id,
      accountName: account.name,
      blocked: null,
      card: {
        bankBalanceCents: toCents(card?.balance),
        prumoBalanceCents: toCents(account.totalBalance as number),
        bankLimitCents: toCents(card?.creditLimit),
        bankAvailableCents: toCents(card?.availableCreditLimit),
        prumoLimitCents: toCents(account.creditLimit as number),
        closeDate: card?.closeDate ?? null,
        dueDate: card?.dueDate ?? null,
      },
      bills,
      installments,
    });
  }
  return checks;
}

async function checkInstallments(
  db: CardsDb,
  client: PluggyClient,
  householdId: string,
  account: { id: string; closingDay?: number | null; dueDay?: number | null },
  pluggyAccountId: string,
  today: string,
): Promise<InstallmentCheck | null> {
  const closingDay = effectiveClosingDay(account);
  const openMonth = invoiceMonthOf(today, closingDay);
  const fromMonth = shiftMonth(openMonth, -INSTALLMENT_MONTHS_BACK);
  const toMonth = shiftMonth(openMonth, INSTALLMENT_MONTHS_AHEAD);
  const range = invoiceRange(fromMonth, toMonth, closingDay);
  const bankFrom = new Date(Date.parse(`${range.from}T00:00:00.000Z`) - BANK_EXTRA_DAYS_BACK * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let bankRows;
  try {
    bankRows = await client.listTransactions(pluggyAccountId, { from: bankFrom, to: range.to });
  } catch (error) {
    // The bank could not answer: the bills still come. Anything else is a bug and is not hidden.
    if (error instanceof PluggyError) return null;
    throw error;
  }
  const rows = await db.transaction.findMany({
    where: {
      householdId,
      accountId: account.id,
      type: 'EXPENSE',
      totalInstallments: { gt: 1 },
      installmentNumber: { not: null },
      date: { gte: new Date(`${range.from}T00:00:00.000Z`), lte: new Date(`${range.to}T00:00:00.000Z`) },
    },
    select: { id: true, description: true, date: true, amount: true, installmentNumber: true, totalInstallments: true, sourceRef: true, createdAt: true },
    orderBy: [{ date: 'asc' }, { id: 'asc' }],
  });
  const prumo = rows.map((r) => ({
    id: r.id,
    description: r.description ?? '',
    date: r.date.toISOString().slice(0, 10),
    amountCents: Math.abs(Math.round(Number(r.amount) * 100)),
    number: r.installmentNumber!,
    total: r.totalInstallments!,
    sourceRef: r.sourceRef ?? null,
    createdAt: r.createdAt ? r.createdAt.toISOString() : null,
  }));
  const bank = bankRows
    .filter((t) => t.type === 'DEBIT' && t.installment)
    .map((t) => ({
      id: t.id,
      description: t.description,
      amountCents: Math.abs(Math.round(t.amount * 100)),
      number: t.installment!.number,
      total: t.installment!.total,
      billMonth: t.installment!.billMonth,
      status: t.status,
      date: t.date,
    }));
  // The credits of the bank (refunds): the installments of a cancelled purchase may still be listed by the bank.
  const toRefunds = (rowsOf: typeof bankRows): BankRefund[] =>
    rowsOf
      .filter((t) => t.type === 'CREDIT' && t.amount > 0)
      .map((t) => ({ id: t.id, description: t.description, amountCents: Math.round(t.amount * 100), date: t.date }));
  const compare = (bankRefunds: BankRefund[], prumoRefunds: BankRefund[]) =>
    compareInstallments({
      prumo,
      bank,
      bankRefunds,
      prumoRefunds,
      closingDay,
      dueDay: account.dueDay ?? null,
      today,
      fromMonth,
      toMonth,
    });
  let bankRefunds = toRefunds(bankRows);
  let prumoRefunds: BankRefund[] = [];
  let check = compare(bankRefunds, prumoRefunds);

  // An installment only at the bank may come from a purchase older than the window (a refund of it is older too): look
  // for the refunds from the month the series started, at the bank and in Prumo (isRefund rows with the same amount).
  const onlyBank = check.divergences.filter((d) => d.kind === 'ONLY_BANK' && d.bankMonth);
  if (onlyBank.length > 0) {
    const earliestMonth = onlyBank
      .map((d) => shiftMonth(d.bankMonth!, -(d.number - 1) - 1))
      .sort()[0];
    const floor = shiftMonth(fromMonth, -MAX_REFUND_MONTHS_BACK);
    const startDay = `${(earliestMonth < floor ? floor : earliestMonth)}-01`;
    if (startDay < bankFrom) {
      try {
        const older = await client.listTransactions(pluggyAccountId, { from: startDay, to: bankFrom });
        bankRefunds = [...bankRefunds, ...toRefunds(older)];
      } catch (error) {
        if (!(error instanceof PluggyError)) throw error; // the older credits are a help: without them the first answer stands
      }
    }
    const own = await db.transaction.findMany({
      where: { householdId, accountId: account.id, type: 'INCOME', isRefund: true, date: { gte: new Date(`${startDay < bankFrom ? startDay : bankFrom}T00:00:00.000Z`) } },
      select: { id: true, description: true, date: true, amount: true },
      orderBy: [{ date: 'asc' }, { id: 'asc' }],
    });
    prumoRefunds = own.map((r) => ({
      id: r.id,
      description: r.description ?? '',
      amountCents: Math.abs(Math.round(Number(r.amount) * 100)),
      date: r.date.toISOString().slice(0, 10),
    }));
    check = compare(bankRefunds, prumoRefunds);
  }
  const ignored = await db.installmentIgnore.findMany({
    where: { householdId, accountId: account.id },
    select: { description: true, total: true, amountCents: true },
  });
  return applyIgnores(check, ignored);
}
