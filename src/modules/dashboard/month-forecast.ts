/**
 * P45 L3: what is expected to come in and go out of the cash accounts in each month, month by month. Pure part: no
 * database, no clock. It is built on the SAME events as the cash flow (`collectCashFlowEvents`), so a month here and the
 * days of the cash flow in that month add up to the same figure. Whole cents inside, money units on the way out.
 *
 * Rules (decisions of 14/12/2026):
 * - the card invoice counts in the month of its due date (the event is already dated that way);
 * - the benefit (meal voucher) is a line of its own, apart from the salary, and counts as money to receive;
 * - "receive" holds the salary, benefits, 13th, vacation, FGTS withdrawal and the other income; "pay" holds the
 *   recurrences, the invoices and the pending entries; what the savings goals keep ("save") is outside "pay";
 * - an expense another person pays (P44) is never an outflow of an account: it is listed apart (`paidByOthers`);
 * - what was already entered in the month (the cash summary of the month, the same figure the Início starts from) is the
 *   "posted" line. The pending entries of the month are inside it, so the pending events do not count again, except a
 *   pending one of an EARLIER month still unpaid: the cash flow brings it to today, and it is not in this month's summary.
 * - the settlements with people (decision of 14/12/2026) are money that moved, though the Início leaves them out of income and
 *   spending: the one received is a line "settlement" of "receive", the one paid a line "settlement" of "pay". The `posted`
 *   figure stays the one of the Início. A balance adjustment and a transfer between own accounts are never in (the same rows).
 */
import type { CashFlowEventInput, UnassignedInvoiceInput } from './cash-flow.js';

export type ForecastLineKind =
  | 'posted'
  | 'settlement'
  | 'salary'
  | 'benefit'
  | 'thirteenth'
  | 'vacation'
  | 'fgts'
  | 'income'
  | 'recurrence'
  | 'invoice'
  | 'pending'
  | 'reserve';

export interface ForecastLine {
  kind: ForecastLineKind;
  description: string;
  /** 'YYYY-MM-DD' the money moves (an overdue event is placed on today, as the cash flow does). Null for the posted line. */
  date: string | null;
  /** Positive, in money units. */
  amount: number;
  certainty: 'confirmed' | 'expected' | 'estimated';
  sourceId: string | null;
  /** Invoices: 'YYYY-MM' of the invoice. */
  invoiceMonth: string | null;
  /** False for a line shown but left out of the total (a benefit that is not available cash). */
  inTotal: boolean;
}

export interface ForecastBlock {
  total: number;
  lines: ForecastLine[];
}

export interface MonthForecast {
  month: string;
  receive: ForecastBlock;
  pay: ForecastBlock;
  /** Savings goal contributions planned in the month: outside "pay". */
  save: ForecastBlock;
  /** receive - pay. */
  leftover: number;
  /** receive - pay - save. */
  afterSaving: number;
  /** What the cash summary already holds for the month. */
  posted: { income: number; expense: number };
  /** Expenses another person pays (P44), listed apart. */
  paidByOthers: ForecastBlock;
  /** Invoices with nobody to pay them, due in the month: listed, not summed (as in the cash flow). */
  unassignedInvoices: Array<{ accountName: string; dueDate: string; invoiceMonth: string; amount: number; reason: 'no_payer_account' | 'no_due_date' }>;
}

export interface MonthForecastInput {
  /** 'YYYY-MM' of the first month. */
  from: string;
  months: number;
  /** 'YYYY-MM-DD'. */
  today: string;
  events: readonly CashFlowEventInput[];
  /** Cash summary by month, in reais (what is already entered). */
  posted: ReadonlyMap<string, { income: number; expense: number }>;
  /** Settlements with people by month, in reais: received (money in) and paid (money out), not in `posted`. */
  settlements?: ReadonlyMap<string, { received: number; paid: number }>;
  /** Events shown but outside the totals. */
  outsideCash: readonly CashFlowEventInput[];
  paidByOthers: readonly CashFlowEventInput[];
  unassignedInvoices: readonly UnassignedInvoiceInput[];
}

const fromCents = (cents: number): number => cents / 100;
const toCents = (money: number): number => Math.round(money * 100);

/** 'YYYY-MM' + n months. */
export function addMonthKey(month: string, n: number): string {
  const total = Number(month.slice(0, 4)) * 12 + (Number(month.slice(5, 7)) - 1) + n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export function monthsFrom(from: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addMonthKey(from, i));
}

/** The day the cash flow places the event on: an overdue one is paid today at the earliest. */
const placedOn = (e: CashFlowEventInput, today: string): string => (e.date < today ? today : e.date);

/** A pending entry of an earlier month, still unpaid: the cash flow brings it to today (it is not in this month's summary). */
const carriedFromEarlierMonth = (e: CashFlowEventInput, today: string): boolean => e.source === 'pending' && e.date < today && e.date.slice(0, 7) < today.slice(0, 7);

function lineOf(e: CashFlowEventInput, today: string, inTotal = true): ForecastLine {
  const income = e.amountCents > 0;
  const kind: ForecastLineKind = e.source === 'reserve' ? 'reserve' : income ? (e.payrollKind ?? 'income') : e.source === 'payroll' ? 'recurrence' : e.source;
  return {
    kind,
    description: e.description,
    date: placedOn(e, today),
    amount: fromCents(Math.abs(e.amountCents)),
    certainty: e.certainty,
    sourceId: e.sourceId,
    invoiceMonth: e.invoiceMonth ?? null,
    inTotal,
  };
}

const byDate = (a: ForecastLine, b: ForecastLine): number => (a.date ?? '').localeCompare(b.date ?? '') || a.description.localeCompare(b.description) || (a.sourceId ?? '').localeCompare(b.sourceId ?? '');

/** The lines without a date come first: the posted one, then the settlements. */
const rank = (l: ForecastLine): number => (l.kind === 'posted' ? 0 : l.kind === 'settlement' ? 1 : 2);

function blockOf(lines: ForecastLine[]): ForecastBlock {
  const sorted = [...lines].sort((a, b) => rank(a) - rank(b) || byDate(a, b));
  const cents = sorted.filter((l) => l.inTotal).reduce((sum, l) => sum + toCents(l.amount), 0);
  return { total: fromCents(cents), lines: sorted };
}

export function buildMonthForecast(input: MonthForecastInput): { months: MonthForecast[] } {
  const { today } = input;
  const keys = monthsFrom(input.from, input.months);
  const receive = new Map<string, ForecastLine[]>(keys.map((k) => [k, []]));
  const pay = new Map<string, ForecastLine[]>(keys.map((k) => [k, []]));
  const save = new Map<string, ForecastLine[]>(keys.map((k) => [k, []]));
  const others = new Map<string, ForecastLine[]>(keys.map((k) => [k, []]));

  for (const e of input.events) {
    if (e.amountCents === 0) continue;
    // A pending entry of the month is already in the posted figure; only one carried from before adds up
    if (e.source === 'pending' && !carriedFromEarlierMonth(e, today)) continue;
    const month = placedOn(e, today).slice(0, 7);
    const target = e.source === 'reserve' ? save : e.amountCents > 0 ? receive : pay;
    target.get(month)?.push(lineOf(e, today));
  }
  for (const e of input.outsideCash) {
    if (e.amountCents === 0) continue;
    receive.get(placedOn(e, today).slice(0, 7))?.push(lineOf(e, today, false));
  }
  for (const e of input.paidByOthers) {
    if (e.amountCents === 0) continue;
    others.get(placedOn(e, today).slice(0, 7))?.push(lineOf(e, today));
  }

  const months = keys.map((month): MonthForecast => {
    const posted = input.posted.get(month) ?? { income: 0, expense: 0 };
    const postedLine = (amount: number): ForecastLine => ({ kind: 'posted', description: '', date: null, amount, certainty: 'confirmed', sourceId: null, invoiceMonth: null, inTotal: true });
    const settled = input.settlements?.get(month) ?? { received: 0, paid: 0 };
    const settlementLine = (amount: number): ForecastLine => ({ ...postedLine(amount), kind: 'settlement' });
    const receiveLines = [...receive.get(month)!];
    const payLines = [...pay.get(month)!];
    if (toCents(posted.income) !== 0) receiveLines.push(postedLine(posted.income));
    if (toCents(posted.expense) !== 0) payLines.push(postedLine(posted.expense));
    if (toCents(settled.received) !== 0) receiveLines.push(settlementLine(settled.received));
    if (toCents(settled.paid) !== 0) payLines.push(settlementLine(settled.paid));
    const r = blockOf(receiveLines);
    const p = blockOf(payLines);
    const s = blockOf(save.get(month)!);
    return {
      month,
      receive: r,
      pay: p,
      save: s,
      leftover: fromCents(toCents(r.total) - toCents(p.total)),
      afterSaving: fromCents(toCents(r.total) - toCents(p.total) - toCents(s.total)),
      posted: { income: posted.income, expense: posted.expense },
      paidByOthers: blockOf(others.get(month)!),
      unassignedInvoices: input.unassignedInvoices
        .filter((u) => u.dueDate !== null && u.dueDate.slice(0, 7) === month)
        .map((u) => ({ accountName: u.accountName, dueDate: u.dueDate as string, invoiceMonth: u.month, amount: fromCents(u.amountCents), reason: u.reason })),
    };
  });
  return { months };
}
