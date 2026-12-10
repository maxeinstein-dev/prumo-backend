import { prisma } from '../../shared/db/prisma.js';
import { CategoryName, CategoryType } from '../../shared/enums/index.js';
import { monthOrRangeWhere } from '../../shared/utils/competence.js';
import { normalizeCategoryName } from '../../shared/utils/categoryHelpers.js';
import { budgetSpendingWhere, sumSpending } from '../budgets/budget-spending.js';
import { getBudgetSummary } from '../budgets/budgets.service.js';
import { getReview } from '../review/review.service.js';
import { buildHomeSummary, buildSavingsBlock, type BudgetLine, type HomeSummary } from './home-summary.js';
import { loadNetWorth } from './net-worth.loader.js';
import { loadCardDebtSummary, loadGoalsHeld, loadMoneyInAccountsCents } from '../accounts/money-definitions.loader.js';

/** Most months the net worth walks back for the month shown (its own limit). */
const NET_WORTH_MAX_MONTHS = 36;
const INVESTMENTS_NAME = normalizeCategoryName('Investimentos');

const toCents = (reais: number): number => Math.round(reais * 100);

function monthsFrom(month: string, current: string): number {
  const diff = (Number(current.slice(0, 4)) - Number(month.slice(0, 4))) * 12 + Number(current.slice(5, 7)) - Number(month.slice(5, 7));
  return Math.min(NET_WORTH_MAX_MONTHS, Math.max(1, diff + 1));
}

/**
 * The household's "Investimentos": its custom expense category of that name (ignoring case and accents), else the
 * system one. Null when neither has a budget (see home-summary.ts: no goal then).
 */
async function investmentsCategoryOf(householdId: string, budgetNames: ReadonlySet<string>): Promise<string | null> {
  const custom = await prisma.category.findMany({ where: { householdId, type: CategoryType.EXPENSE }, select: { id: true, name: true } });
  const named = custom.find((c) => normalizeCategoryName(c.name) === INVESTMENTS_NAME && budgetNames.has(`CUSTOM:${c.id}`));
  if (named) return `CUSTOM:${named.id}`;
  return budgetNames.has(CategoryName.INVESTMENTS) ? CategoryName.INVESTMENTS : null;
}

/**
 * What of a budget's measured amount is already paid, and how much of that came from recurring charges: one read of
 * its paid entries (same rule as the budget, see budget-spending.ts), scaled to the measure of the budget (whole or own
 * share) the way the budget scales its spending.
 */
async function paidParts(
  householdId: string,
  month: string,
  b: { categoryName: string; spending: number; measured: number },
): Promise<{ paidCents: number; recurringCents: number }> {
  if (b.spending <= 0) return { paidCents: 0, recurringCents: 0 };
  const where = budgetSpendingWhere({ householdId, categoryName: b.categoryName, type: CategoryType.EXPENSE }, monthOrRangeWhere({ month }));
  const rows = await prisma.transaction.findMany({ where: { ...where, paid: true }, select: { amount: true, isRefund: true, recurringTransactionId: true } });
  const scale = b.measured / b.spending;
  return {
    paidCents: toCents(sumSpending(rows) * scale),
    recurringCents: toCents(sumSpending(rows.filter((r) => r.recurringTransactionId !== null)) * scale),
  };
}

/** The expense budgets of the month and the name of the household's "Investimentos" among them. */
async function readBudgets(householdId: string, month: string) {
  const summary = await getBudgetSummary({ householdId, month } as never);
  // Only expense budgets: an income budget above its limit is good news, never something to look at
  // A percentage ceiling with no income base in force has no value ("sem teto calculável"): nothing to judge or to be a goal
  const budgets = summary.budgets.filter((b): b is typeof b & { monthlyLimit: number } => b.type === CategoryType.EXPENSE && b.monthlyLimit !== null);
  const investmentsCategoryName = await investmentsCategoryOf(householdId, new Set(budgets.map((b) => b.categoryName)));
  return { budgets, investmentsCategoryName };
}

type ReadBudget = Awaited<ReturnType<typeof readBudgets>>['budgets'][number];

/**
 * The planned amount of the household's Investimentos budget in `month`, in cents; null without that budget. The
 * contribution of the portfolio starts from it (carteira L16).
 */
export async function loadInvestmentsBudgetCents(householdId: string, month: string): Promise<number | null> {
  const { budgets, investmentsCategoryName } = await readBudgets(householdId, month);
  const invest = budgets.find((b) => b.categoryName === investmentsCategoryName);
  return invest ? toCents(invest.monthlyLimit) : null;
}

async function lineOf(householdId: string, month: string, b: ReadBudget): Promise<BudgetLine> {
  return { categoryName: b.categoryName, limitCents: toCents(b.monthlyLimit), measuredCents: toCents(b.measured), ...(await paidParts(householdId, month, b)) };
}

/** The net worth as of `today`, and the figures of `month` in it (the last one when the month is outside the window). */
export async function loadShownNetWorth(householdId: string, month: string, today: string) {
  // The same local day as the rest: the net worth's own default is the UTC day, a month ahead late on the last night
  const netWorth = await loadNetWorth({ householdId, months: monthsFrom(month, today.slice(0, 7)), today: new Date(`${today}T00:00:00.000Z`) } as never);
  const shown = netWorth.months.find((m) => m.month === month) ?? netWorth.months[netWorth.months.length - 1];
  const estimated = netWorth.composition.some((c) => c.kind === 'investment' && c.estimated);
  return { netWorth, shown, estimated };
}

/**
 * The saved-against-goal block and the accumulated of the month, read once for the Início and for the Economias
 * screen: only the Investimentos budget has its paid entries read here.
 */
export async function loadSavingsBlock(params: { householdId: string; month: string; today: string }) {
  const { householdId, month, today } = params;
  const { budgets, investmentsCategoryName } = await readBudgets(householdId, month);
  const invest = budgets.find((b) => b.categoryName === investmentsCategoryName);
  const lines = invest ? [await lineOf(householdId, month, invest)] : [];
  const { netWorth, shown, estimated } = await loadShownNetWorth(householdId, month, today);
  // P36: the accumulated is the goals and piggy banks plus the investments (the value of the portfolio, from the net worth)
  // Known limit: for a past month the investments are the ones of that month (net worth series) but the goals are what they
  // hold today (a goal keeps no history of its balance), so the accumulated of an old month mixes the two dates.
  const goals = await loadGoalsHeld(householdId);
  const input = {
    investmentsCategoryName,
    budgets: lines,
    investmentsCents: shown ? toCents(shown.investments) : 0,
    reservesCents: shown ? toCents(shown.reserves) : 0,
    goalsCents: goals.cents,
    accumulatedEstimated: estimated,
  };
  return { input, savings: buildSavingsBlock(input), netWorth, shown, goals };
}

export async function loadHomeSummary(params: { householdId: string; month: string; today: string }): Promise<HomeSummary> {
  const { householdId, month, today } = params;
  const current = today.slice(0, 7);

  const { budgets, investmentsCategoryName } = await readBudgets(householdId, month);
  const lines: BudgetLine[] = await Promise.all(budgets.map((b) => lineOf(householdId, month, b)));
  const { shown, estimated } = await loadShownNetWorth(householdId, month, today);
  const goals = await loadGoalsHeld(householdId);
  // P36: the money in the accounts and the card debt come from the one definition; the debt is null when its read fails
  const [moneyInAccountsCents, cardDebt] = await Promise.all([loadMoneyInAccountsCents(householdId), loadCardDebtSummary(householdId, today).catch(() => null)]);

  const review = month <= current ? await getReview(prisma as never, { householdId, month }) : null;
  // The Início looks for possible mistakes: an item whose entries are all still unpaid is a forecast the user typed
  const suggestions = review?.suggestions ?? [];
  const ids = [...new Set(suggestions.flatMap((s) => s.transactionIds ?? []))];
  const paid = ids.length
    ? new Set((await prisma.transaction.findMany({ where: { id: { in: ids }, householdId }, select: { id: true, paid: true } })).filter((t) => t.paid).map((t) => t.id))
    : new Set<string>();
  const reviewItems = suggestions.filter((s) => (s.transactionIds ?? []).some((id) => paid.has(id)));

  const summary = buildHomeSummary({
    month,
    today,
    investmentsCategoryName,
    budgets: lines,
    review: reviewItems.map((s) => ({ kind: s.kind, key: s.key, label: s.label, cents: s.oneOffCents ?? 0 })),
    investmentsCents: shown ? toCents(shown.investments) : 0,
    reservesCents: shown ? toCents(shown.reserves) : 0,
    goalsCents: goals.cents,
    accumulatedEstimated: estimated,
  });
  return { ...summary, moneyInAccountsCents, cardDebt };
}
