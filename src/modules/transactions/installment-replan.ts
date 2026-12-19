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

/** The installments of a purchase of `totalCents` made on `date` ('YYYY-MM-DD'), in `installments` parts. */
export function installmentPlan(input: { totalCents: number; installments: number; date: string; closingDay: number | null }): InstallmentPlanRow[] {
  const amounts = installmentAmountsCents(input.totalCents, input.installments);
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
