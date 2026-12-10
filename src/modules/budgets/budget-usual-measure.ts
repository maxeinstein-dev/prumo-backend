import { monthOfDate } from '../../shared/utils/competence.js';
import { measureOf, type BudgetMeasure } from './budget-spending.js';
import { pickEffectiveBudgets, type BudgetPeriodRow } from './budget-effective.js';

type Row = BudgetPeriodRow & { measure?: string | null };

/** The General budget decides; else the most common measure; a tie is WHOLE. */
function decide(rows: readonly Row[]): BudgetMeasure | null {
  if (rows.length === 0) return null;
  const general = rows.find((r) => r.categoryName === 'GENERAL');
  if (general) return measureOf(general);
  const own = rows.filter((r) => measureOf(r) === 'OWN_SHARE').length;
  return own > rows.length - own ? 'OWN_SHARE' : 'WHOLE';
}

/**
 * P39 L1: how a new expense ceiling is measured when nobody said. It follows the budgets the household already has, so
 * a ceiling does not end up measured differently from the others without the user noticing:
 * 1. the budgets in force in `monthKey`; 2. none: the most recent earlier month that had budgets; 3. none: WHOLE.
 */
export function usualMeasure(rows: readonly Row[], monthKey: string): BudgetMeasure {
  const expense = rows.filter((r) => r.type === 'EXPENSE');
  const inForce = decide(pickEffectiveBudgets(expense, monthKey));
  if (inForce) return inForce;
  const before = expense.filter((r) => monthOfDate(r.month) < monthKey);
  if (before.length === 0) return 'WHOLE';
  const latest = before.reduce((max, r) => (monthOfDate(r.month) > max ? monthOfDate(r.month) : max), '');
  return decide(before.filter((r) => monthOfDate(r.month) === latest)) ?? 'WHOLE';
}
