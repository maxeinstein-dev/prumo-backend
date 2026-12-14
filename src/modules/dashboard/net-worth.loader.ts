import { prisma } from '../../shared/db/prisma.js';
import { AccountType, TransactionType } from '../../shared/enums/index.js';
import { isCashAccountType } from '../accounts/money-definitions.js';
import { invoicePaymentCardId, invoicePaymentOfCardWhere, isInvoicePayment, withoutPaymentMarkerWhere } from '../transactions/invoice-payment-link.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { buildFgtsForecast, fgtsBalanceOfMonth } from '../payroll/payroll-events.js';
import { employmentInclude, toEmploymentData } from '../payroll/payroll.links.js';
import { saoPauloToday, saoPauloTodayDate } from '../../shared/utils/sao-paulo-today.js';
import { SETTLEMENT_LINK, isPaidSettlement, isSettlement } from '../transactions/settlement-income.js';
import { listPositions, loadAccount } from '../investments/investments.service.js';
import {
  buildNetWorth,
  lastDayOfMonth,
  monthsEndingAt,
  toNetWorthResponse,
  type CardInput,
  type CashAccountInput,
  type Effect,
  type FgtsInput,
  type InvestmentAccountInput,
  type MonthFlows,
  type NetWorthResponse,
} from './net-worth.js';

/** Opening-balance and manual-adjustment entries (see accounts.service adjustBalance): not income or expense of the month. */
const ADJUSTMENT_NOTE_PREFIX = 'Previous balance:';

const cents = (d: { toNumber(): number }): number => Math.round(d.toNumber() * 100);

/**
 * Extension point for the reserves (savings goals) that live outside the accounts: cents by month. Nothing is
 * registered yet, so reserves count as zero. A reserve kept inside an account is already in the balance of that account.
 */
export type ReservesProvider = (householdId: string, months: readonly string[]) => Promise<ReadonlyMap<string, number>>;
export const noReserves: ReservesProvider = async () => new Map();

export interface NetWorthParams {
  householdId: string;
  months: number;
  today?: Date;
  reserves?: ReservesProvider;
}

interface Row {
  type: string;
  amount: { toNumber(): number };
  date: Date;
  accountId: string | null;
  fromAccountId: string | null;
  toAccountId: string | null;
  attachmentUrl: string | null;
  invoicePaymentAccountId?: string | null;
  notes: string | null;
  categoryName: string | null;
  /** Parent of an expense split between members: on an account, but each member paid from their own. */
  isSplit?: boolean | null;
}

/** Signed effect of a paid row on the balance of `accountId` (null when it does not touch that account). */
export function effectOn(row: Row, accountId: string): number | null {
  if (row.isSplit) return null; // the parent of a split never moved the balance of its account
  const amount = cents(row.amount);
  if (row.type === TransactionType.INCOME) return row.accountId === accountId ? amount : null;
  if (row.type === TransactionType.EXPENSE) return row.accountId === accountId ? -amount : null;
  if (row.type === TransactionType.TRANSFER) {
    // Two stored shapes: one row per side (accountId set, signed amount), or one row with from and to (positive amount).
    if (row.accountId) return row.accountId === accountId ? amount : null;
    if (row.fromAccountId === accountId) return -amount;
    if (row.toAccountId === accountId) return amount;
  }
  return null;
}

export async function loadNetWorth(params: NetWorthParams): Promise<NetWorthResponse> {
  const { householdId } = params;
  const today = dayString(params.today ?? saoPauloTodayDate());
  const months = monthsEndingAt(today.slice(0, 7), params.months);
  const first = months[0]!;
  const last = months[months.length - 1]!;

  const accounts = await prisma.account.findMany({
    where: { householdId, isActive: true },
    select: { id: true, name: true, type: true, balance: true, createdAt: true, openingBalanceDate: true },
    orderBy: { createdAt: 'asc' },
  });
  const cash = accounts.filter((a) => isCashAccountType(a.type));
  const invest = accounts.filter((a) => a.type === AccountType.INVESTMENT);
  const cards = accounts.filter((a) => a.type === AccountType.CREDIT);
  const balanceIds = [...cash, ...invest].map((a) => a.id);
  const cardIds = cards.map((a) => a.id);

  const valuationRows = invest.length
    ? await prisma.accountValuation.findMany({ where: { accountId: { in: invest.map((a) => a.id) } }, orderBy: { date: 'asc' } })
    : [];
  // P29 L6: the daily picture of an account with positions is recorded once a day (refreshInvestments). Until it is, the
  // value of today is the one of the positions, read live with the same function; nothing is written here.
  const holders = invest.length
    ? ((await prisma.investmentPosition.findMany({
        where: { accountId: { in: invest.map((a) => a.id) }, study: false }, // carteira L20: the study list holds nothing
        select: { accountId: true },
        distinct: ['accountId'],
      })) as Array<{ accountId: string }>)
    : [];
  const live = new Map<string, number>();
  for (const { accountId } of holders) {
    if (valuationRows.some((v) => v.accountId === accountId && dayString(v.date) === today)) continue;
    const { summary } = await listPositions(await loadAccount(accountId), { asOf: today });
    live.set(accountId, Math.round(summary.totalValue * 100));
  }
  const valuationsOf = (id: string): Effect[] => {
    const stored = valuationRows.filter((v) => v.accountId === id).map((v) => ({ date: dayString(v.date), cents: cents(v.amount) }));
    const now = live.get(id);
    return now === undefined ? stored : [...stored, { date: today, cents: now }];
  };

  // Entries that moved the balances after the first month end; investments also need what came after their old values.
  const earliestValuation = valuationRows[0] ? dayString(valuationRows[0].date) : lastDayOfMonth(first);
  const threshold = earliestValuation < lastDayOfMonth(first) ? earliestValuation : lastDayOfMonth(first);
  const thresholdDate = new Date(`${threshold}T00:00:00.000Z`);

  const movedRows: Row[] = balanceIds.length
    ? await prisma.transaction.findMany({
        where: {
          householdId,
          paid: true,
          date: { gt: thresholdDate },
          type: { in: [TransactionType.INCOME, TransactionType.EXPENSE, TransactionType.TRANSFER] },
          OR: [{ accountId: { in: balanceIds } }, { fromAccountId: { in: balanceIds } }, { toAccountId: { in: balanceIds } }],
        },
        select: { type: true, isRefund: true, amount: true, date: true, accountId: true, fromAccountId: true, toAccountId: true, attachmentUrl: true, invoicePaymentAccountId: true, notes: true, categoryName: true, isSplit: true },
      })
    : [];
  const effectsOf = (id: string): Effect[] => {
    const out: Effect[] = [];
    for (const r of movedRows) {
      const c = effectOn(r, id);
      if (c !== null) out.push({ date: dayString(r.date), cents: c });
    }
    return out;
  };

  // P36 L3: the day each balance account starts to count: the oldest of its creation, its first paid entry, its first
  // informed value and its first position movement (history imported after the account was created keeps its months).
  const startOf = new Map<string, string>();
  const startAt = (id: string, date: string | null | undefined): void => {
    if (date && (!startOf.has(id) || date < startOf.get(id)!)) startOf.set(id, date);
  };
  // The creation instant is read on the Sao Paulo calendar (an account made at night there is already on the next UTC
  // day); the opening balance date is a calendar day. When informed it only moves the start earlier, never later than
  // the oldest entry: history that exists is never cut.
  for (const a of [...cash, ...invest, ...cards]) {
    startAt(a.id, a.createdAt ? saoPauloToday(a.createdAt) : null);
    startAt(a.id, a.openingBalanceDate ? dayString(a.openingBalanceDate) : null);
  }
  if (balanceIds.length) {
    // One row per account combination, the oldest first: a handful of rows, whatever the size of the history.
    const firstRows = (await prisma.transaction.findMany({
      where: {
        householdId,
        paid: true,
        type: { in: [TransactionType.INCOME, TransactionType.EXPENSE, TransactionType.TRANSFER] },
        OR: [{ accountId: { in: balanceIds } }, { fromAccountId: { in: balanceIds } }, { toAccountId: { in: balanceIds } }],
      },
      select: { date: true, accountId: true, fromAccountId: true, toAccountId: true },
      orderBy: { date: 'asc' },
      distinct: ['accountId', 'fromAccountId', 'toAccountId'],
    })) as Array<{ date: Date; accountId: string | null; fromAccountId: string | null; toAccountId: string | null }>;
    for (const r of firstRows ?? []) for (const id of [r.accountId, r.fromAccountId, r.toAccountId]) if (id) startAt(id, dayString(r.date));
  }
  for (const v of valuationRows) startAt(v.accountId, dayString(v.date));
  if (invest.length) {
    const firstMoves = (await prisma.investmentMovement.findMany({
      where: { householdId, position: { accountId: { in: invest.map((a) => a.id) }, study: false } },
      select: { date: true, position: { select: { accountId: true } } },
      orderBy: { date: 'asc' },
      distinct: ['positionId'],
    })) as Array<{ date: Date; position?: { accountId: string } }>;
    for (const m of firstMoves ?? []) if (m.position) startAt(m.position.accountId, dayString(m.date));
  }

  const cashAccounts: CashAccountInput[] = cash.map((a) => ({ id: a.id, name: a.name, balanceCents: cents(a.balance), since: startOf.get(a.id), effects: effectsOf(a.id) }));
  const investmentAccounts: InvestmentAccountInput[] = invest.map((a) => ({
    id: a.id,
    name: a.name,
    balanceCents: cents(a.balance),
    since: startOf.get(a.id),
    effects: effectsOf(a.id),
    valuations: valuationsOf(a.id),
  }));

  // Cards: the same sums the invoice uses for what it carries (net purchases without the tagged rows, minus the tagged payments).
  const cardRows = cardIds.length
    ? await prisma.transaction.findMany({
        where: { householdId, accountId: { in: cardIds }, ...withoutPaymentMarkerWhere(), categoryName: { not: null } },
        select: { type: true, amount: true, date: true, accountId: true },
      })
    : [];
  const paymentRows = cardIds.length
    ? await prisma.transaction.findMany({
        where: { householdId, OR: cardIds.map((id) => invoicePaymentOfCardWhere(id)) },
        select: { amount: true, date: true, attachmentUrl: true, invoicePaymentAccountId: true },
      })
    : [];
  // a card counts from the oldest of its creation, its opening balance date, its first purchase and its first payment
  for (const r of cardRows) if (r.accountId) startAt(r.accountId, dayString(r.date));
  for (const r of paymentRows) {
    const cardId = invoicePaymentCardId(r);
    if (cardId) startAt(cardId, dayString(r.date));
  }
  const cardInputs: CardInput[] = cards.map((c) => ({
    id: c.id,
    name: c.name,
    balanceCents: cents(c.balance),
    since: startOf.get(c.id),
    purchases: cardRows
      .filter((r) => r.accountId === c.id)
      .map((r) => ({ date: dayString(r.date), cents: r.type === TransactionType.INCOME ? -cents(r.amount) : cents(r.amount) })),
    payments: paymentRows
      .filter((r) => invoicePaymentCardId(r) === c.id)
      .map((r) => ({ date: dayString(r.date), cents: cents(r.amount) })),
  }));

  // FGTS: every active CLT employment of the household, by the same forecast the Income area shows.
  const employments = await prisma.employment.findMany({
    where: { householdId, isActive: true, regime: 'CLT' },
    include: employmentInclude,
    orderBy: { createdAt: 'asc' },
  });
  const fgts: FgtsInput[] = employments.map((row) => {
    const forecast = buildFgtsForecast(toEmploymentData(row), first, last, today);
    // The month in course is read on today (the same balance the employment detail shows), the others at their end
    return { id: row.id, name: row.employer, byMonth: new Map(forecast.months.map((m) => [m.month, fgtsBalanceOfMonth(forecast, m.month, today)])) };
  });

  // Realized income and expense of each month, and what went into the investment accounts.
  const flows = new Map<string, MonthFlows>();
  const flowOf = (month: string): MonthFlows => {
    let f = flows.get(month);
    if (!f) flows.set(month, (f = { incomeCents: 0, expenseCents: 0, contributedCents: 0 }));
    return f;
  };
  const windowStart = new Date(`${first}-01T00:00:00.000Z`);
  const windowEnd = new Date(`${lastDayOfMonth(last)}T00:00:00.000Z`);
  const flowRows = await prisma.transaction.findMany({
    where: {
      householdId,
      paid: true,
      date: { gte: windowStart, lte: windowEnd },
      type: { in: [TransactionType.INCOME, TransactionType.EXPENSE, TransactionType.TRANSFER] },
    },
    select: { type: true, isRefund: true, amount: true, date: true, accountId: true, fromAccountId: true, toAccountId: true, attachmentUrl: true, invoicePaymentAccountId: true, notes: true, categoryName: true, isSplit: true, ...SETTLEMENT_LINK },
  });
  const investIds = new Set(invest.map((a) => a.id));
  for (const r of flowRows) {
    const month = dayString(r.date).slice(0, 7);
    if (r.type === TransactionType.TRANSFER) {
      for (const id of investIds) {
        const c = effectOn(r, id);
        if (c !== null) flowOf(month).contributedCents += c;
      }
      continue;
    }
    if (isInvoicePayment(r)) continue; // the purchases already count on their own dates
    if (r.notes?.startsWith(ADJUSTMENT_NOTE_PREFIX)) continue; // a balance adjustment is not income or expense
    // A refund is not income: it takes its amount off the expense (budget-spending.ts), so the saving rate does not rise
    if (r.type === TransactionType.INCOME && r.isRefund) flowOf(month).expenseCents -= cents(r.amount);
    // A settlement with a person moved the balance but is not income (P37 L1)
    else if (isSettlement(r)) continue;
    // The Pix paid to a person to settle a debt moved the balance but is not spending either (P44 L3)
    else if (isPaidSettlement(r)) continue;
    else if (r.type === TransactionType.INCOME) flowOf(month).incomeCents += cents(r.amount);
    else flowOf(month).expenseCents += cents(r.amount);
  }

  const reservesByMonth = await (params.reserves ?? noReserves)(householdId, months);

  return toNetWorthResponse(
    buildNetWorth({ months, today, cashAccounts, investmentAccounts, cards: cardInputs, fgts, reservesByMonth, flows }),
  );
}
