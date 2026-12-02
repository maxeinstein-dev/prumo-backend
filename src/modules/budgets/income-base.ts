import type { PayrollLink } from '../payroll/payroll.links.js';
import { benefitOfReference, computeCompetence } from '../payroll/payroll-events.js';
import { addMonths } from '../../shared/utils/competence.js';
import { pickIncomeBase, type IncomeBaseResolver, type IncomeBaseRow } from './budget-income-share.js';

/**
 * P27 L6 (month by month): the income base of a month M is AUTOMATIC unless a value was typed by hand for M.
 *
 * Automatic base of M = the habitual net salary + the cash benefits of the reference month M:
 *
 * - Salary: what the active CLT employments that feed an active monthly salary recurrence take home in a regular month
 *   (`habitualNetSalaryCents`). It is NOT the income of the month (expectedIncomeByMonth), which also adds the 13th,
 *   vacation, FGTS withdrawals: a 13th must never raise a ceiling. It reuses `computeCompetence` (the Renda's own
 *   calculation) with the vacations left out and the first month counted whole, so a month with a vacation or a partial
 *   first month does not lower the "habitual" figure. Payslip items (FIXED_MONTHLY lines, earnings and deductions) are
 *   already inside that net figure, so they are never counted again as benefits.
 * - Benefits: only the ones paid per business day (`PER_BUSINESS_DAY`) that are available cash (`isAvailableCash`);
 *   one that is not cash is left out. For each, the amount of the REFERENCE month M (not of the month it is paid in):
 *   - already received: the sum of the paid INCOME transactions linked to the benefit's recurrence whose reference month
 *     is M. The reference month of a transaction is its `competenceMonth`; when that is null, it is the month of its
 *     date plus the item's `referenceMonthOffset` (the payment month is the reference month minus the offset, as in
 *     `benefitPaymentDate`; the pay day does not change the month);
 *   - otherwise the forecast by business days of the Renda (`benefitOfReference`), unless the benefit's recurrence is
 *     turned off (a benefit with no recurrence is forecast: there is nothing to look for).
 * - No salary (no employment feeding an active salary recurrence): nothing to calculate, `null`. Benefits alone do
 *   not make a base.
 */
export const HISTORY_LENGTH = 6;

type LinkForBase = Pick<PayrollLink, 'recurrenceActive' | 'recurringTransactionId' | 'data'>;

/** The regular net salary paid in `paymentMonth` ('YYYY-MM') by all the employments; null when none feeds a salary. */
export function habitualNetSalaryCents(links: readonly LinkForBase[], paymentMonth: string): number | null {
  const competence = addMonths(paymentMonth, -1); // the salary of a month is paid in the next one
  let total = 0;
  let any = false;
  for (const link of links) {
    if (!link.recurrenceActive || !link.recurringTransactionId) continue;
    const admissionMonth = link.data.admissionDate.slice(0, 7);
    if (admissionMonth > competence) continue; // not started yet: nothing was earned
    const regular = { ...link.data, vacations: [], admissionDate: admissionMonth < competence ? link.data.admissionDate : `${competence}-01` };
    const event = computeCompetence(regular, competence);
    if (!event) continue;
    total += event.netCents;
    any = true;
  }
  return any ? total : null;
}

/** A paid income row of a benefit recurrence, as the received amount reads it. */
export interface ReceivedBenefit {
  recurringTransactionId: string;
  /** 'YYYY-MM' of the transaction date. */
  paidMonth: string;
  /** The reference month typed on the transaction, when there is one. */
  competenceMonth: string | null;
  amountCents: number;
}

export interface AutomaticIncomeBase {
  totalCents: number;
  salaryCents: number;
  benefits: Array<{ name: string; amountCents: number; source: 'received' | 'forecast' }>;
}

/** The reference month a received payment counts for: its competence month, else its date's month plus the offset. */
function referenceMonthOf(received: ReceivedBenefit, referenceMonthOffset: number): string {
  return received.competenceMonth ?? addMonths(received.paidMonth, referenceMonthOffset);
}

/** The automatic base of the month ('YYYY-MM'): see the header of this file. Null when there is no salary. */
export function automaticIncomeBase(links: readonly LinkForBase[], received: readonly ReceivedBenefit[], month: string): AutomaticIncomeBase | null {
  const salaryCents = habitualNetSalaryCents(links, month);
  if (salaryCents === null) return null;
  const benefits: AutomaticIncomeBase['benefits'] = [];
  for (const link of links) {
    for (const benefit of link.data.benefits ?? []) {
      if (!benefit.isAvailableCash) continue;
      const paid = benefit.recurringTransactionId
        ? received.filter((r) => r.recurringTransactionId === benefit.recurringTransactionId && referenceMonthOf(r, benefit.referenceMonthOffset) === month)
        : [];
      if (paid.length > 0) {
        benefits.push({ name: benefit.name, amountCents: paid.reduce((sum, r) => sum + r.amountCents, 0), source: 'received' });
        continue;
      }
      if (benefit.recurringTransactionId && !benefit.recurrenceActive) continue;
      const forecast = benefitOfReference(link.data, benefit, month);
      if (forecast && forecast.amountCents > 0) benefits.push({ name: benefit.name, amountCents: forecast.amountCents, source: 'forecast' });
    }
  }
  return { totalCents: salaryCents + benefits.reduce((sum, b) => sum + b.amountCents, 0), salaryCents, benefits };
}

/** Everything a reader needs to know the base of any month: the hand values and the automatic calculation, per month, once. */
export interface IncomeBaseSet extends IncomeBaseResolver {
  manualRows: readonly IncomeBaseRow[];
  /** The value typed for exactly this month, in cents; null when none. */
  manualCents(month: string): number | null;
  /** The automatic base of the month (calculated once per month); null when there is no salary. */
  automatic(month: string): AutomaticIncomeBase | null;
}

export function buildIncomeBaseSet(input: { manual: readonly IncomeBaseRow[]; links: readonly LinkForBase[]; received: readonly ReceivedBenefit[] }): IncomeBaseSet {
  const memo = new Map<string, AutomaticIncomeBase | null>();
  const automatic = (month: string): AutomaticIncomeBase | null => {
    if (!memo.has(month)) memo.set(month, automaticIncomeBase(input.links, input.received, month));
    return memo.get(month) ?? null;
  };
  const manualCents = (month: string): number | null => pickIncomeBase(input.manual, month);
  return {
    manualRows: input.manual,
    manualCents,
    automatic,
    // The hand value is looked at first: a month that has one never calculates the automatic base
    baseCents: (month) => manualCents(month) ?? automatic(month)?.totalCents ?? null,
  };
}

export interface IncomeBaseView {
  month: string;
  /** The base of the month, in reais: the hand value when there is one, else the automatic one; null when neither. */
  effective: number | null;
  source: 'manual' | 'automatic' | null;
  /** The automatic base of the month: habitual net salary + cash benefits of the reference month; null without a salary. */
  automatic: {
    amount: number;
    salary: number;
    benefits: Array<{ name: string; amount: number; source: 'received' | 'forecast' }>;
  } | null;
  /** The value typed by hand for this month; null when none. */
  manual: { amount: number } | null;
  /** Compatibility (old screen): the effective base and the month it holds for; null when there is none. */
  current: { amount: number; since: string } | null;
  /** Compatibility (old screen): the automatic amount; null without a salary. */
  suggestion: { amount: number } | null;
  /** Compatibility (old screen): always false, the base follows the Renda by itself ("a Renda mudou" no longer exists). */
  differs: false;
  /** The latest values typed by hand, newest first. */
  history: Array<{ month: string; amount: number }>;
}

const reais = (cents: number): number => cents / 100;
const keyOf = (m: string | Date): string => (typeof m === 'string' ? m : m.toISOString().slice(0, 7));

export function describeIncomeBase(input: { bases: IncomeBaseSet; month: string }): IncomeBaseView {
  const { bases, month } = input;
  const manualCents = bases.manualCents(month);
  const auto = bases.automatic(month);
  const effectiveCents = manualCents ?? auto?.totalCents ?? null;
  const sorted = [...bases.manualRows].sort((a, b) => keyOf(b.month).localeCompare(keyOf(a.month)));
  return {
    month,
    effective: effectiveCents === null ? null : reais(effectiveCents),
    source: manualCents !== null ? 'manual' : auto ? 'automatic' : null,
    automatic: auto
      ? { amount: reais(auto.totalCents), salary: reais(auto.salaryCents), benefits: auto.benefits.map((b) => ({ name: b.name, amount: reais(b.amountCents), source: b.source })) }
      : null,
    manual: manualCents === null ? null : { amount: reais(manualCents) },
    current: effectiveCents === null ? null : { amount: reais(effectiveCents), since: month },
    suggestion: auto ? { amount: reais(auto.totalCents) } : null,
    differs: false,
    history: sorted.slice(0, HISTORY_LENGTH).map((b) => ({ month: keyOf(b.month), amount: reais(b.amountCents) })),
  };
}
