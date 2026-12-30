import { z } from 'zod';

import { ANALYSIS_TYPES } from './analysis.js';
import { MAX_POSITION_QUANTITY } from './investments.calc.js';
import { ASSET_CLASSES } from './investments.asset-class.js';
import { EVOLUTION_PERIODS } from './portfolio-evolution.js';
import { INCOME_PERIODS } from './portfolio-income.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

const todayUtcDay = (): string => saoPauloToday();

const isRealDay = (value: string): boolean => {
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
};

/** 'YYYY-MM-DD', a real calendar day. */
export const dayString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
  .refine(isRealDay, 'Not a valid calendar day');

export const pastOrToday = dayString.refine((v) => v <= todayUtcDay(), 'The date cannot be in the future');

/** No coercion of null/false to 0: only a number or a plain numeric string. */
const numeric = (message: string) =>
  z.preprocess((v) => (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : v), z.number({ invalid_type_error: message }).finite());

const decimalPlaces = (n: number, places: number): boolean => Math.abs(Math.round(n * 10 ** places) - n * 10 ** places) < 1e-6;

/** Money in reais with at most two decimals; it becomes integer cents before any arithmetic. */
export const money = numeric('Expected a number')
  .refine((n) => n > 0, 'Must be greater than zero')
  .refine((n) => n < 1e11, 'Out of range')
  .refine((n) => decimalPlaces(n, 2), 'At most two decimal places');

export const quantity = numeric('Expected a number')
  .refine((n) => n > 0, 'Must be greater than zero')
  .refine((n) => n < MAX_POSITION_QUANTITY, 'Out of range') // x 1e8 units stays an exact integer
  .refine((n) => decimalPlaces(n, 8), 'At most eight decimal places');

const unitPrice = numeric('Expected a number')
  .refine((n) => n > 0, 'Must be greater than zero')
  .refine((n) => n < 1e8, 'Out of range')
  .refine((n) => decimalPlaces(n, 6), 'At most six decimal places');

const rate = numeric('Expected a number')
  .refine((n) => n > 0, 'Must be greater than zero')
  .refine((n) => n < 100000, 'Out of range')
  .refine((n) => decimalPlaces(n, 4), 'At most four decimal places');

export const investmentKindSchema = z.enum(['STOCK_EXCHANGE', 'FIXED_INCOME', 'CRYPTO']);
export const assetClassSchema = z.enum(ASSET_CLASSES);
export const indexerSchema = z.enum(['CDI', 'IPCA', 'SELIC', 'PREFIXED']);
export const movementTypeSchema = z.enum(['OPENING', 'BUY', 'SELL', 'INCOME']);

const ticker = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9.\-]{0,19}$/, 'Invalid ticker');
const name = z.string().trim().min(1).max(120);

/** Fields of a movement as the client sends them. Which ones are needed depends on the position kind (service). */
const movementFields = {
  type: movementTypeSchema,
  date: pastOrToday,
  quantity: quantity.optional(),
  unitPrice: unitPrice.optional(),
  amount: money.optional(),
  notes: z.string().trim().max(255).optional(),
  sourceRef: z.string().trim().min(1).max(120).optional(),
  /** History settled outside the cash at the broker (carteira L10): counts in the figures, never in the cash. */
  outsideCash: z.boolean().optional(),
};

export const createMovementSchema = z.object(movementFields).strict();
export type CreateMovementInput = z.infer<typeof createMovementSchema>;

/** The initial load of a new position: an OPENING movement. */
const openingSchema = z
  .object({
    date: pastOrToday,
    quantity: movementFields.quantity,
    unitPrice: movementFields.unitPrice,
    amount: movementFields.amount,
    notes: movementFields.notes,
  })
  .strict();

const anchorSchema = z.object({ amount: z.preprocess((v) => (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : v), z.number().finite().min(0).lt(1e11).refine((n) => decimalPlaces(n, 2), 'At most two decimal places')), date: pastOrToday }).strict();

export const createPositionSchema = z
  .object({
    kind: investmentKindSchema,
    /** What the portfolio groups by; must fit the kind (investments.asset-class.ts). */
    assetClass: assetClassSchema.optional(),
    ticker: ticker.optional(),
    name,
    savingsGoalId: z.string().uuid().nullable().optional(),
    indexer: indexerSchema.optional(),
    rate: rate.optional(),
    maturityDate: dayString.nullable().optional(),
    anchor: anchorSchema.nullable().optional(),
    opening: openingSchema.optional(),
  })
  .strict();
export type CreatePositionInput = z.infer<typeof createPositionSchema>;

export const updatePositionSchema = z
  .object({
    name: name.optional(),
    /** null clears the class. */
    assetClass: assetClassSchema.nullable().optional(),
    savingsGoalId: z.string().uuid().nullable().optional(),
    indexer: indexerSchema.optional(),
    rate: rate.optional(),
    maturityDate: dayString.nullable().optional(),
    anchor: anchorSchema.nullable().optional(),
    /** Carteira L17: the sector of the asset; null clears it. */
    sector: z.string().trim().min(1).max(40).nullable().optional(),
    /** Graham e Gordon 02: the analysis type of the asset; null goes back to the suggested one. */
    analysisType: z.enum(ANALYSIS_TYPES).nullable().optional(),
    /** true ends the position (closedAt = today); false reopens it. */
    closed: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdatePositionInput = z.infer<typeof updatePositionSchema>;

/** POST /investments/positions/:positionId/quote (carteira L8): the close the user typed for a day. */
export const manualQuoteSchema = z.object({ date: pastOrToday, close: unitPrice }).strict();
export type ManualQuoteInput = z.infer<typeof manualQuoteSchema>;

export const accountParamsSchema = z.object({ accountId: z.string().uuid() });
export const positionParamsSchema = z.object({ positionId: z.string().uuid() });
export const movementParamsSchema = z.object({ positionId: z.string().uuid(), movementId: z.string().uuid() });
/** The day of the figures is the server's: no date comes from outside. */
export const portfolioQuerySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional(),
    /** A member's user id, or 'all' for every account of the household. Left out: who is asking. */
    owner: z.union([z.string().uuid(), z.literal('all')]).optional(),
  })
  .strict();
/** GET /investments/portfolio/evolution: the scope of the portfolio, plus the class shown and the period of the bars. */
export const portfolioEvolutionQuerySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional(),
    owner: z.union([z.string().uuid(), z.literal('all')]).optional(),
    class: assetClassSchema.optional(),
    period: z.enum(EVOLUTION_PERIODS).default('12m'),
  })
  .strict();
/** GET /investments/income (14/12/2026): income by month and by asset, `months` months from `from` (default: ending now). */
export const incomeSummaryQuerySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    from: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'from must be YYYY-MM').optional(),
    months: z.coerce.number().int().min(1).max(36).default(12),
  })
  .strict();
/** GET /investments/portfolio/income (carteira L13): the periods of the Evolution that have months. */
export const portfolioIncomeQuerySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional(),
    owner: z.union([z.string().uuid(), z.literal('all')]).optional(),
    class: assetClassSchema.optional(),
    period: z.enum(INCOME_PERIODS).default('12m'),
  })
  .strict();
/** GET /investments/portfolio/benchmarks (carteira L14): the same scope as /portfolio. */
export const portfolioBenchmarksQuerySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    accountId: z.string().uuid().optional(),
    owner: z.union([z.string().uuid(), z.literal('all')]).optional(),
  })
  .strict();
/** GET and PUT /investments/allocation: whose plan (left out, who asks). */
export const allocationQuerySchema = z
  .object({ householdId: z.string().uuid().optional(), owner: z.string().uuid().optional() })
  .strict();
/** GET /investments/allocation/contribution (carteira L16): whose plan and the contribution in cents (left out, the budget). */
export const contributionQuerySchema = z
  .object({
    householdId: z.string().uuid().optional(),
    owner: z.string().uuid().optional(),
    amountCents: z
      .string()
      .regex(/^\d{1,11}$/, 'Whole cents from zero up')
      .transform(Number)
      .optional(),
  })
  .strict();
const plannableClass = z.enum(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
const cents = z.number().int().positive().lt(1e11);

/** PUT /investments/rating-questions (carteira L16b): the questions of one type, as the user wrote them (checked in ratings.ts). */
/** PUT /investments/gordon-premises (Graham e Gordon 06): the limits are checked in gordon.ts. */
export const gordonPremisesBodySchema = z.object({ riskPoints: z.number(), growthPct: z.number() }).strict();
export const ratingQuestionsBodySchema = z
  .object({
    assetClass: plannableClass,
    questions: z
      .array(
        z
          .object({
            id: z.string().uuid().optional(),
            text: z.string().max(400),
            // Carteira L19: indicator, comparison and limit (checked in fii-data.ts); null = manual.
            rule: z.object({ indicator: z.string().max(40), op: z.string().max(2), limit: z.number() }).strict().nullable().optional(),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();

/** POST /investments/study (carteira L20): a ticker the user typed to study (its shape checked in study.ts). */
export const studyAssetBodySchema = z
  .object({
    ticker: z.string().max(20),
    assetClass: z.enum(['REAL_ESTATE_FUND', 'STOCK']),
    name: z.string().max(200).nullable().optional(),
    accountId: z.string().uuid().optional(),
  })
  .strict();

/** PUT /investments/positions/:positionId/rating: the typed rating (0 to 10, null clears) and/or answers (null removes). */
export const positionRatingBodySchema = z
  .object({
    rating: z.number().int().min(0).max(10).nullable().optional(),
    answers: z.array(z.object({ questionId: z.string().uuid(), yes: z.boolean().nullable() }).strict()).max(20).optional(),
  })
  .strict()
  .refine((v) => v.rating !== undefined || v.answers !== undefined, 'Nothing to update');

/** GET and PUT /investments/positions/:positionId/rating: whose questions (left out, who asks). */
export const positionRatingQuerySchema = z.object({ owner: z.string().uuid().optional() }).strict();

/** POST /investments/allocation/contributions: "Registrar compras" (purchases checked in ratings.ts). */
export const registerContributionSchema = z
  .object({
    date: pastOrToday,
    amountCents: cents,
    split: z.array(z.object({ assetClass: plannableClass, amountCents: z.number().int().min(0).lt(1e11) }).strict()).max(4),
    purchases: z
      .array(z.object({ positionId: z.string().uuid(), quantity: z.number().int().positive().lt(MAX_POSITION_QUANTITY).nullable(), amountCents: cents }).strict())
      .max(100),
  })
  .strict();

/** The whole plan; an empty list clears it. The sum and the classes are checked by the service (allocation.ts). */
export const allocationBodySchema = z
  .object({
    targets: z
      .array(z.object({ assetClass: z.enum(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK', 'ETF', 'BDR', 'CRYPTO']), percent: z.number().finite() }).strict())
      .max(7), // PLAN_CLASSES (allocation.ts): the four of before and ETF, BDR and crypto (P43 L1)
  })
  .strict();
export const listPositionsQuerySchema = z.object({
  includeClosed: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});

/** POST /investments/fixed-income/compare (carteira L18): two or three offers, the amount in reais. */
const offerSchema = z
  .object({
    product: z.enum(['CDB', 'LCA', 'LCI']),
    indexer: indexerSchema,
    rate: numeric('Expected a number').refine((n) => n > 0 && n < 1000, 'Out of range'),
    days: z.number().int().min(1).max(36_500),
    amount: money,
  })
  .strict();
export const compareOffersBodySchema = z
  .object({ offers: z.array(offerSchema).min(2).max(3) })
  .strict()
  .transform((b) => b.offers.map(({ amount, ...o }) => ({ ...o, amountCents: Math.round(amount * 100) })));
