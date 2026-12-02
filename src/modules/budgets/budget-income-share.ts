import { monthOfDate } from '../../shared/utils/competence.js';

/**
 * P27 L6: the ceiling of a budget is either a fixed amount (`monthlyLimit`) or a percentage of the household's income
 * base of the month (`incomeSharePercent`). EVERY reader of a ceiling goes through `resolveBudgetLimit` /
 * `effectiveLimitCents`, so the budget summary, the Início, the alerts, the goal of the Economias screen, the dashboard
 * and the simulator show one number.
 *
 * - A fixed budget is its amount, whatever the bases are.
 * - A percentage budget is `percent x base of that month`, in cents, rounded half up to the cent. The base of a month
 *   is month by month (income-base.ts): the value typed by hand for exactly that month, else the automatic one (habitual
 *   net salary + the cash benefits of that reference month). Nothing carries over from one month to the next.
 * - A percentage with no base for the month has no ceiling: `limitCents` is null ("not calculable"), never zero.
 */

/** A value typed by hand: the month it holds for ('YYYY-MM', or the stored UTC-midnight date) and the amount in cents. */
export interface IncomeBaseRow {
  month: string | Date;
  amountCents: number;
}

type DecimalLike = number | { toNumber(): number };

/** The fields of a budget row that decide its ceiling (a row without the percentage field is a fixed budget). */
/** The base a month resolves to, whatever its source (hand value or automatic): what the readers ask. */
export interface IncomeBaseResolver {
  baseCents(month: string): number | null;
}

/** What the readers take: the resolver of the household, or just hand-typed rows (each holds for its own month only). */
export type IncomeBases = IncomeBaseResolver | readonly IncomeBaseRow[];

export interface BudgetLimitFields {
  monthlyLimit: DecimalLike;
  incomeSharePercent?: DecimalLike | null;
}

export interface ResolvedLimit {
  /** `fixed`: the amount typed; `share`: a percentage of the income base. */
  form: 'fixed' | 'share';
  /** The ceiling in cents; null for a percentage with no base. */
  limitCents: number | null;
  /** The percentage (12.5 = 12.5%) when `form` is `share`. */
  sharePercent: number | null;
  /** The base of the month, in cents, when `form` is `share` and one exists. */
  baseCents: number | null;
}

const num = (v: DecimalLike): number => (typeof v === 'number' ? v : v.toNumber());
const monthKey = (m: string | Date): string => (typeof m === 'string' ? m : monthOfDate(m));

/** The value typed by hand for exactly `month` ('YYYY-MM'), in cents; null when there is none (it never carries over). */
export function pickIncomeBase(rows: readonly IncomeBaseRow[], month: string): number | null {
  for (const row of rows) if (monthKey(row.month) === month) return row.amountCents;
  return null;
}

/** The base of `month` for the readers: from the resolver, or from hand-typed rows alone. */
export function incomeBaseOf(bases: IncomeBases, month: string): number | null {
  return 'baseCents' in bases ? bases.baseCents(month) : pickIncomeBase(bases, month);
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
export function resolveBudgetLimit(budget: BudgetLimitFields, bases: IncomeBases, month: string): ResolvedLimit {
  const percent = budget.incomeSharePercent == null ? null : num(budget.incomeSharePercent);
  if (percent === null) {
    return { form: 'fixed', limitCents: Math.round(num(budget.monthlyLimit) * 100), sharePercent: null, baseCents: null };
  }
  const baseCents = incomeBaseOf(bases, month);
  return { form: 'share', limitCents: baseCents === null ? null : shareLimitCents(baseCents, percent), sharePercent: percent, baseCents };
}

/** The ceiling of `budget` in the month, in cents; null when it is a percentage with no base. */
export function effectiveLimitCents(budget: BudgetLimitFields, bases: IncomeBases, month: string): number | null {
  return resolveBudgetLimit(budget, bases, month).limitCents;
}

/** The same ceiling in reais (the unit the API speaks); null when there is none. */
export function effectiveLimit(budget: BudgetLimitFields, bases: IncomeBases, month: string): number | null {
  const cents = effectiveLimitCents(budget, bases, month);
  return cents === null ? null : cents / 100;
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
