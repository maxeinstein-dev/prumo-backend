/**
 * The value of one month of an employment's income: the ONE calculation every screen reads (the Renda overview, the
 * yearly calendar and Economias). Pure: no database; `today` is an argument. Whole cents.
 *
 * A month is counted by PAYMENT date, and the parts are labelled:
 * - salary: the net salary paid in the month, WITHOUT the benefits that come with the payslip (see `isFixedBenefit`);
 * - benefit: the fixed benefits inside the payslip (a voucher) and the benefits paid per business day;
 * - thirteenth: the installments paid in the month (before the admission nothing is paid, see `thirteenthOfYear`);
 * - vacation and FGTS birthday withdrawal.
 * The total is the money that reaches the household: every part except a benefit that is not available cash (it stays
 * listed as a line, outside every total).
 */
import type { PayrollTableSet } from './payroll-calc.js';
import { addMonths, lastDayOfMonth } from './payroll-dates.js';
import { buildFgtsForecast, buildPayrollEvents, type EmploymentData } from './payroll-events.js';

export type MonthIncomeKind = 'salary' | 'benefit' | 'thirteenth_first' | 'thirteenth_second' | 'vacation' | 'fgts_birthday';

export interface MonthIncomeLine {
  kind: MonthIncomeKind;
  /** Payment date. */
  date: string;
  cents: number;
  estimated: boolean;
  /** False for a benefit that is not available money (never in a total). */
  availableCash: boolean;
  /** Benefit paid per business day: its item id. Null for the fixed benefits of the payslip. */
  itemId: string | null;
  /** Vacation only (P45 L6): the part of the payment kept out of `cents` because it covers the salary of the months after. */
  reserveCents?: number;
}

export interface MonthIncome {
  /** 'YYYY-MM' */
  month: string;
  /** Net salary of the month, benefits left out. */
  salaryCents: number;
  /** Benefits that are available cash (fixed in the payslip and per business day). */
  benefitsCents: number;
  /** Both 13th installments paid in the month. */
  thirteenthCents: number;
  vacationCents: number;
  birthdayCents: number;
  /** salary + benefits + 13th + vacation + birthday withdrawal. */
  totalCents: number;
  /** The part of the total that rests on an estimate. */
  estimatedCents: number;
  lines: MonthIncomeLine[];
}

const sum = (lines: readonly MonthIncomeLine[], pick: (l: MonthIncomeLine) => boolean): number => lines.filter(pick).reduce((s, l) => s + l.cents, 0);

/** The lines of one month ('YYYY-MM') of one employment, by payment date. */
export function monthIncomeLines(data: EmploymentData, month: string, options: { today?: string; tables?: PayrollTableSet } = {}): MonthIncomeLine[] {
  const ev = buildPayrollEvents(data, { from: `${month}-01`, to: lastDayOfMonth(month), today: options.today, tables: options.tables, includePast: true });
  const lines: MonthIncomeLine[] = [];
  for (const s of ev.salary) {
    lines.push({ kind: 'salary', date: s.paymentDate, cents: s.liquidCents, estimated: s.estimated, availableCash: true, itemId: null });
    if (s.benefitCents > 0) lines.push({ kind: 'benefit', date: s.paymentDate, cents: s.benefitCents, estimated: s.estimated, availableCash: true, itemId: null });
  }
  for (const t of ev.thirteenth) {
    lines.push({ kind: t.installment === 1 ? 'thirteenth_first' : 'thirteenth_second', date: t.date, cents: t.netCents, estimated: t.estimated, availableCash: true, itemId: null });
  }
  // The vacation month counts the payment minus what covers the reduced salaries of the months after (they show the normal
  // net), so the months add up to the real money
  for (const v of ev.vacations) lines.push({ kind: 'vacation', date: v.paymentDate, cents: v.netCents - v.reserveCents, estimated: v.estimated, availableCash: true, itemId: null, ...(v.reserveCents > 0 && { reserveCents: v.reserveCents }) });
  // A forecast withdrawal dated before `today` is not in the events (the past is never recalculated), but without a
  // record in the month it is still the income expected for it: a recorded withdrawal replaces the forecast
  const birthdays = ev.birthdayWithdrawals.length > 0 ? ev.birthdayWithdrawals : buildFgtsForecast(data, month, month, undefined, options.tables).birthday.filter((b) => b.date.startsWith(month));
  for (const b of birthdays) lines.push({ kind: 'fgts_birthday', date: b.date, cents: b.amountCents, estimated: b.source !== 'recorded', availableCash: true, itemId: null });
  for (const b of ev.benefits) lines.push({ kind: 'benefit', date: b.paymentDate, cents: b.amountCents, estimated: true, availableCash: b.isAvailableCash, itemId: b.itemId });
  return lines.filter((l) => l.cents !== 0).sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

/** The labelled parts and the total of a set of lines. */
export function summarizeMonthIncome(month: string, lines: readonly MonthIncomeLine[]): MonthIncome {
  const counted = lines.filter((l) => l.availableCash);
  const of = (...kinds: MonthIncomeKind[]) => sum(counted, (l) => kinds.includes(l.kind));
  const totalCents = counted.reduce((s, l) => s + l.cents, 0);
  return {
    month,
    salaryCents: of('salary'),
    benefitsCents: of('benefit'),
    thirteenthCents: of('thirteenth_first', 'thirteenth_second'),
    vacationCents: of('vacation'),
    birthdayCents: of('fgts_birthday'),
    totalCents,
    estimatedCents: sum(counted, (l) => l.estimated),
    lines: [...lines],
  };
}

/** The value of the month of one employment: see the header of this file. */
export function monthIncome(data: EmploymentData, month: string, options: { today?: string; tables?: PayrollTableSet } = {}): MonthIncome {
  return summarizeMonthIncome(month, monthIncomeLines(data, month, options));
}

/** `monthIncome` of every month from `fromMonth` to `toMonth` (inclusive, 'YYYY-MM'). */
export function monthsIncome(data: EmploymentData, fromMonth: string, toMonth: string, options: { today?: string; tables?: PayrollTableSet } = {}): MonthIncome[] {
  const out: MonthIncome[] = [];
  for (let month = fromMonth; month <= toMonth; month = addMonths(month, 1)) out.push(monthIncome(data, month, options));
  return out;
}
