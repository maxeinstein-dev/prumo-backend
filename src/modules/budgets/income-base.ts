import type { PayrollLink } from '../payroll/payroll.links.js';
import { computeCompetence } from '../payroll/payroll-events.js';
import { addMonths } from '../../shared/utils/competence.js';
import { pickIncomeBase, type IncomeBaseRow } from './budget-income-share.js';

/**
 * P27 L6: the income base the percentage ceilings apply to, and the suggestion taken from the Renda screen.
 *
 * The suggestion is the habitual net salary: what the active CLT employments that feed an active monthly salary
 * recurrence take home in a regular month. It is NOT the income of the month (expectedIncomeByMonth), which also adds
 * the 13th, vacation, FGTS withdrawals and benefits: a 13th must never raise a ceiling. It reuses `computeCompetence`
 * (the Renda's own calculation) with the vacations left out and the first month counted whole, so a month with a
 * vacation or a partial first month does not lower the "habitual" figure.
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

export interface IncomeBaseView {
  month: string;
  /** The base in force in `month`, in reais, and the month it started; null when none is. */
  current: { amount: number; since: string } | null;
  /** What the Renda says the habitual net income is now, in reais; null when the Renda has no salary. */
  suggestion: { amount: number } | null;
  /** True when there is a base and a suggestion and they are not the same: "a Renda mudou, atualizar?". */
  differs: boolean;
  /** The latest changes of the base, newest first. */
  history: Array<{ month: string; amount: number }>;
}

const reais = (cents: number): number => cents / 100;
const keyOf = (m: string | Date): string => (typeof m === 'string' ? m : m.toISOString().slice(0, 7));

export function describeIncomeBase(input: { bases: readonly IncomeBaseRow[]; suggestionCents: number | null; month: string }): IncomeBaseView {
  const { bases, suggestionCents, month } = input;
  const sorted = [...bases].sort((a, b) => keyOf(b.month).localeCompare(keyOf(a.month)));
  const inForce = sorted.find((b) => keyOf(b.month) <= month) ?? null;
  const currentCents = pickIncomeBase(bases, month);
  return {
    month,
    current: inForce && currentCents !== null ? { amount: reais(currentCents), since: keyOf(inForce.month) } : null,
    suggestion: suggestionCents === null ? null : { amount: reais(suggestionCents) },
    differs: currentCents !== null && suggestionCents !== null && currentCents !== suggestionCents,
    history: sorted.slice(0, HISTORY_LENGTH).map((b) => ({ month: keyOf(b.month), amount: reais(b.amountCents) })),
  };
}
