import { monthOfDate } from '../../shared/utils/competence.js';

/**
 * P27 L6: the ceiling of a budget is either a fixed amount (`monthlyLimit`) or a percentage of the household's income
 * base in force in the month (`incomeSharePercent`). EVERY reader of a ceiling goes through `resolveBudgetLimit` /
 * `effectiveLimitCents`, so the budget summary, the Início, the alerts, the goal of the Economias screen, the dashboard
 * and the simulator show one number.
 *
 * - A fixed budget is its amount, whatever the bases are.
 * - A percentage budget is `percent x base in force in that month`, in cents, rounded half up to the cent. The base in
 *   force in month M is the newest one that starts on or before M (like a budget, see budget-effective.ts): changing
 *   the base from March on never rewrites February.
 * - A percentage with no base in force has no ceiling: `limitCents` is null ("not calculable"), never zero.
 */

/** An income base: the month it starts to hold ('YYYY-MM', or the stored UTC-midnight date) and the amount in cents. */
export interface IncomeBaseRow {
  month: string | Date;
  amountCents: number;
}

type DecimalLike = number | { toNumber(): number };

/** The fields of a budget row that decide its ceiling (a row without the percentage field is a fixed budget). */
export interface BudgetLimitFields {
  monthlyLimit: DecimalLike;
  incomeSharePercent?: DecimalLike | null;
}

export interface ResolvedLimit {
  /** `fixed`: the amount typed; `share`: a percentage of the income base. */
  form: 'fixed' | 'share';
  /** The ceiling in cents; null for a percentage with no base in force. */
  limitCents: number | null;
  /** The percentage (12.5 = 12.5%) when `form` is `share`. */
  sharePercent: number | null;
  /** The base in force in the month, in cents, when `form` is `share` and one exists. */
  baseCents: number | null;
}

const num = (v: DecimalLike): number => (typeof v === 'number' ? v : v.toNumber());
const monthKey = (m: string | Date): string => (typeof m === 'string' ? m : monthOfDate(m));

/** The base in force in `month` ('YYYY-MM'), in cents; null before the first one. */
export function pickIncomeBase(rows: readonly IncomeBaseRow[], month: string): number | null {
  let best: IncomeBaseRow | null = null;
  for (const row of rows) {
    if (monthKey(row.month) > month) continue;
    if (best === null || monthKey(row.month) > monthKey(best.month)) best = row;
  }
  return best ? best.amountCents : null;
}

/**
 * `percent` of `baseCents`, to the cent, half up. Integer math on the percentage in ten-thousandths (the column keeps
 * four decimals), so 12.5% of 100020 is exactly 12502.5 -> 12503 and no float noise decides the rounding.
 */
export function shareLimitCents(baseCents: number, percent: number): number {
  const parts = Math.round(percent * 10000);
  return Math.floor((baseCents * parts + 500000) / 1000000);
}

/** The ceiling of `budget` in the month, with the form that is in force. */
export function resolveBudgetLimit(budget: BudgetLimitFields, bases: readonly IncomeBaseRow[], month: string): ResolvedLimit {
  const percent = budget.incomeSharePercent == null ? null : num(budget.incomeSharePercent);
  if (percent === null) {
    return { form: 'fixed', limitCents: Math.round(num(budget.monthlyLimit) * 100), sharePercent: null, baseCents: null };
  }
  const baseCents = pickIncomeBase(bases, month);
  return { form: 'share', limitCents: baseCents === null ? null : shareLimitCents(baseCents, percent), sharePercent: percent, baseCents };
}

/** The ceiling of `budget` in the month, in cents; null when it is a percentage with no base in force. */
export function effectiveLimitCents(budget: BudgetLimitFields, bases: readonly IncomeBaseRow[], month: string): number | null {
  return resolveBudgetLimit(budget, bases, month).limitCents;
}

/** The same ceiling in reais (the unit the API speaks); null when there is none. */
export function effectiveLimit(budget: BudgetLimitFields, bases: readonly IncomeBaseRow[], month: string): number | null {
  const cents = effectiveLimitCents(budget, bases, month);
  return cents === null ? null : cents / 100;
}

/** The only database call the readers need: the income bases of a household (empty list = none). */
export interface IncomeBaseDb {
  householdIncomeBase: {
    findMany(args: { where: { householdId: string } }): Promise<Array<{ month: Date; amount: { toNumber(): number } }>>;
  };
}

/** Rows of the household's income bases as the pure functions read them. */
export async function loadIncomeBases(db: IncomeBaseDb, householdId: string): Promise<IncomeBaseRow[]> {
  const rows = await db.householdIncomeBase.findMany({ where: { householdId } });
  return rows.map((r) => ({ month: r.month, amountCents: Math.round(r.amount.toNumber() * 100) }));
}

/**
 * The bases the readers need for these budgets: read only when one of them is a percentage (a household with fixed
 * ceilings only never pays the query).
 */
export async function loadIncomeBasesFor(db: IncomeBaseDb, householdId: string, budgets: ReadonlyArray<{ incomeSharePercent?: unknown }>): Promise<IncomeBaseRow[]> {
  return budgets.some((b) => b.incomeSharePercent != null) ? loadIncomeBases(db, householdId) : [];
}

/** The current month ('YYYY-MM') in the server's local calendar, the default month of the budget screens. */
export function currentMonthKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/** The month a ceiling is shown in: the asked one (default the current month), never before the budget starts. */
export function viewMonth(budgetMonth: Date, asked?: string): string {
  const first = monthOfDate(budgetMonth);
  const wanted = asked ?? currentMonthKey();
  return wanted < first ? first : wanted;
}
