import { z } from 'zod';
import { paginationSchema, monthFilterSchema } from '../../shared/utils/pagination.js';
import { CategoryName, TransactionType } from '../../shared/enums/index.js';
import { localDateSchema } from '../../shared/utils/dateSchema.js';
import { categoryNameSchema } from '../categories/categories.schema.js';
import { COMPETENCE_MONTH_RE } from '../../shared/utils/competence.js';

/** Reference month 'YYYY-MM' (a calendar month, 01..12). */
export const competenceMonthSchema = z.string().regex(COMPETENCE_MONTH_RE, 'competenceMonth must be in YYYY-MM format');

/**
 * Transaction split input (for expense sharing)
 */
export const transactionSplitInputSchema = z.object({
  userId: z.string().uuid(),
  amount: z.coerce.number().positive('Split amount must be positive'),
  accountId: z.string().uuid().optional(), // Account to pay from (optional, will be auto-selected if not provided)
});

export type TransactionSplitInput = z.infer<typeof transactionSplitInputSchema>;

/**
 * Create transaction request
 */
// Helper to preprocess UUID fields: convert empty string or null to undefined
const uuidOrEmpty = z.preprocess(
  (val) => (val === '' || val === null || val === undefined ? undefined : val),
  z.string().uuid().optional()
);

/**
 * The type a client may write. ALLOCATION (balance set aside for a card limit) was retired in P32: old rows are still
 * read, filtered and deleted, but nothing creates or turns a transaction into one.
 */
const writableTypeSchema = z
  .nativeEnum(TransactionType)
  .optional()
  .superRefine((type, ctx) => {
    if (type === TransactionType.ALLOCATION) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Allocation transactions can no longer be created or set; use an income, expense or transfer' });
    }
  });

export const createTransactionSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will create personal household if not provided
  type: writableTypeSchema, // Optional - will be inferred from category if not provided
  accountId: uuidOrEmpty, // Optional for TRANSFER/ALLOCATION, required for INCOME/EXPENSE
  paidByPersonId: uuidOrEmpty, // P44: another person paid this expense: no account, the share "I owe them" is kept by the server
  categoryName: categoryNameSchema.optional(), // Optional for TRANSFER/ALLOCATION, required for INCOME/EXPENSE. Enum or "CUSTOM:uuid"
  amount: z.coerce.number().refine((val) => val !== 0, 'Amount cannot be zero'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  paid: z.boolean().default(true),
  // Transfer fields
  fromAccountId: uuidOrEmpty, // Required for TRANSFER
  toAccountId: uuidOrEmpty, // Required for TRANSFER
  // Allocation fields
  relatedEntityId: uuidOrEmpty, // Required for ALLOCATION (credit card ID)
  recurringTransactionId: uuidOrEmpty,
  installmentId: z.string().optional(),
  installmentNumber: z.number().int().positive().optional(),
  totalInstallments: z.number().int().positive().optional(),
  attachmentUrl: z.string().max(500).optional(), // Pode ser URL ou identificador técnico do pagamento de fatura (ver invoice-payment-link.ts)
  sourceRef: z.string().max(120).optional(), // Identificador de origem de importação (dedup exata / reimportação idempotente)
  competenceMonth: competenceMonthSchema.nullish(), // Mês de referência (INCOME/EXPENSE); null/omitido = mês da data
  isRefund: z.boolean().optional(), // Estorno: receita que cancela uma despesa (só INCOME); não conta como receita
  refundOfTransactionId: z.string().uuid().optional(), // P48 01: a compra que este estorno devolve (refund-link.ts)
  // Split expense fields (only for EXPENSE transactions in shared households)
  isSplit: z.boolean().optional().default(false),
  splits: z.array(transactionSplitInputSchema).optional(), // Array of splits when isSplit is true
  // P48 07: "Lançar a partir deste" in the cash flow: the entry IS the next occurrence of this recurrence (linked and the
  // recurrence moved on in the same database transaction). `dueDate` guards against a second tap (409).
  occurrenceOf: z
    .object({
      recurringId: z.string().uuid(),
      dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD'),
    })
    .optional(),
  // P48 08: "Lançar a partir deste" on a 13th, vacation or FGTS birthday withdrawal of the Fluxo: the income covers that
  // event of the employment (key format: payrollEventKey in payroll-events.ts). 409 when another entry already covers it.
  payrollEvent: z
    .object({
      employmentId: z.string().uuid(),
      key: z.string().min(1).max(80),
    })
    .optional(),
}).refine((data) => {
  // An expense paid by another person has no account (the service checks the rest and answers with the reason)
  if (data.paidByPersonId) {
    return !!data.categoryName && data.type !== TransactionType.TRANSFER && data.type !== TransactionType.ALLOCATION;
  }
  // If type is TRANSFER, fromAccountId and toAccountId are required
  if (data.type === TransactionType.TRANSFER) {
    return !!data.fromAccountId && !!data.toAccountId;
  }
  // If type is ALLOCATION, accountId and relatedEntityId are required
  if (data.type === TransactionType.ALLOCATION) {
    return !!data.accountId && !!data.relatedEntityId;
  }
  // If type is INCOME or EXPENSE, accountId and categoryName are required
  if (data.type === TransactionType.INCOME || data.type === TransactionType.EXPENSE) {
    return !!data.accountId && !!data.categoryName;
  }
  // If type is not specified, assume INCOME/EXPENSE and require accountId and categoryName
  return !!data.accountId && !!data.categoryName;
}, {
  message: 'Invalid combination of fields for transaction type',
}).refine((data) => {
  // A reference month belongs to income/expense rows; transfers and allocations are cash moves
  if (data.competenceMonth && (data.type === TransactionType.TRANSFER || data.type === TransactionType.ALLOCATION)) return false;
  return true;
}, {
  message: 'competenceMonth only applies to INCOME and EXPENSE transactions',
  path: ['competenceMonth'],
}).refine((data) => !(data.occurrenceOf && (data.recurringTransactionId || (data.type !== undefined && data.type !== TransactionType.INCOME && data.type !== TransactionType.EXPENSE))), {
  // P48 07: the occurrence is named once, and only an income or an expense is the occurrence of a recurrence
  message: 'occurrenceOf only applies to INCOME and EXPENSE transactions, without recurringTransactionId',
  path: ['occurrenceOf'],
}).refine((data) => !(data.payrollEvent && (data.type !== TransactionType.INCOME || data.isRefund === true || data.occurrenceOf || data.recurringTransactionId)), {
  // P48 08: only an income that is not a refund covers an event of the employment, and it is not a recurrence occurrence
  message: 'payrollEvent only applies to INCOME transactions that are not refunds, without occurrenceOf or recurringTransactionId',
  path: ['payrollEvent'],
}).refine((data) => {
  // If isSplit is true, splits array must be provided and not empty
  if (data.isSplit === true) {
    if (!data.splits || data.splits.length === 0) {
      return false;
    }
    // Validate that splits only apply to EXPENSE transactions
    // Cannot split TRANSFER, ALLOCATION, or INCOME
    if (data.type === TransactionType.TRANSFER || data.type === TransactionType.ALLOCATION || data.type === TransactionType.INCOME) {
      return false;
    }
    // If type is not specified, check categoryName to infer type (expense categories)
    const expenseCategories: CategoryName[] = [
      CategoryName.FOOD, CategoryName.TRANSPORTATION, CategoryName.HOUSING, CategoryName.HEALTHCARE,
      CategoryName.EDUCATION, CategoryName.ENTERTAINMENT, CategoryName.CLOTHING, CategoryName.UTILITIES,
      CategoryName.SUBSCRIPTIONS, CategoryName.ONLINE_SHOPPING, CategoryName.GROCERIES,
      CategoryName.RESTAURANT, CategoryName.FUEL, CategoryName.PHARMACY, CategoryName.OTHER_EXPENSES
    ];
    if (!data.type && data.categoryName) {
      // Custom categories require type to be set; system: must be expense
      if (typeof data.categoryName === 'string' && data.categoryName.startsWith('CUSTOM:')) return false;
      if (!expenseCategories.includes(data.categoryName as CategoryName)) return false;
    }
    // Validate that sum of splits equals transaction amount (with small tolerance for rounding)
    if (data.splits) {
      const totalSplits = data.splits.reduce((sum, split) => sum + split.amount, 0);
      const tolerance = 0.01; // 1 cent tolerance for rounding
      return Math.abs(totalSplits - Math.abs(data.amount)) <= tolerance;
    }
  }
  return true;
}, {
  message: 'Splits must be provided when isSplit is true, must sum to transaction amount, and only apply to EXPENSE transactions',
  path: ['splits'],
});

export type CreateTransactionInput = z.infer<typeof createTransactionSchema>;

/**
 * Update transaction request
 */
export const updateTransactionSchema = z.object({
  accountId: z.string().uuid().optional(),
  categoryName: categoryNameSchema.optional(),
  type: writableTypeSchema, // Allow changing transaction type (INCOME/EXPENSE)
  amount: z.coerce.number().refine((val) => val !== 0, 'Amount cannot be zero').optional(),
  description: z.string().max(255).optional(),
  date: z.coerce.date().optional(),
  notes: z.string().max(1000).nullable().optional(),
  paid: z.boolean().optional(),
  recurringTransactionId: z.string().uuid().nullable().optional(),
  installmentId: z.string().nullable().optional(),
  installmentNumber: z.number().int().positive().nullable().optional(),
  totalInstallments: z.number().int().positive().nullable().optional(),
  attachmentUrl: z.string().max(500).nullable().optional(), // Pode ser URL ou identificador técnico do pagamento de fatura (ver invoice-payment-link.ts)
  competenceMonth: competenceMonthSchema.nullable().optional(), // Mês de referência; null limpa (volta ao mês da data)
  isRefund: z.boolean().optional(), // Estorno (só INCOME)
  refundOfTransactionId: z.string().uuid().nullable().optional(), // P48 01: a compra deste estorno; null desfaz o vínculo
  // P48 08: null = the entry stops covering the event of the employment (the forecast comes back to the Fluxo).
  // P48 09 ("Já recebi"): { employmentId, key } = an income that already exists covers that event (409 when another does).
  payrollEvent: z
    .object({
      employmentId: z.string().uuid(),
      key: z.string().min(1).max(80),
    })
    .nullable()
    .optional(),
});

export type UpdateTransactionInput = z.infer<typeof updateTransactionSchema>;

/**
 * Transaction ID param
 */
export const transactionIdParamSchema = z.object({
  transactionId: z.string().uuid(),
});

export type TransactionIdParam = z.infer<typeof transactionIdParamSchema>;

/**
 * List transactions query
 */
export const listTransactionsQuerySchema = paginationSchema
  .merge(monthFilterSchema)
  .extend({
    householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
    accountId: z.string().uuid().optional(),
    categoryName: categoryNameSchema.optional(),
    type: z.nativeEnum(TransactionType).optional(), // Now supports TRANSFER and ALLOCATION
    startDate: localDateSchema.optional(),
    endDate: localDateSchema.optional(),
    // Inclusive range of planning months ('YYYY-MM'): rows whose reference month (else the month of the date) is in it
    monthFrom: competenceMonthSchema.optional(),
    monthTo: competenceMonthSchema.optional(),
    search: z.string().max(100).optional(),
    // paid=false lists the pending ones (forecasts waiting to be confirmed); paid=true the settled ones
    paid: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  })
  .refine((q) => !(q.month && (q.monthFrom || q.monthTo)), {
    message: 'Use either month or monthFrom/monthTo, not both',
    path: ['month'],
  })
  .refine((q) => !(q.monthFrom && q.monthTo && q.monthFrom > q.monthTo), {
    message: 'monthFrom must not be after monthTo',
    path: ['monthFrom'],
  });

export type ListTransactionsQuery = z.infer<typeof listTransactionsQuerySchema>;

/**
 * Transaction summary query
 */
export const transactionSummaryQuerySchema = monthFilterSchema.extend({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

export type TransactionSummaryQuery = z.infer<typeof transactionSummaryQuerySchema>;

/**
 * Batch create transactions
 */
export const batchCreateTransactionsSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will create personal household if not provided
  transactions: z.array(
    z.object({
      accountId: z.string().uuid(),
      categoryName: categoryNameSchema,
      amount: z.coerce.number().refine((val) => val !== 0, 'Amount cannot be zero'),
      description: z.string().max(255).optional(),
      date: localDateSchema,
      notes: z.string().max(1000).optional(),
      paid: z.boolean().default(true),
      recurringTransactionId: z.string().uuid().optional(),
      installmentId: z.string().optional(),
      installmentNumber: z.number().int().positive().optional(),
      totalInstallments: z.number().int().positive().optional(),
      sourceRef: z.string().max(120).optional(), // Identificador de origem de importação
    })
  ).min(1).max(100),
});

export type BatchCreateTransactionsInput = z.infer<typeof batchCreateTransactionsSchema>;

/**
 * Purchase in installments (P31 L1): the server divides the TOTAL, dates the installments and writes them all or none.
 * Money is added up in cents, so the total must have at most two decimals.
 */
export const MAX_PURCHASE_INSTALLMENTS = 120;
export const createInstallmentPurchaseSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use the personal household if not provided
  accountId: z.string().uuid(),
  categoryName: categoryNameSchema,
  amount: z.coerce.number().positive('Total amount must be positive').refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Total amount has at most two decimals'),
  installments: z.number().int().min(2).max(MAX_PURCHASE_INSTALLMENTS),
  date: localDateSchema, // purchase day: the first installment is dated on it
  description: z.string().max(255).optional(),
  notes: z.string().max(1000).optional(),
  paid: z.boolean().optional(), // Ignored on a credit card (always paid: it takes the limit); default false elsewhere
});

export type CreateInstallmentPurchaseInput = z.infer<typeof createInstallmentPurchaseSchema>;

/**
 * PUT /transactions/:transactionId/installment-plan (P48 04, 05 and 06): the new number of installments of a card purchase
 * (1 = in cash).
 * `preview: true` answers the plan and writes nothing. `.strict()`: a field of a later ticket is refused, not ignored.
 */
export const installmentPlanSchema = z
  .object({
    // P48 05: 1 = back to "in cash" (a purchase already in installments)
    installments: z.number().int().min(1).max(MAX_PURCHASE_INSTALLMENTS),
    preview: z.boolean().optional().default(false),
    // P48 06: the user saw the paid invoices that change and confirmed; without it they are refused (409 with the list)
    acknowledgePaidInvoices: z.boolean().optional(),
    // P50 14: the amount of each installment as the bank charges it (cents); the total becomes N x installment
    installmentAmountCents: z.number().int().min(1).optional(),
    // P50 14: the user saw a change of the total over the limit (5 cents per installment) and confirmed
    acknowledgeTotalChange: z.boolean().optional(),
  })
  .strict();

export type InstallmentPlanInput = z.infer<typeof installmentPlanSchema>;

/**
 * Delete a series of installments: all of them, or from installment number N on
 */
/**
 * DELETE /transactions/:transactionId?refunds=delete|keep (P48 02): what to do with the refunds linked to a purchase.
 * `delete` deletes them too; `keep` leaves them as loose refunds. Without it, a purchase with linked refunds is refused.
 */
export const deleteTransactionQuerySchema = z.object({ refunds: z.enum(['delete', 'keep']).optional() });

export const installmentSeriesParamSchema = z.object({ installmentId: z.string().min(1).max(100) });
export const deleteInstallmentSeriesQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - the personal household when not provided
  fromNumber: z.coerce.number().int().min(1).optional(),
  // P48 03: what to do with the refunds linked to the installments that go (without it, refused when there are any)
  refunds: z.enum(['delete', 'keep']).optional(),
});

/**
 * Batch delete transactions
 */
export const batchDeleteTransactionsSchema = z.object({
  householdId: z.string().uuid(),
  transactionIds: z.array(z.string().uuid()).min(1).max(100),
});

export type BatchDeleteTransactionsInput = z.infer<typeof batchDeleteTransactionsSchema>;

/**
 * Pay credit card invoice request
 */
export const payInvoiceSchema = z.object({
  accountId: z.string().uuid().optional(), // Credit card account ID (from params)
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  sourceAccountId: z.string().uuid(), // Conta bancária que vai pagar
  amount: z.coerce.number().positive().optional(), // Valor a pagar (opcional, se não fornecido usa o total da fatura)
  month: z.string().regex(COMPETENCE_MONTH_RE, 'Month must be in format YYYY-MM'), // "YYYY-MM"
  description: z.string().max(255).optional(),
  paymentDate: localDateSchema.optional(), // Data do lançamento de pagamento (default: hoje). Usado por importações de meses fechados.
});

export type PayInvoiceInput = z.infer<typeof payInvoiceSchema>;

/**
 * Credit card account ID and month params
 */
export const creditCardInvoiceParamsSchema = z.object({
  accountId: z.string().uuid(),
  month: z.string().regex(COMPETENCE_MONTH_RE, 'Month must be in format YYYY-MM'),
});

export type CreditCardInvoiceParams = z.infer<typeof creditCardInvoiceParamsSchema>;

/**
 * Undo payment params
 */
export const undoPaymentParamsSchema = z.object({
  accountId: z.string().uuid(),
  transactionId: z.string().uuid(),
});

export type UndoPaymentParams = z.infer<typeof undoPaymentParamsSchema>;

/**
 * Create transfer request
 */
export const createTransferSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
  amount: z.coerce.number().positive('Amount must be positive'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  // Optional: TRANSFER when left out. An aporte (into an investment account) counts in the budget of this category (P24)
  categoryName: categoryNameSchema.optional(),
});

export type CreateTransferInput = z.infer<typeof createTransferSchema>;

/**
 * Monthly recap query
 */
export const monthlyRecapQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in format YYYY-MM').optional(), // Optional, defaults to current month
});

export type MonthlyRecapQuery = z.infer<typeof monthlyRecapQuerySchema>;

/**
 * Heatmap query - get daily spending for a month
 */
export const heatmapQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in format YYYY-MM').optional(), // Optional, defaults to current month
});

export type HeatmapQuery = z.infer<typeof heatmapQuerySchema>;




/** `PUT /transactions/:id/payer` (P44 L2): who paid an expense that already exists. `null` = "I paid", with the account. */
export const convertPayerSchema = z.object({
  paidByPersonId: z.string().uuid().nullable(),
  accountId: z.string().uuid().optional(),
  dryRun: z.boolean().optional(),
});

/**
 * `POST /transactions/:id/settle-payer` (P44 L4): the baixa of a pending expense that has a payer (the occurrence of a
 * recurrence with a payer). `person`: the person paid, `amount` is the user's part. `me`: the user paid the WHOLE bill
 * (`amount`) from `accountId` and the person owes `theyOweMePercent` of it (default 50).
 */
export const settlePayerSchema = z
  .object({
    payer: z.enum(['person', 'me']),
    amount: z.coerce.number().positive().max(1_000_000_000),
    accountId: z.string().uuid().optional(),
    theyOweMePercent: z.coerce.number().gt(0).lte(100).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.payer === 'me' && !input.accountId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accountId'], message: 'Say which account paid: accountId is required when you paid' });
    if (input.payer === 'person' && input.accountId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['accountId'], message: 'An expense paid by another person leaves no account: do not send an account' });
    if (input.payer === 'person' && input.theyOweMePercent !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['theyOweMePercent'], message: 'theyOweMePercent only applies when you paid' });
  });

export type SettlePayerInput = z.infer<typeof settlePayerSchema>;
