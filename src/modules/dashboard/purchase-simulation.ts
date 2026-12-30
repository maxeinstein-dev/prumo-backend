import { CodedError } from '../../shared/errors/app-error.js';
import { GENERAL_BUDGET_CATEGORY } from '../../shared/enums/index.js';
import { addMonths } from '../../shared/utils/competence.js';
import { pickEffectiveBudgets } from '../budgets/budget-effective.js';
import type { PurchaseComparison } from './purchase-comparison.js';
import { SPENDING_MONTHS } from './usual-spending.js';

/** Most installments a simulated purchase may have. */
export const MAX_SIMULATED_INSTALLMENTS = 24;
/** How many months the average of the past expenses looks at (the months before the current one). */
export const AVERAGE_MONTHS = SPENDING_MONTHS;

/**
 * Splits a purchase in whole cents: the parts add up to the total and the cents the division leaves go one each to the
 * first parts (100.00 in 3 = 33.34 + 33.33 + 33.33). Every part is at least one cent.
 * @throws CodedError
 */
export function splitInstallmentCents(totalCents: number, installments: number): number[] {
  if (!Number.isInteger(totalCents) || totalCents <= 0) throw new CodedError('PURCHASE_SIM_AMOUNT_INVALID', 'The purchase amount must be a positive value in whole cents');
  if (!Number.isInteger(installments) || installments < 1 || installments > MAX_SIMULATED_INSTALLMENTS) {
    throw new CodedError('PURCHASE_SIM_INSTALLMENTS_OUT_OF_RANGE', `The number of installments must be between 1 and ${MAX_SIMULATED_INSTALLMENTS}`, { max: MAX_SIMULATED_INSTALLMENTS });
  }
  const base = Math.floor(totalCents / installments);
  if (base < 1) throw new CodedError('INSTALLMENT_AMOUNT_TOO_SMALL', 'The amount is too small for that many installments');
  const extra = totalCents - base * installments;
  return Array.from({ length: installments }, (_, i) => base + (i < extra ? 1 : 0));
}

/** The months of the installments, one per month from `firstMonth` ('YYYY-MM'). */
export function installmentMonths(firstMonth: string, installments: number): string[] {
  return Array.from({ length: installments }, (_, i) => addMonths(firstMonth, i));
}

export interface SimulationBudget {
  categoryName: string;
  type: string;
  month: Date;
  endMonth?: Date | null;
  limitCents: number;
  /** WHOLE (default) or OWN_SHARE: an own-share budget is judged on my part only, like the Budgets page. */
  measure?: string | null;
}

export interface SimulationInput {
  /** The months shown, in order: the current month up to the last installment. */
  months: readonly string[];
  firstMonth: string;
  installmentCents: readonly number[];
  /** Expenses already posted, by planning month, then by category (whole cents, positive). */
  postedByMonth: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Expenses the recurrences have not generated yet, by month, then by category (whole cents, positive). */
  forecastByMonth: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Expected income by month (whole cents). */
  incomeByMonth: ReadonlyMap<string, number>;
  budgets: readonly SimulationBudget[];
  /** Category of the purchase, when chosen: its budget is judged too. */
  categoryName?: string;
  /** Total expense of the months of the average (whole cents). */
  averageTotalCents: number;
  /** What other people owe on the posted expenses, by month, then by category (cents). */
  theirPostedByMonth?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** The default split of the recurrences not generated yet: the part of other people, by month and category (cents). */
  theirForecastByMonth?: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** My part of the purchase when it will be split (percent, 0 < p <= 100); 100 when not given. */
  ownSharePercent?: number;
  /** Paid in the first month shown (today) besides the installments. */
  downPaymentCents?: number;
  /** The price at once, when the shop gives one: what it leaves in the ceilings of the first month shown is told too. */
  cashCents?: number;
}

export interface SimulationMonth {
  month: string;
  committed: number;
  committedPosted: number;
  committedForecast: number;
  postedByCategory: Record<string, number>;
  newInstallment: number;
  total: number;
  expectedIncome: number;
  leftover: number;
  leftoverWithoutPurchase: number;
}

export interface BudgetOverrun {
  month: string;
  scope: 'GENERAL' | 'CATEGORY';
  categoryName: string;
  limit: number;
  projected: number;
  withoutPurchase: number;
}

/** What a ceiling looks like in a month with the purchase, forecast bills included; `left` below zero = over the limit. */
export interface CeilingAfterPurchase {
  month: string;
  limit: number;
  projected: number;
  left: number;
}

export interface PurchaseCeiling {
  scope: 'GENERAL' | 'CATEGORY';
  categoryName: string;
  /** Paying at once: the current month. Null without a price at once or without a ceiling in that month. */
  cash: CeilingAfterPurchase | null;
  /** In installments: the month with the least left among the ones the purchase falls in. */
  installments: CeilingAfterPurchase | null;
}

export interface PurchaseSimulation {
  firstMonth: string;
  /** The installments, in reais, first to last. */
  installments: number[];
  months: SimulationMonth[];
  hasExpectedIncome: boolean;
  /** The month with the smallest leftover among the ones that hold an installment. */
  tightest: { month: string; leftover: number; leftoverWithoutPurchase: number } | null;
  /** Months with an installment where the purchase takes a budget above its limit. */
  budgetOverruns: BudgetOverrun[];
  averageExpense: { months: number; amount: number };
  /** My part of the purchase, in percent: the new installment, the total, the leftover and the budgets count only it. */
  ownSharePercent: number;
  /** The ceiling of the category, when chosen, then the general one; the ones without a limit are left out. */
  ceilings: PurchaseCeiling[];
  /** At once or in installments; null without a price at once. */
  comparison: ({ yield: PurchaseYield; everyday: EverydaySpending } & PurchaseComparison) | null;
}

/** The usual spending the cash flow does not know, taken off the account to tell what fits. */
export interface EverydaySpending {
  /** My part, in reais a month. */
  monthly: number;
  /** How many past months the average covers; 0 = no past expenses, so nothing was taken off. */
  months: number;
}

/** The yield the comparison used for the money that stays in the account. */
export interface PurchaseYield {
  cdiPercent: number;
  /** Percent a month, net of tax, up to the last installment; null when no CDI is stored (no yield is counted). */
  monthlyPct: number | null;
  cdiDate: string | null;
}

const sumOf = (m: ReadonlyMap<string, number> | undefined): number => {
  let total = 0;
  for (const v of m?.values() ?? []) total += v;
  return total;
};
const reais = (cents: number): number => cents / 100;
/** My cents of an installment: rounded to the cent, never more than the installment. */
const ownPart = (cents: number, percent: number): number => (percent >= 100 ? cents : Math.min(cents, Math.round((cents * percent) / 100)));

/** Pure: the simulation from the already loaded figures. All sums are in whole cents until the very end. */
export function buildPurchaseSimulation(input: SimulationInput): Omit<PurchaseSimulation, 'comparison'> {
  const ownPercent = input.ownSharePercent ?? 100;
  const at = (map: ReadonlyMap<string, ReadonlyMap<string, number>> | undefined, month: string, category?: string): number =>
    category === undefined ? sumOf(map?.get(month)) : map?.get(month)?.get(category) ?? 0;
  /** What a budget counts in a month before the purchase: everything, or my part only for an own-share budget. */
  const baseFor = (budget: SimulationBudget, month: string, category?: string): number => {
    const whole = at(input.postedByMonth, month, category) + at(input.forecastByMonth, month, category);
    if (budget.measure !== 'OWN_SHARE') return whole;
    return whole - at(input.theirPostedByMonth, month, category) - at(input.theirForecastByMonth, month, category);
  };
  const installmentOf = new Map(installmentMonths(input.firstMonth, input.installmentCents.length).map((m, i) => [m, input.installmentCents[i]!]));
  if (input.downPaymentCents) installmentOf.set(input.months[0]!, (installmentOf.get(input.months[0]!) ?? 0) + input.downPaymentCents);
  /** A ceiling with `wholeCents` of the purchase in the month: an own-share one counts my part, a whole one all of it. */
  const ceilingWith = (categoryName: string, month: string, wholeCents: number) => {
    const budget = pickEffectiveBudgets(input.budgets.filter((b) => b.type === 'EXPENSE'), month).find((b) => b.categoryName === categoryName);
    if (!budget) return null;
    const before = baseFor(budget, month, categoryName === GENERAL_BUDGET_CATEGORY ? undefined : categoryName);
    return { limitCents: budget.limitCents, before, projected: before + (budget.measure === 'OWN_SHARE' ? ownPart(wholeCents, ownPercent) : wholeCents) };
  };
  const scopes: Array<Pick<PurchaseCeiling, 'scope' | 'categoryName'>> = [{ scope: 'GENERAL', categoryName: GENERAL_BUDGET_CATEGORY }];
  if (input.categoryName) scopes.push({ scope: 'CATEGORY', categoryName: input.categoryName });
  const months: SimulationMonth[] = [];
  const budgetOverruns: BudgetOverrun[] = [];

  for (const month of input.months) {
    const posted = sumOf(input.postedByMonth.get(month));
    const forecast = sumOf(input.forecastByMonth.get(month));
    const wholeInstallment = installmentOf.get(month) ?? 0;
    const installment = ownPart(wholeInstallment, ownPercent);
    const income = input.incomeByMonth.get(month) ?? 0;
    const committed = posted + forecast;
    months.push({
      month,
      committed: reais(committed),
      committedPosted: reais(posted),
      committedForecast: reais(forecast),
      postedByCategory: Object.fromEntries([...(input.postedByMonth.get(month) ?? [])].filter(([, v]) => v > 0).map(([k, v]) => [k, reais(v)])),
      newInstallment: reais(installment),
      total: reais(committed + installment),
      expectedIncome: reais(income),
      leftover: reais(income - committed - installment),
      leftoverWithoutPurchase: reais(income - committed),
    });

    if (wholeInstallment === 0) continue;
    for (const { scope, categoryName } of scopes) {
      const c = ceilingWith(categoryName, month, wholeInstallment);
      if (c && c.projected > c.limitCents) budgetOverruns.push({ month, scope, categoryName, limit: reais(c.limitCents), projected: reais(c.projected), withoutPurchase: reais(c.before) });
    }
  }

  const afterPurchase = (categoryName: string, month: string, wholeCents: number): CeilingAfterPurchase | null => {
    const c = ceilingWith(categoryName, month, wholeCents);
    return c && { month, limit: reais(c.limitCents), projected: reais(c.projected), left: reais(c.limitCents - c.projected) };
  };
  const ceilings = [...scopes].reverse().flatMap(({ scope, categoryName }): PurchaseCeiling[] => {
    const cash = input.cashCents === undefined ? null : afterPurchase(categoryName, input.months[0]!, input.cashCents);
    const installments = input.months
      .flatMap((month) => {
        const cents = installmentOf.get(month) ?? 0;
        const after = cents > 0 ? afterPurchase(categoryName, month, cents) : null;
        return after ? [after] : [];
      })
      .reduce<CeilingAfterPurchase | null>((least, c) => (least === null || c.left < least.left ? c : least), null);
    return cash || installments ? [{ scope, categoryName, cash, installments }] : [];
  });

  const withInstallment = months.filter((m) => m.newInstallment > 0);
  const tightest = withInstallment.reduce<SimulationMonth | null>((min, m) => (min === null || m.leftover < min.leftover ? m : min), null);
  return {
    firstMonth: input.firstMonth,
    installments: input.installmentCents.map(reais),
    months,
    hasExpectedIncome: months.some((m) => m.expectedIncome > 0),
    tightest: tightest && { month: tightest.month, leftover: tightest.leftover, leftoverWithoutPurchase: tightest.leftoverWithoutPurchase },
    budgetOverruns,
    averageExpense: { months: AVERAGE_MONTHS, amount: reais(Math.round(input.averageTotalCents / AVERAGE_MONTHS)) },
    ownSharePercent: ownPercent,
    ceilings,
  };
}
