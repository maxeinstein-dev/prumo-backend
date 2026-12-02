import { z } from 'zod';
import { CategoryType, GENERAL_BUDGET_CATEGORY } from '../../shared/enums/index.js';
import { localDateSchema } from '../../shared/utils/dateSchema.js';
import { categoryNameSchema } from '../categories/categories.schema.js';

/**
 * Category type enum for budgets
 */
export const categoryTypeEnum = z.nativeEnum(CategoryType);

/**
 * Budget categoryName: a system enum value, a "CUSTOM:<uuid>" id, OR the
 * budget-only "GENERAL" pseudo-category (total income/expense for the month).
 * GENERAL is valid for budgets only, so it lives here rather than in the
 * shared categoryNameSchema (which also governs transactions).
 */
export const budgetCategoryNameSchema = z.union([
  z.literal(GENERAL_BUDGET_CATEGORY),
  categoryNameSchema,
]);

/** How the budget is measured: the full spending (WHOLE) or the own share (OWN_SHARE, expense budgets only). */
export const budgetMeasureEnum = z.enum(['WHOLE', 'OWN_SHARE']);
const OWN_SHARE_ONLY_EXPENSE = 'Only an expense budget can be measured by the own share';

/** P27 L6: the ceiling as a percentage of the income base: above 0 and at most 100 (12.5 = 12.5%). */
const incomeSharePercentSchema = z.coerce.number().gt(0, 'The percentage must be above 0').max(100, 'The percentage must be at most 100');
/** A 'YYYY-MM' month, from 2000 on. */
const monthKeySchema = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Month must be in YYYY-MM format (from 2000)');
const AMOUNT_OR_SHARE = 'Send the monthly limit or the income share, exactly one of them';

/**
 * Create budget request
 */
export const createBudgetSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will create personal household if not provided
  categoryName: budgetCategoryNameSchema,
  monthlyLimit: z.coerce.number().positive('Monthly limit must be positive').optional(),
  // P27 L6: a percentage of the household's income base instead of a fixed amount
  incomeSharePercent: incomeSharePercentSchema.optional(),
  month: localDateSchema,
  type: categoryTypeEnum,
  measure: budgetMeasureEnum.default('WHOLE'),
})
  .refine((v) => v.measure !== 'OWN_SHARE' || v.type === CategoryType.EXPENSE, { message: OWN_SHARE_ONLY_EXPENSE, path: ['measure'] })
  .refine((v) => (v.monthlyLimit === undefined) !== (v.incomeSharePercent === undefined), { message: AMOUNT_OR_SHARE, path: ['monthlyLimit'] });

export type CreateBudgetInput = z.infer<typeof createBudgetSchema>;

/**
 * Update budget request
 */
export const updateBudgetSchema = z.object({
  monthlyLimit: z.coerce.number().positive('Monthly limit must be positive').optional(),
  incomeSharePercent: incomeSharePercentSchema.optional(),
  // Same parsing as on create: 'YYYY-MM-DD' is a local day (z.coerce.date read it as UTC midnight, the evening before)
  month: localDateSchema.optional(),
  type: categoryTypeEnum.optional(),
  measure: budgetMeasureEnum.optional(),
  // Last month the budget is in force (any day of it); null takes the end away
  endMonth: localDateSchema.nullable().optional(),
}).refine((v) => v.monthlyLimit === undefined || v.incomeSharePercent === undefined, { message: AMOUNT_OR_SHARE, path: ['monthlyLimit'] });

export type UpdateBudgetInput = z.infer<typeof updateBudgetSchema>;

/**
 * Budget ID param
 */
export const budgetIdParamSchema = z.object({
  budgetId: z.string().uuid(),
});

export type BudgetIdParam = z.infer<typeof budgetIdParamSchema>;

/**
 * List budgets query
 */
export const listBudgetsQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  // P27 L6: the month the ceilings are resolved in (default: the current month, never before a budget starts)
  month: monthKeySchema.optional(),
});

/** P27 L6: ?month= of the single-budget reads and writes (same meaning as in the list). */
export const budgetViewQuerySchema = z.object({ month: monthKeySchema.optional() });

export type ListBudgetsQuery = z.infer<typeof listBudgetsQuerySchema>;

/**
 * Budget summary query
 */
export const budgetSummaryQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be in YYYY-MM format')
    .optional(),
  startDate: localDateSchema.optional(),
  endDate: localDateSchema.optional(),
});

export type BudgetSummaryQuery = z.infer<typeof budgetSummaryQuerySchema>;


/**
 * P27 L6: income base. GET /budgets/income-base?month=YYYY-MM (the base of the month, default the current one).
 */
export const incomeBaseQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: monthKeySchema.optional(),
});

export type IncomeBaseQuery = z.infer<typeof incomeBaseQuerySchema>;

/** DELETE /budgets/income-base?month=YYYY-MM: removes the value typed for that month (the month is required). */
export const incomeBaseDeleteQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: monthKeySchema,
});

/** PUT /budgets/income-base: a base in reais typed for ONE month (default: the current month); it holds for that month only. */
export const incomeBaseBodySchema = z.object({
  householdId: z.string().uuid().optional(),
  // R$ 10 million: far above any income, and keeps percent x base inside the safe integers of the cents math
  amount: z.coerce.number().positive('The income base must be positive').max(10_000_000, 'The income base is too large'),
  month: monthKeySchema.optional(),
});

export type IncomeBaseBody = z.infer<typeof incomeBaseBodySchema>;
