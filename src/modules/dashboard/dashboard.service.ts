import { prisma } from '../../shared/db/prisma.js';
import { DEFAULT_LOCALE, type AppLocale } from '../../shared/i18n/locale.js';
import { parseMonthFilter } from '../../shared/utils/pagination.js';
import { addMonths, effectiveMonth, effectiveMonthRangeWhere, effectiveMonthWhere } from '../../shared/utils/competence.js';
import { deductionCents, loadTheirShares, ownAmountCents, type TheirShare } from '../people/own-share.js';
import { forecastBatch } from '../recurring-transactions/recurring-forecast.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { TransactionType, CategoryType, GENERAL_BUDGET_CATEGORY, getCategoriesByType, getCategoryColor, CATEGORY_NAME_DISPLAY } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryName } from '../../shared/utils/categoryHelpers.js';
import { budgetStatusOf } from '../budgets/budget-status.js';
import { pickEffectiveBudgets } from '../budgets/budget-effective.js';
import { effectiveLimit } from '../budgets/budget-income-share.js';
import { loadIncomeBasesFor } from '../budgets/income-base.loader.js';
import { SETTLEMENT_LINK, isPaidSettlement, isSettlement } from '../transactions/settlement-income.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { NOT_INVOICE_PAYMENT, expenseDelta, incomeDelta, isInvestmentContribution, isRefundRow } from '../budgets/budget-spending.js';
import { NOT_BALANCE_ADJUSTMENT_WHERE } from '../transactions/balance-adjustment.js';
import type {
  DashboardOverviewQuery,
  DashboardOverviewResponse,
  DashboardSummary,
  DashboardTrend,
  DashboardForecast,
  CategoryBreakdown,
  MonthlyComparisonItem,
  BalanceEvolutionItem,
  FixedVsVariable,
  BudgetVsRealized,
  DashboardHeatmapDay,
} from './dashboard.schema.js';

/**
 * Get complete dashboard overview with all aggregated data
 */
/** Accounts whose money is cash (the invoice of a card leaves one of them when it is paid). */
const CASH_ACCOUNT_TYPES = ['CHECKING', 'SAVINGS', 'CASH'] as const;

/** A row of one of the cash accounts: the cash view of a month holds only those (card purchases ride on the invoice). */
const isCashAccountRow = (t: { account?: { type: string } | null }): boolean => (CASH_ACCOUNT_TYPES as readonly string[]).includes(t.account?.type ?? '');

/**
 * P45 L3: the cash summary (`cashSummary` of the overview: income and expense by the day the money moved, in the cash
 * accounts) of several months in one read, in reais. The same rows and the same sums the Início starts from.
 */
export async function loadCashSummaryByMonth(householdId: string, months: readonly string[]): Promise<Map<string, { income: number; expense: number }>> {
  return (await loadCashMonthData(householdId, months)).summary;
}

/**
 * The same read, plus the settlements with people of each month (received and paid, in reais). The summary leaves them out
 * (neither income nor spending of the household); the "Mês a mês" counts them, because they are money that moved.
 */
export async function loadCashMonthData(
  householdId: string,
  months: readonly string[],
): Promise<{ summary: Map<string, { income: number; expense: number }>; settlements: Map<string, { received: number; paid: number }> }> {
  const summaryByMonth = new Map<string, { income: number; expense: number }>();
  const settlementsByMonth = new Map<string, { received: number; paid: number }>();
  if (months.length === 0) return { summary: summaryByMonth, settlements: settlementsByMonth };
  const first = parseMonthFilter(months.reduce((a, b) => (a < b ? a : b))).start;
  const last = parseMonthFilter(months.reduce((a, b) => (a > b ? a : b))).end;
  const rows = await prisma.transaction.findMany({
    where: { householdId, date: { gte: first, lte: last }, account: { type: { in: [...CASH_ACCOUNT_TYPES] } }, ...NOT_BALANCE_ADJUSTMENT_WHERE },
    include: { account: { select: { type: true } }, ...SETTLEMENT_LINK },
  });
  for (const month of months) {
    const { start, end } = parseMonthFilter(month);
    const monthRows = rows.filter((t) => t.date >= start && t.date <= end && isCashAccountRow(t));
    const summary = calculateSummary(monthRows);
    summaryByMonth.set(month, { income: summary.totalIncome, expense: summary.totalExpense });
    let received = 0;
    let paid = 0;
    for (const t of monthRows) {
      if (isSettlement(t)) received += Math.round(Math.abs(t.amount.toNumber()) * 100);
      else if (isPaidSettlement(t)) paid += Math.round(Math.abs(t.amount.toNumber()) * 100);
    }
    settlementsByMonth.set(month, { received: received / 100, paid: paid / 100 });
  }
  return { summary: summaryByMonth, settlements: settlementsByMonth };
}

export async function getDashboardOverview(query: DashboardOverviewQuery, locale: AppLocale = DEFAULT_LOCALE): Promise<DashboardOverviewResponse> {
  const { householdId, month } = query;
  const { start: monthStart, end: monthEnd } = parseMonthFilter(month);

  // Calculate previous month for trends
  const [year, monthNum] = month.split('-').map(Number);
  const prevMonth = monthNum === 1 
    ? `${year - 1}-12` 
    : `${year}-${String(monthNum - 1).padStart(2, '0')}`;

  // Accrual, like the budgets (budgetSpendingWhere): a card purchase counts in its own month and the payment of a
  // card invoice does not count (the purchases already did). So no account is left out here.
  // Fetch all data in parallel
  const [
    monthRows,
    previousMonthTransactions,
    budgetRows,
    recurringTransactionsRaw,
    last12MonthsData,
    theirShares,
  ] = await Promise.all([
    // Current month transactions, read once for both views of the month: the planning month (reference month when
    // set, else the month of the date) and the days of the month (the cash view). They are told apart below.
    prisma.transaction.findMany({
      where: {
        householdId,
        OR: [effectiveMonthWhere(month), { date: { gte: monthStart, lte: monthEnd } }],
        ...NOT_BALANCE_ADJUSTMENT_WHERE,
      },
      include: {
        account: { select: { type: true } },
        // The two accounts of a transfer: an aporte counts in the budgets (P24)
        fromAccount: { select: { type: true } },
        toAccount: { select: { type: true } },
        // A settlement with a person is not income (P37 L1)
        ...SETTLEMENT_LINK,
      },
    }),
    // Previous month transactions
    prisma.transaction.findMany({
      where: {
        householdId,
        AND: [effectiveMonthWhere(prevMonth), NOT_INVOICE_PAYMENT],
        ...NOT_BALANCE_ADJUSTMENT_WHERE,
      },
      include: {
        account: { select: { type: true } },
        ...SETTLEMENT_LINK,
      },
    }),
    // Budgets that started on or before the month: the ones in force in it are picked below (a budget repeats)
    prisma.budget.findMany({
      where: {
        householdId,
        month: { lte: monthEnd },
      },
    }),
    // Recurring transactions (active)
    prisma.recurringTransaction.findMany({
      where: { householdId, isActive: true },
      include: {
        account: { select: { type: true } },
      },
    }),
    // Last 12 months aggregated data (balance evolution); the last 6 of them are the monthly comparison
    getMonthlyAggregates(householdId, 12, month),
    // What other people owe on the expenses of the month (one query over the shares only)
    loadTheirShares(prisma, householdId, { AND: [effectiveMonthWhere(month)] } as never),
  ]);

  // Accrual: the planning month, without invoice payments (the purchases already counted)
  const currentMonthTransactions = monthRows.filter((t) => effectiveMonth(t) === month && !isInvoicePayment(t));
  // Cash: the days of the month in the cash accounts, invoice payments included (card purchases ride on the invoice)
  const cashMonthTransactions = monthRows.filter((t) => t.date >= monthStart && t.date <= monthEnd && isCashAccountRow(t));

  // Infer transaction type from category for recurring transactions
  const incomeCategories = getCategoriesByType(CategoryType.INCOME);
  // What each recurrence is expected to carry next month (its forecast strategy decides, not the stored amount)
  const nextMonth = addMonths(month, 1);
  const forecastBatchOf = await forecastBatch(prisma, recurringTransactionsRaw);
  // One that ends before the forecast month starts adds nothing to it (it stays active until the job notices the end)
  const forecastMonthStart = `${nextMonth}-01`;
  const recurringTransactions = recurringTransactionsRaw
    .filter((rt) => !(rt.endDate && dayString(rt.endDate) < forecastMonthStart))
    .map(rt => ({
    ...rt,
    expectedAmount: forecastBatchOf.expected(rt, nextMonth).amount,
    type: incomeCategories.includes(rt.categoryName as any) 
      ? TransactionType.INCOME 
      : TransactionType.EXPENSE,
  }));

  // Calculate summary
  const summary = calculateSummary(currentMonthTransactions);
  const cashSummary = calculateSummary(cashMonthTransactions);
  const previousSummary = calculateSummary(previousMonthTransactions);

  // Calculate trend
  const trend = calculateTrend(summary, previousSummary);

  // Calculate forecast (based on last month + recurring)
  const forecast = calculateForecast(previousSummary, recurringTransactions);

  // Calculate category breakdown
  const categoryBreakdown = calculateCategoryBreakdown(currentMonthTransactions, theirShares);

  // Monthly comparison (last 6 months)
  const monthlyComparison = formatMonthlyComparison(last12MonthsData.slice(-6), locale);

  // Balance evolution (last 12 months)
  const balanceEvolution = formatBalanceEvolution(last12MonthsData, locale);

  // Fixed vs Variable
  const fixedVsVariable = calculateFixedVsVariable(
    currentMonthTransactions,
    recurringTransactions
  );

  // Budget vs Realized. The ceiling of each budget in this month comes from the one function every reader uses (P27 L6);
  // a percentage with no income base in force has no ceiling to compare with and is left out.
  const budgets = pickEffectiveBudgets(budgetRows, month);
  const incomeBases = await loadIncomeBasesFor(prisma, householdId, budgets);
  const resolvedBudgets = budgets.flatMap((b) => {
    const monthlyLimit = effectiveLimit(b, incomeBases, month);
    return monthlyLimit === null ? [] : [{ ...b, monthlyLimit }];
  });
  const budgetVsRealized = calculateBudgetVsRealized(
    resolvedBudgets,
    currentMonthTransactions,
    summary,
    theirShares
  );

  // Heatmap (daily spending)
  const heatmap = buildHeatmap(month, currentMonthTransactions);

  return {
    summary,
    cashSummary,
    trend,
    forecast,
    categoryBreakdown,
    monthlyComparison,
    balanceEvolution,
    fixedVsVariable,
    budgetVsRealized,
    heatmap,
  };
}

/**
 * Calculate income/expense summary from transactions
 */
function calculateSummary(
  transactions: Array<{
    type: string;
    isRefund?: boolean | null;
    amount: { toNumber: () => number } | number;
    accountId: string | null;
    account: { type: string } | null;
  }>
): DashboardSummary {
  let totalIncome = 0;
  let totalExpense = 0;

  for (const t of transactions) {
    // Exclude transfers and allocations
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) {
      continue;
    }

    // A refund is not income: it takes its amount off the expense (see budget-spending.ts)
    totalIncome += incomeDelta(t);
    totalExpense += expenseDelta(t);
  }

  return {
    totalIncome,
    totalExpense,
    balance: totalIncome - totalExpense,
  };
}

/**
 * Calculate trend comparing current and previous month
 */
function calculateTrend(current: DashboardSummary, previous: DashboardSummary): DashboardTrend {
  const incomeChange = previous.totalIncome > 0
    ? ((current.totalIncome - previous.totalIncome) / previous.totalIncome) * 100
    : (current.totalIncome > 0 ? 100 : 0);

  const expenseChange = previous.totalExpense > 0
    ? ((current.totalExpense - previous.totalExpense) / previous.totalExpense) * 100
    : (current.totalExpense > 0 ? 100 : 0);

  const previousBalance = previous.totalIncome - previous.totalExpense;
  const currentBalance = current.totalIncome - current.totalExpense;
  const balanceChange = previousBalance !== 0
    ? ((currentBalance - previousBalance) / Math.abs(previousBalance)) * 100
    : (currentBalance !== 0 ? (currentBalance > 0 ? 100 : -100) : 0);

  return {
    incomeChange,
    expenseChange,
    balanceChange,
    incomeTrend: incomeChange > 0 ? 'up' : incomeChange < 0 ? 'down' : 'stable',
    expenseTrend: expenseChange > 0 ? 'up' : expenseChange < 0 ? 'down' : 'stable',
  };
}

/**
 * Calculate forecast for next month
 */
function calculateForecast(
  previousSummary: DashboardSummary,
  recurringTransactions: Array<{
    type: string;
    amount: { toNumber: () => number } | number;
    /** The amount of the next occurrence by the recurrence's forecast strategy (falls back to `amount`). */
    expectedAmount?: number;
    accountId: string | null;
    account: { type: string } | null;
    frequency?: string;
  }>
): DashboardForecast {
  // Base prediction on previous month
  let predictedIncome = previousSummary.totalIncome;
  let predictedExpense = previousSummary.totalExpense;

  // Add recurring transactions (a recurrence on a card is spending too)
  for (const rt of recurringTransactions) {
    const amount = rt.expectedAmount ?? (typeof rt.amount === 'number' ? rt.amount : rt.amount.toNumber());
    // For periodic transactions (e.g. BIWEEKLY salary), the per-occurrence amount
    // needs to be multiplied by the number of occurrences that fall in a month
    // so that the monthly forecast reflects the real impact (e.g. quinzenal 8,000 -> 16,000).
    const monthlyMultiplier = getMonthlyMultiplier(rt.frequency);

    if (rt.type === TransactionType.INCOME) {
      predictedIncome += amount * monthlyMultiplier;
    } else if (rt.type === TransactionType.EXPENSE) {
      predictedExpense += Math.abs(amount) * monthlyMultiplier;
    }
  }

  return {
    predictedIncome,
    predictedExpense,
    predictedBalance: predictedIncome - predictedExpense,
  };
}

/**
 * Return how many occurrences of a recurring transaction fall in a typical month
 * based on its frequency. Used to scale periodic amounts for monthly forecasts.
 *
 * Note: BIWEEKLY is labeled "Quinzenal" in pt-BR and other locales where it is
 * commonly used as "twice per month" (e.g. salaries paid on the 15th and 30th),
 * so we treat it as exactly 2 occurrences per month for forecasting purposes.
 * For other frequencies we use a yearly average (52/12, 26/12) so the projection
 * is statistically representative over a 12-month window.
 */
function getMonthlyMultiplier(frequency?: string): number {
  switch (frequency) {
    case 'DAILY':
      // ~30 days per month
      return 30;
    case 'WEEKLY':
      // ~4.33 weeks per month
      return 52 / 12;
    case 'BIWEEKLY':
      // Treated as twice per month to match user expectation of "quinzenal".
      return 2;
    case 'MONTHLY':
      return 1;
    case 'YEARLY':
      return 1 / 12;
    default:
      return 1;
  }
}

/** The own share of one expense transaction (|amount| minus what people owe the user on it, floor zero), in reais. */
function ownExpenseOf(t: { id?: string; type?: string; isRefund?: boolean | null }, amount: number, theirShares: ReadonlyMap<string, TheirShare>): number {
  const share = t.id ? theirShares.get(t.id) : undefined;
  const own = share ? ownAmountCents(Math.round(Math.abs(amount) * 100), share.theirCents) / 100 : Math.abs(amount);
  // A refund takes its own part off (a refund nobody divided is all the user's own, see own-share.ts)
  return isRefundRow({ type: t.type ?? '', isRefund: t.isRefund }) ? -own : own;
}

/**
 * Calculate spending by category
 */
function calculateCategoryBreakdown(
  transactions: Array<{
    type: string;
    isRefund?: boolean | null;
    amount: { toNumber: () => number } | number;
    categoryName: string | null;
    accountId: string | null;
    account: { type: string } | null;
    id?: string;
  }>,
  theirShares: ReadonlyMap<string, TheirShare> = new Map()
): CategoryBreakdown[] {
  const categoryMap = new Map<string, { income: number; expense: number; ownExpense: number }>();

  for (const t of transactions) {
    if (!t.categoryName) continue;
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) continue;

    const amount = typeof t.amount === 'number' ? t.amount : t.amount.toNumber();
    
    if (!categoryMap.has(t.categoryName)) {
      categoryMap.set(t.categoryName, { income: 0, expense: 0, ownExpense: 0 });
    }

    const cat = categoryMap.get(t.categoryName)!;
    cat.income += incomeDelta(t);
    if ((t.type === TransactionType.EXPENSE && !isPaidSettlement(t)) || isRefundRow(t)) {
      cat.expense += expenseDelta(t);
      cat.ownExpense += ownExpenseOf(t, amount, theirShares);
    }
  }

  return Array.from(categoryMap.entries())
    .map(([name, data]) => ({
      name,
      income: data.income,
      expense: data.expense,
      ownExpense: data.ownExpense,
      total: data.income - data.expense,
    }))
    .filter(c => c.income !== 0 || c.expense !== 0)
    .sort((a, b) => b.expense - a.expense);
}

/**
 * Get monthly aggregated data for the last N months
 */
async function getMonthlyAggregates(
  householdId: string,
  months: number,
  currentMonth: string,
): Promise<Array<{ month: string; income: number; expense: number }>> {
  // Oldest to newest, the current month last
  const monthList: string[] = [];
  for (let i = months - 1; i >= 0; i--) monthList.push(addMonths(currentMonth, -i));

  // One read for the whole window: the rows whose effective month is in it, bucketed by that month
  const transactions = await prisma.transaction.findMany({
    where: {
      householdId,
      AND: [effectiveMonthRangeWhere(monthList[0]!, currentMonth), NOT_INVOICE_PAYMENT],
      ...NOT_BALANCE_ADJUSTMENT_WHERE,
    },
    select: { type: true, amount: true, isRefund: true, date: true, competenceMonth: true, ...SETTLEMENT_LINK },
  });

  const byMonth = new Map(monthList.map((m) => [m, { month: m, income: 0, expense: 0 }]));
  for (const t of transactions) {
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) continue;
    const bucket = byMonth.get(effectiveMonth(t));
    if (!bucket) continue;

    bucket.income += incomeDelta(t);
    bucket.expense += expenseDelta(t);
  }

  return monthList.map((m) => byMonth.get(m)!);
}

/**
 * Format monthly comparison data
 */
function formatMonthlyComparison(
  data: Array<{ month: string; income: number; expense: number }>,
  locale: AppLocale,
): MonthlyComparisonItem[] {
  return data.map(d => ({
    month: formatMonthLabel(d.month, locale),
    income: d.income,
    expense: d.expense,
  }));
}

/**
 * Format balance evolution data
 */
function formatBalanceEvolution(
  data: Array<{ month: string; income: number; expense: number }>,
  locale: AppLocale,
): BalanceEvolutionItem[] {
  let runningBalance = 0;
  return data.map(d => {
    runningBalance += d.income - d.expense;
    return {
      month: formatMonthLabel(d.month, locale),
      balance: runningBalance,
    };
  });
}

/**
 * Short label of a month in the language of the account: "2024-01" -> "jan" (Portuguese) or "Jan" (English).
 */
function formatMonthLabel(month: string, locale: AppLocale): string {
  const [year, monthNum] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, monthNum - 1, 1));
  return date.toLocaleString(locale, { month: 'short', timeZone: 'UTC' }).replace('.', '');
}

/**
 * Calculate fixed vs variable expenses
 */
function calculateFixedVsVariable(
  transactions: Array<{
    type: string;
    isRefund?: boolean | null;
    amount: { toNumber: () => number } | number;
    accountId: string | null;
    account: { type: string } | null;
    recurringTransactionId: string | null;
  }>,
  recurringTransactions: Array<{ id: string }>
): FixedVsVariable {
  const recurringIds = new Set(recurringTransactions.map(rt => rt.id));
  
  let fixed = 0;
  let variable = 0;

  for (const t of transactions) {
    // Expenses, and refunds as negative expense (fixed + variable always equals the month's expense)
    const amount = expenseDelta(t);
    if (amount === 0) continue;

    // If transaction is linked to a recurring transaction, it's fixed
    if (t.recurringTransactionId && recurringIds.has(t.recurringTransactionId)) {
      fixed += amount;
    } else {
      variable += amount;
    }
  }

  const total = fixed + variable;
  return {
    fixed,
    variable,
    fixedPercentage: total > 0 ? (fixed / total) * 100 : 0,
    variablePercentage: total > 0 ? (variable / total) * 100 : 0,
  };
}

/**
 * Calculate budget vs realized
 */
function calculateBudgetVsRealized(
  budgets: Array<{
    categoryName: string;
    type: string;
    monthlyLimit: { toNumber: () => number } | number;
  }>,
  transactions: Array<{
    type: string;
    isRefund?: boolean | null;
    amount: { toNumber: () => number } | number;
    categoryName: string | null;
    accountId: string | null;
    account: { type: string } | null;
    fromAccount?: { type: string } | null;
    toAccount?: { type: string } | null;
    id?: string;
  }>,
  summary: DashboardSummary,
  theirShares: ReadonlyMap<string, TheirShare> = new Map()
): BudgetVsRealized[] {
  // Calculate spending by category
  const categorySpending = new Map<string, number>();
  const categoryOwnSpending = new Map<string, number>();
  let ownTotalExpense = 0;
  const categoryIncome = new Map<string, number>();
  // Aportes (P24): spending of the budgets like on the budget screen (budgetSpendingWhere), whole (nobody divides one),
  // but not of the income/expense summary, which keeps transfers out.
  let contributionCents = 0;

  for (const t of transactions) {
    if (isInvestmentContribution(t)) {
      const amount = Math.abs(typeof t.amount === 'number' ? t.amount : t.amount.toNumber());
      contributionCents += Math.round(amount * 100);
      if (t.categoryName) {
        categorySpending.set(t.categoryName, (categorySpending.get(t.categoryName) || 0) + amount);
        categoryOwnSpending.set(t.categoryName, (categoryOwnSpending.get(t.categoryName) || 0) + amount);
      }
      continue;
    }
    if (!t.categoryName) continue;
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) continue;

    const amount = Math.abs(typeof t.amount === 'number' ? t.amount : t.amount.toNumber());

    // A refund lowers the spending of its category (negative expense) and is never income
    if ((t.type === TransactionType.EXPENSE && !isPaidSettlement(t)) || isRefundRow(t)) {
      categorySpending.set(t.categoryName, (categorySpending.get(t.categoryName) || 0) + expenseDelta(t));
      const own = ownExpenseOf(t, amount, theirShares);
      categoryOwnSpending.set(t.categoryName, (categoryOwnSpending.get(t.categoryName) || 0) + own);
    } else if (t.type === TransactionType.INCOME && !isSettlement(t)) {
      categoryIncome.set(t.categoryName, (categoryIncome.get(t.categoryName) || 0) + amount);
    }
  }

  if (theirShares.size === 0) {
    ownTotalExpense = summary.totalExpense;
  } else {
    // Same set as calculateSummary (the General budget counts every expense, with or without category)
    for (const t of transactions) {
      if (t.type !== TransactionType.EXPENSE && !isRefundRow(t)) continue;
      ownTotalExpense += ownExpenseOf(t, typeof t.amount === 'number' ? t.amount : t.amount.toNumber(), theirShares);
    }
  }

  return budgets.map(budget => {
    const budgeted = typeof budget.monthlyLimit === 'number' ? budget.monthlyLimit : budget.monthlyLimit.toNumber();
    const isExpenseBudget = budget.type === CategoryType.EXPENSE || budget.type === 'EXPENSE';
    let spent: number;
    let ownSpent: number;

    if (budget.categoryName === 'Geral' || budget.categoryName === GENERAL_BUDGET_CATEGORY) {
      // General budget - use total
      const contributions = contributionCents / 100;
      spent = isExpenseBudget ? summary.totalExpense + contributions : summary.totalIncome;
      ownSpent = isExpenseBudget ? ownTotalExpense + contributions : spent;
    } else {
      spent = isExpenseBudget
        ? (categorySpending.get(budget.categoryName) || 0)
        : (categoryIncome.get(budget.categoryName) || 0);
      ownSpent = isExpenseBudget ? (categoryOwnSpending.get(budget.categoryName) || 0) : spent;
    }

    const percentage = budgeted > 0 ? (spent / budgeted) * 100 : 0;
    const remaining = budgeted - spent;
    const status = budgetStatusOf(spent, budgeted);

    return {
      category: budget.categoryName,
      type: (isExpenseBudget ? 'EXPENSE' : 'INCOME') as 'INCOME' | 'EXPENSE',
      budgeted,
      spent,
      ownSpent,
      remaining,
      percentage: Math.min(percentage, 1000), // Cap at 1000%
      status,
    };
  }).sort((a, b) => {
    // Sort: exceeded first, then reached, then warning, then ok
    const statusOrder = { exceeded: 0, reached: 1, warning: 2, ok: 3 };
    if (statusOrder[a.status] !== statusOrder[b.status]) {
      return statusOrder[a.status] - statusOrder[b.status];
    }
    return b.percentage - a.percentage;
  });
}

/**
 * Heatmap of daily spending: the expenses the month already counts (reference month, no invoice payments), put on
 * the calendar day of their date. A date whose day does not exist in the month (31 Oct with reference month Nov)
 * goes to the last day, so the total is always the month's expense.
 */
function buildHeatmap(
  month: string,
  transactions: ReadonlyArray<{ type: string; isRefund?: boolean | null; amount: { toNumber(): number }; date: Date }>,
): { month: string; data: DashboardHeatmapDay[]; total: number; daysInMonth: number } {
  const daysInMonth = parseMonthFilter(month).end.getUTCDate();
  const cents = new Array<number>(daysInMonth + 1).fill(0);
  for (const t of transactions) {
    const delta = expenseDelta(t);
    if (delta === 0) continue;
    const day = Math.min(t.date.getUTCDate(), daysInMonth);
    cents[day]! += Math.round(delta * 100);
  }

  const data: DashboardHeatmapDay[] = [];
  let totalCents = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    data.push({ day, amount: cents[day]! / 100 });
    totalCents += cents[day]!;
  }
  return { month, data, total: totalCents / 100, daysInMonth };
}
