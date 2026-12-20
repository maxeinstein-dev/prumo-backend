/**
 * P48 04: the plan of a card purchase whose number of installments changes (in cash -> N installments). Pure: no database,
 * no service imports. The amounts and dates come from the one rule of P31 (installment-rule.ts): integer cents, the cents
 * that are left in the FIRST installment, the first on the purchase day, one per invoice of the card after it.
 */
import { installmentAmountsCents, installmentDates } from './installment-rule.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';

/** sourceRef is VARCHAR(120) (schema.prisma). */
const SOURCE_REF_MAX = 120;

export interface InstallmentPlanRow {
  number: number;
  amountCents: number;
  /** Day of the installment, 'YYYY-MM-DD'. */
  date: string;
  /** Invoice ('YYYY-MM') whose window holds the day. */
  invoiceMonth: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Invoice label ('YYYY-MM') of a card day: the month whose invoice window holds it (the calendar month without a closing day). */
export function invoiceMonthOfDay(day: string, closingDay: number | null): string {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  if (!closingDay) return day.slice(0, 7);
  const time = Date.UTC(year, month - 1, Number(day.slice(8, 10)));
  for (const ordinal of [year * 12 + month - 1, year * 12 + month]) {
    const y = Math.floor(ordinal / 12);
    const m = (ordinal % 12) + 1;
    const w = creditCardInvoiceWindow(y, m, closingDay);
    if (time >= w.start.getTime() && time <= w.end.getTime()) return `${y}-${pad(m)}`;
  }
  const next = year * 12 + month;
  return `${Math.floor(next / 12)}-${pad((next % 12) + 1)}`;
}

/**
 * P50 14: the installments as the bank charges them. With `installmentAmountCents` the total becomes N x installment;
 * the difference to the purchase may be at most this many cents per installment without the user's explicit
 * confirmation (the cents a bank rounds; 57,99 in 2x of 29,00 is 1 cent, within 10).
 */
export const TOTAL_ADJUST_CENTS_PER_INSTALLMENT = 5;

export function totalAdjustLimitCents(installments: number): number {
  return TOTAL_ADJUST_CENTS_PER_INSTALLMENT * installments;
}

/** Whether N x `installmentAmountCents` is within the limit of a purchase of `totalCents` (no confirmation needed). */
export function totalAdjustWithinLimit(totalCents: number, installments: number, installmentAmountCents: number): boolean {
  return Math.abs(installmentAmountCents * installments - totalCents) <= totalAdjustLimitCents(installments);
}

/**
 * The installments of a purchase of `totalCents` made on `date` ('YYYY-MM-DD'), in `installments` parts: by the one rule
 * of P31, or every one equal to `installmentAmountCents` (P50 14, the amount the bank charges).
 */
export function installmentPlan(input: { totalCents: number; installments: number; date: string; closingDay: number | null; installmentAmountCents?: number }): InstallmentPlanRow[] {
  const amounts =
    input.installmentAmountCents !== undefined
      ? Array.from({ length: input.installments }, () => input.installmentAmountCents!)
      : installmentAmountsCents(input.totalCents, input.installments);
  // installmentDates works on local calendar days: the stored day is rebuilt as a local date and read back the same way
  const first = new Date(Number(input.date.slice(0, 4)), Number(input.date.slice(5, 7)) - 1, Number(input.date.slice(8, 10)));
  const dates = installmentDates(first, input.installments, input.closingDay);
  return amounts.map((amountCents, i) => {
    const d = dates[i]!;
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return { number: i + 1, amountCents, date, invoiceMonth: invoiceMonthOfDay(date, input.closingDay) };
  });
}

/**
 * sourceRef of installment `number` (>= 2) born from a purchase whose own reference is `sourceRef`: the future shape the
 * imports already use (`<ref>:f<n-1>`, see captures/capture-installments.ts), so the statement of its month adopts it and
 * sending it again does not duplicate it. A purchase typed by hand (no reference) gives installments without one, like
 * the form's; a reference that would not fit the column is left empty too.
 */
export function futureInstallmentRef(sourceRef: string | null, number: number): string | null {
  if (!sourceRef) return null;
  const ref = `${sourceRef}:f${number - 1}`;
  return ref.length > SOURCE_REF_MAX ? null : ref;
}

/** What the rule of P48 05 reads of each row of a series of installments. */
export interface SeriesRowFacts {
  id: string;
  installmentNumber: number | null;
  totalInstallments: number | null;
  accountId: string | null;
  categoryName: string | null;
  /** A bank line already reconciled with the row (`externalRefs`). */
  bankLine: boolean;
  /** A capture linked to the row (`capturedNotifications` or `capturePayments`). */
  capture: boolean;
  /** A settlement with a person linked to the row. */
  settlement: boolean;
  /** The people and directions of its split, sorted ('' without one): the split must be the same in every installment. */
  sharesKey: string;
}

export type SeriesProblem =
  | { code: 'INSTALLMENT_PLAN_SERIES_INCOMPLETE'; params: { missing: number; total: number } }
  | { code: 'INSTALLMENT_PLAN_SERIES_MIXED'; params: { number: number } }
  | {
      code: 'INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE' | 'INSTALLMENT_PLAN_INSTALLMENT_CAPTURE' | 'INSTALLMENT_PLAN_INSTALLMENT_SETTLEMENT';
      params: { number: number; total: number };
    };

/**
 * P48 05: why a series of installments cannot be replanned, or null. Installment 1 stays (it keeps its own links); the
 * others leave, so the series must be whole (1..N, each once), every row in the same account, category and split, and no
 * installment 2..N may carry a reconciled bank line, a capture or a settlement. The first problem found, in this order:
 * incomplete, edited by hand, linked.
 */
export function seriesProblem(rows: SeriesRowFacts[]): SeriesProblem | null {
  const sorted = [...rows].sort((a, b) => (a.installmentNumber ?? 0) - (b.installmentNumber ?? 0));
  const head = sorted[0];
  if (!head) return null;
  const total = head.totalInstallments ?? sorted.length;
  const numbers = new Set(sorted.map((r) => r.installmentNumber));
  for (let n = 1; n <= total; n++) {
    if (!numbers.has(n)) return { code: 'INSTALLMENT_PLAN_SERIES_INCOMPLETE', params: { missing: n, total } };
  }
  const seen = new Set<number>();
  for (const row of sorted) {
    const number = row.installmentNumber ?? 0;
    const mixed =
      seen.has(number) ||
      number > total ||
      row.totalInstallments !== total ||
      row.accountId !== head.accountId ||
      row.categoryName !== head.categoryName ||
      row.sharesKey !== head.sharesKey;
    if (mixed) return { code: 'INSTALLMENT_PLAN_SERIES_MIXED', params: { number } };
    seen.add(number);
  }
  for (const row of sorted) {
    const number = row.installmentNumber ?? 0;
    if (number < 2) continue;
    if (row.bankLine) return { code: 'INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE', params: { number, total } };
    if (row.capture) return { code: 'INSTALLMENT_PLAN_INSTALLMENT_CAPTURE', params: { number, total } };
    if (row.settlement) return { code: 'INSTALLMENT_PLAN_INSTALLMENT_SETTLEMENT', params: { number, total } };
  }
  return null;
}
