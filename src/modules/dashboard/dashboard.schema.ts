import { z } from 'zod';

/**
 * Dashboard overview query parameters
 */
export const dashboardOverviewQuerySchema = z.object({
  householdId: z.string().uuid(),
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in YYYY-MM format'),
});

export type DashboardOverviewQuery = z.infer<typeof dashboardOverviewQuerySchema>;

/**
 * Dashboard overview response types
 */
export interface DashboardSummary {
  totalIncome: number;
  totalExpense: number;
  balance: number;
}

export interface DashboardTrend {
  incomeChange: number;
  expenseChange: number;
  balanceChange: number;
  incomeTrend: 'up' | 'down' | 'stable';
  expenseTrend: 'up' | 'down' | 'stable';
}

export interface DashboardForecast {
  predictedIncome: number;
  predictedExpense: number;
  predictedBalance: number;
}

export interface CategoryBreakdown {
  name: string;
  income: number;
  expense: number;
  /** Expense by the user's own share: each expense minus what other people owe the user on it (never below zero). */
  ownExpense: number;
  total: number;
}

export interface MonthlyComparisonItem {
  month: string;
  income: number;
  expense: number;
}

export interface BalanceEvolutionItem {
  month: string;
  balance: number;
}

export interface FixedVsVariable {
  fixed: number;
  variable: number;
  fixedPercentage: number;
  variablePercentage: number;
}

export interface BudgetVsRealized {
  category: string;
  type: 'INCOME' | 'EXPENSE';
  budgeted: number;
  spent: number;
  /** `spent` by the user's own share (expense budgets; equal to `spent` for income budgets and without shares). */
  ownSpent: number;
  remaining: number;
  percentage: number;
  /** 'reached': the spending is exactly the limit (all of it used); 'exceeded': above the limit. */
  status: 'ok' | 'warning' | 'reached' | 'exceeded';
}

export interface DashboardHeatmapDay {
  day: number;
  amount: number;
}

export interface DashboardOverviewResponse {
  /** Accrual: a card purchase counts in its own month, the invoice payment does not count (budgets read it the same way). */
  summary: DashboardSummary;
  /**
   * Cash: what came into and left the cash accounts on days of the month. The invoice payment counts, a card purchase
   * does not (its invoice carries it), transfers between own accounts do not. The Início forecast reads this one.
   */
  cashSummary: DashboardSummary;
  trend: DashboardTrend;
  forecast: DashboardForecast;
  categoryBreakdown: CategoryBreakdown[];
  monthlyComparison: MonthlyComparisonItem[];
  balanceEvolution: BalanceEvolutionItem[];
  fixedVsVariable: FixedVsVariable;
  budgetVsRealized: BudgetVsRealized[];
  heatmap: {
    month: string;
    data: DashboardHeatmapDay[];
    total: number;
    daysInMonth: number;
  };
}

/**
 * Projected cash flow query: `accountId` is one cash account (omit it for all of them), `days` the length of the
 * period after today (1 to 180, default 90).
 */
export const cashFlowQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  accountId: z.string().uuid().optional(),
  days: z.coerce.number().int().min(1).max(180).default(90),
});

export type CashFlowQuery = z.infer<typeof cashFlowQuerySchema>;

/** P45 L3: month by month forecast. `from` is the first month ('YYYY-MM', the current one when absent); `months` is 1 to 12 (default 12). */
export const monthForecastQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  from: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'from must be YYYY-MM').optional(),
  months: z.coerce.number().int().min(1).max(12).default(12),
});

export type MonthForecastQuery = z.infer<typeof monthForecastQuerySchema>;

/** Month close query: the month to check, 'YYYY-MM'. */
export const monthCloseQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM'),
});

export type MonthCloseQuery = z.infer<typeof monthCloseQuerySchema>;

/** Record a month conference: the balance the statement shows (an invoice total for a card), for one account. */
export const monthCloseBodySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM'),
  accountId: z.string().uuid(),
  informedBalance: z.number().finite().min(-1_000_000_000_000).max(1_000_000_000_000),
});

export type MonthCloseBody = z.infer<typeof monthCloseBodySchema>;

/** Net worth query: `months` is how many months back from the current one, included (1 to 36, default 12). */
export const netWorthQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  months: z.coerce.number().int().min(1).max(36).default(12),
});

export type NetWorthQuery = z.infer<typeof netWorthQuerySchema>;

/** GET /dashboard/income-split: one month ('YYYY-MM'). */
export const spendingByMethodQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  months: z.coerce.number().int().min(1).max(12).default(6),
  to: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'to must be YYYY-MM').optional(),
});

/** GET /dashboard/home (P27 L2): the month of the Início. */
export const homeQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM'),
});

export const savingsQuerySchema = homeQuerySchema;

export const incomeSplitQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month must be YYYY-MM'),
});

const wholeCents = (v: number): boolean => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;

/**
 * POST /dashboard/purchase-simulation: a purchase to look at, nothing is saved. The amount is in reais with at most 2
 * decimals and must leave at least one cent per installment; the first month defaults from the card's closing day.
 */
export const purchaseSimulationBodySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    totalAmount: z.number().finite().positive().max(1_000_000_000),
    installments: z.number().int().min(1).max(24),
    firstMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'firstMonth must be YYYY-MM').optional(),
    accountId: z.string().uuid().optional(),
    categoryName: z.string().min(1).max(60).optional(),
    // My part of a purchase that will be split with someone (percent, up to 2 decimals): only it counts
    ownSharePercent: z.number().gt(0).max(100).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-9, 'ownSharePercent takes at most 2 decimals').optional(),
    // The offer to compare: the price at once, against the installments (which add up to totalAmount) plus a down payment
    cashPrice: z.number().finite().positive().max(1_000_000_000).refine(wholeCents, 'cashPrice must have at most 2 decimal places').optional(),
    downPayment: z.number().finite().min(0).max(1_000_000_000).refine(wholeCents, 'downPayment must have at most 2 decimal places').optional(),
    cashbackPercent: z.number().min(0).max(100).optional(),
    yieldCdiPercent: z.number().min(0).max(300).optional(),
  })
  .refine((b) => Math.abs(b.totalAmount * 100 - Math.round(b.totalAmount * 100)) < 1e-6, { message: 'totalAmount must have at most 2 decimal places', path: ['totalAmount'] })
  .refine((b) => Math.round(b.totalAmount * 100) >= b.installments, { message: 'totalAmount is too small for that many installments', path: ['totalAmount'] });

export type PurchaseSimulationBody = z.infer<typeof purchaseSimulationBodySchema>;
