/**
 * "Cancelei" check (P26 L2): after the user says a FIXED charge or an ANT habit was cut, each month after the decision
 * tells whether the charge really stopped. Pure (no prisma, no I/O).
 *
 * For each CLOSED month after the decided month (up to the month before today):
 * - CONFIRMED: the paid purchases with the decision's key added up to less than half of the monthly cost;
 * - RETURNED: they reached half of it (the charge came back).
 * The month in progress only flags a return; it never adds a saved month. Saving = monthly cost x the confirmed months
 * before the first return. Only PAID expenses count: an occurrence a recurrence still generates is born unpaid and does
 * not mean the charge came back. A row counts in its planning month (reference month when set).
 */
import { normalizeDescription } from '../recurring-transactions/detect.js';
import { addMonths } from '../../shared/utils/competence.js';
import { ANT_MAX_CENTS } from './review.rules.js';

export type DecisionStatus = 'PENDING' | 'CONFIRMED' | 'RETURNED';

export interface SavingsDecision {
  kind: string;
  /** Suggestion key: a normalized description, `<description>#<recurrence id>` or `rec:<recurrence id>`. */
  key: string;
  label: string;
  categoryName: string | null;
  /** Month of the decision, YYYY-MM. */
  decidedMonth: string;
  /** What the charge cost per month when the user decided (FIXED: its monthly amount; ANT: the month's total there). */
  monthlyCents: number;
  /** Recurrence the suggestion came from (ended or not): rows of other recurrences never count. */
  recurrenceId: string | null;
}

export interface SavingsRow {
  id: string;
  type: string;
  description: string | null;
  amountCents: number;
  /** YYYY-MM-DD */
  date: string;
  /** Planning month YYYY-MM. */
  month: string;
  paid: boolean;
  invoicePayment: boolean;
  recurringTransactionId: string | null;
}

export interface MonthCheck {
  month: string;
  spentCents: number;
  status: 'CONFIRMED' | 'RETURNED';
}

export interface DecisionCheck extends SavingsDecision {
  status: DecisionStatus;
  confirmedMonths: number;
  realizedCents: number;
  /** First month the charge came back, when it did. */
  returnedMonth: string | null;
  months: MonthCheck[];
}

/**
 * Does the row belong to the charge of this decision? Same normalized description; for a decision on a recurrence, a
 * row linked to ANOTHER recurrence (a second charge with the same name, in another account) is not this charge, while
 * an unlinked one (the bank, a capture) is. An ANT habit is made of small purchases only.
 */
function matcher(d: SavingsDecision): (r: SavingsRow) => boolean {
  if (d.key.startsWith('rec:')) {
    const id = d.key.slice(4);
    return (r) => r.recurringTransactionId === id;
  }
  const base = d.key.includes('#') ? d.key.slice(0, d.key.lastIndexOf('#')) : d.key;
  const sameRecurrence = (r: SavingsRow) =>
    !d.recurrenceId || r.recurringTransactionId === null || r.recurringTransactionId === d.recurrenceId;
  const size = (r: SavingsRow) => d.kind !== 'ANT' || r.amountCents <= ANT_MAX_CENTS;
  return (r) => normalizeDescription(r.description) === base && sameRecurrence(r) && size(r);
}

export function checkDecisions(decisions: readonly SavingsDecision[], rows: readonly SavingsRow[], today: string): DecisionCheck[] {
  const current = today.slice(0, 7);
  const paid = rows.filter((r) => r.type === 'EXPENSE' && r.paid && !r.invoicePayment);

  return decisions.map((d) => {
    const matches = matcher(d);
    const spentByMonth = new Map<string, number>();
    for (const r of paid) {
      if (r.month <= d.decidedMonth || !matches(r)) continue;
      spentByMonth.set(r.month, (spentByMonth.get(r.month) ?? 0) + r.amountCents);
    }
    const returnsAt = (cents: number) => cents * 2 >= d.monthlyCents && cents > 0;

    const months: MonthCheck[] = [];
    let confirmedMonths = 0;
    let returnedMonth: string | null = null;
    for (let m = addMonths(d.decidedMonth, 1); m < current; m = addMonths(m, 1)) {
      const spentCents = spentByMonth.get(m) ?? 0;
      const status = returnsAt(spentCents) ? 'RETURNED' : 'CONFIRMED';
      months.push({ month: m, spentCents, status });
      if (status === 'RETURNED') returnedMonth ??= m;
      else if (returnedMonth === null) confirmedMonths += 1;
    }
    if (returnedMonth === null && current > d.decidedMonth && returnsAt(spentByMonth.get(current) ?? 0)) returnedMonth = current;

    const status: DecisionStatus = returnedMonth !== null ? 'RETURNED' : confirmedMonths > 0 ? 'CONFIRMED' : 'PENDING';
    return { ...d, status, confirmedMonths, realizedCents: confirmedMonths * d.monthlyCents, returnedMonth, months };
  });
}
