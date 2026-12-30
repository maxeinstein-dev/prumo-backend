import { isCashAccountType } from '../accounts/money-definitions.js';
import { effectiveMonth, monthDistance } from '../../shared/utils/competence.js';
import { deductionCents, type TheirShare } from '../people/own-share.js';

/** How many full months the averages of past spending look at (the months before the current one). */
export const SPENDING_MONTHS = 6;

const cents = (amount: { toNumber(): number }): number => Math.round(Math.abs(amount.toNumber()) * 100);

export interface PastSpendingRow {
  id: string;
  type: string;
  amount: { toNumber(): number };
  date: Date;
  competenceMonth: string | null;
  recurringTransactionId: string | null;
  installmentId: string | null;
  totalInstallments: number | null;
  refundOfTransactionId: string | null;
  account: { type: string } | null;
}

/**
 * The usual spending of a month: my part of the past purchases on a cash account or a card, refunds taken off. With
 * `everydayOnly`, without what a recurrence or an installment series brings (and the refunds of those): the part the cash
 * flow does not know. The average starts at the first past month with an expense, so a new household is not divided by
 * months it did not use the app.
 */
export function usualSpending(past: readonly PastSpendingRow[], theirShares: ReadonlyMap<string, TheirShare>, lastMonth: string, options: { everydayOnly: boolean }): { monthlyCents: number; months: number } {
  const expenses = past.filter((r) => r.type === 'EXPENSE');
  if (expenses.length === 0) return { monthlyCents: 0, months: 0 };
  const left = (r: PastSpendingRow): boolean => options.everydayOnly && Boolean(r.recurringTransactionId || r.installmentId || r.totalInstallments);
  const leftIds = new Set(expenses.filter(left).map((r) => r.id));
  let total = 0;
  for (const row of past) {
    if (row.type !== 'EXPENSE' && row.type !== 'INCOME') continue; // an aporte is not spending
    if (!row.account || !(isCashAccountType(row.account.type) || row.account.type === 'CREDIT')) continue;
    if (left(row) || (row.refundOfTransactionId && leftIds.has(row.refundOfTransactionId))) continue;
    const share = theirShares.get(row.id);
    const mine = cents(row.amount) - (share ? deductionCents(share) : 0);
    total += row.type === 'INCOME' ? -mine : mine;
  }
  const firstMonth = expenses.map((r) => effectiveMonth(r)).reduce((a, b) => (a < b ? a : b));
  const months = monthDistance(firstMonth, lastMonth) + 1;
  return { monthlyCents: Math.max(0, Math.round(total / months)), months };
}
