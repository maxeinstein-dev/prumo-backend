import { shareEntrySchema } from '../people/people.schema.js';
import { MAX_SPLIT_ENTRIES } from '../people/split-strategies.js';
import { z } from 'zod';
import { localDateSchema } from '../../shared/utils/dateSchema.js';
import { categoryNameSchema } from '../categories/categories.schema.js';
import { competenceMonthSchema } from '../transactions/transactions.schema.js';
import { COMPETENCE_MONTH_RE } from '../../shared/utils/competence.js';
import { money as investmentMoney, pastOrToday as investmentDay, quantity as investmentQuantity } from '../investments/investments.schema.js';

export const MAX_CAPTURE_ITEMS = 50;

// Postgres text cannot store U+0000; a body can carry it as the JSON escape \u0000, so it is refused here with a 400
// instead of surfacing as a 500 from the insert.
const noNul = (value: string) => !value.includes('\u0000');
const NUL_MESSAGE = 'Must not contain NUL characters';

export const captureItemSchema = z.object({
  package: z.string().min(1, 'package is required').max(150).refine(noNul, NUL_MESSAGE),
  title: z.string().max(300).refine(noNul, NUL_MESSAGE).nullish(),
  text: z.string().min(1, 'text is required').max(2000).refine(noNul, NUL_MESSAGE),
  // ISO 8601 with a zone ("2026-11-09T14:03:21.000Z" or "...-03:00"): a local time without zone is ambiguous.
  postedAt: z.string().datetime({ offset: true }),
  // P46: where the phone was when the notice arrived. Optional (an older app, no permission, no fix in time), and a broken
  // one is dropped instead of refused: a 400 would refuse the whole batch and the phone would end up marking the notice as
  // rejected, losing it. Only the point is required; the phone may not know the accuracy or the time of the reading.
  location: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracyMeters: z.number().min(0).max(1_000_000).optional(),
      locatedAt: z.string().datetime({ offset: true }).optional(),
      // P46 #02: street and neighborhood resolved on the phone; a bad one is dropped alone, the point stays
      address: z.string().trim().min(1).max(120).optional().catch(undefined),
    })
    .nullish()
    .catch(null),
});

export const createCapturesSchema = z.object({
  items: z.array(captureItemSchema).min(1, 'At least one item').max(MAX_CAPTURE_ITEMS, `At most ${MAX_CAPTURE_ITEMS} items`),
});

/**
 * P27 L3: the buttons of the phone notice name the capture by its dedup key (sha1 hex, the only id the phone has) and
 * nothing else. Strict: any other field (an amount, an account, a category) is a 400, so a device can never choose them.
 */
export const deviceCaptureActionSchema = z.object({ dedupKey: z.string().regex(/^[0-9a-f]{40}$/, 'dedupKey must be 40 hex characters') }).strict();

export type CaptureItemInput = z.infer<typeof captureItemSchema>;
export type CreateCapturesInput = z.infer<typeof createCapturesSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Drafts: the web app lists captures, confirms them as transactions, dismisses them and maps apps to accounts.
// ---------------------------------------------------------------------------------------------------------------

export const CAPTURE_STATUSES = ['PENDING', 'CONFIRMED', 'DISMISSED', 'IGNORED'] as const;
export const CAPTURE_KINDS = ['CARD_PURCHASE', 'PIX_OUT', 'PIX_IN', 'REFUND', 'SAVINGS_MOVE', 'WALLET_PIX_OUT'] as const;
export const MAX_ACCOUNT_RULES = 100;

export type CaptureStatusValue = (typeof CAPTURE_STATUSES)[number];

export type CaptureKind = (typeof CAPTURE_KINDS)[number];

const householdQuery = { householdId: z.string().uuid().optional() }; // omitted: the personal household

export const captureIdParamSchema = z.object({ id: z.string().uuid() });

export const listCapturesQuerySchema = z.object({
  ...householdQuery,
  status: z.enum(CAPTURE_STATUSES).default('PENDING'),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const countCapturesQuerySchema = z.object({
  ...householdQuery,
  status: z.enum(CAPTURE_STATUSES).default('PENDING'),
});

export const captureActionQuerySchema = z.object(householdQuery);

/** POST /captures/:id/dismiss: `balanceSettled` is only for money moved to or from a savings of a goal. */
export const dismissCaptureSchema = z.object({ balanceSettled: z.boolean().optional() });

/** GET /captures/study: the XP notifications no reader understands (P21 L6), outside the box of captures. */
export const listStudyQuerySchema = z.object({
  ...householdQuery,
  package: z.string().min(1).max(150).optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * POST /captures/:id/confirm-investment: what the screen sends to turn an XP draft into an investment movement (never a
 * transaction). The movement type and the ticker come from the capture. `quantity` is required for a purchase and
 * refused for an income (checked against the capture, in the service). Exactly one of `positionId` (an open position of
 * that ticker) and `newPosition` (the ticker has none: it is created in the same database transaction).
 */
export const confirmInvestmentCaptureSchema = z.object({
  positionId: z.string().uuid().optional(),
  newPosition: z.object({
    accountId: z.string().uuid(),
    name: z.string().trim().min(1).max(120).optional(),
    savingsGoalId: z.string().uuid().nullable().optional(),
  }).strict().optional(),
  date: investmentDay,
  amount: investmentMoney,
  quantity: investmentQuantity.optional(),
  notes: z.string().trim().max(255).optional(),
}).strict().refine((body) => (body.positionId === undefined) !== (body.newPosition === undefined), {
  message: 'Inform exactly one of positionId and newPosition',
  path: ['positionId'],
});
export type ConfirmInvestmentCaptureInput = z.infer<typeof confirmInvestmentCaptureSchema>;

/**
 * What the client may correct when it confirms a capture. A subset of createTransactionSchema on purpose: only plain
 * INCOME/EXPENSE rows (no transfers, allocations, splits, recurrences) and no sourceRef, which the server sets from the
 * capture. Unknown keys are a 400 instead of being dropped, so nothing the user typed is lost.
 *
 * P22: `installments` (2..24) turns the confirmation into a purchase in installments on a credit card; `amount` is then
 * the TOTAL of the purchase and `installmentAmount`, when the user corrected it, the value of each installment.
 */
export const MIN_CAPTURE_INSTALLMENTS = 2;
export const MAX_CAPTURE_INSTALLMENTS = 24;

export const confirmCaptureSchema = z.object({
  type: z.enum(['INCOME', 'EXPENSE']).optional(),
  accountId: z.string().uuid(),
  categoryName: categoryNameSchema,
  amount: z.coerce.number().positive('Amount must be positive'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  paid: z.boolean().default(true),
  competenceMonth: competenceMonthSchema.nullish(),
  // P19: "Metade com" / "É de": the split of the expense, written in the same database transaction
  shares: z.object({
    strategy: z.enum(['percent', 'exact', 'equal']),
    entries: z.array(shareEntrySchema).min(1).max(MAX_SPLIT_ENTRIES),
  }).strict().optional(),
  installments: z.coerce.number().int().min(MIN_CAPTURE_INSTALLMENTS).max(MAX_CAPTURE_INSTALLMENTS).optional(),
  installmentAmount: z.coerce.number().positive('installmentAmount must be positive').optional(),
  // "É um acerto com": the money changed hands with this person (an expense: I paid them; an income: they paid me)
  settlement: z.object({ personId: z.string().uuid() }).strict().optional(),
  // P50 07: the purchase a refund capture gives back. createTransaction applies the rules of P48 01 (only a refund carries
  // it, a plain purchase of the household, the ceiling); absent = a refund without origin.
  refundOfTransactionId: z.string().uuid().optional(),
}).strict().superRefine((body, ctx) => {
  if (body.installmentAmount !== undefined && body.installments === undefined) {
    ctx.addIssue({ code: 'custom', path: ['installmentAmount'], message: 'installmentAmount needs installments' });
  }
  if (body.settlement && (body.shares || body.installments !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['settlement'], message: 'A settlement is not split nor paid in installments' });
  }
});

/** POST /captures/transfer: an outflow and an own income of the same Pix, confirmed as one transfer. */
export const confirmTransferSchema = z.object({
  outCaptureId: z.string().uuid(),
  inCaptureId: z.string().uuid(),
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
  amount: z.coerce.number().positive('Amount must be positive'),
  date: localDateSchema,
  description: z.string().max(255).optional(),
}).strict();
export type ConfirmTransferInput = z.infer<typeof confirmTransferSchema>;

/**
 * POST /captures/:id/confirm-payment: the capture is the debit that paid bills. Each item is one bill: `invoice` pays the
 * invoice of a card (as "Pagar fatura"); `occurrence` marks a generated, pending occurrence of a recurrence as paid;
 * `recurrence` pays now the next occurrence of a recurrence not generated yet; `existing` links a row already paid in
 * the app. The items must add up to the captured value. `sourceAccountId` is the account the money left (needed when an
 * item writes something).
 */
const paymentMoney = z.coerce.number().positive('Amount must be positive');
export const capturePaymentItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('invoice'), cardAccountId: z.string().uuid(), month: z.string().regex(COMPETENCE_MONTH_RE, 'Month must be in format YYYY-MM'), amount: paymentMoney }).strict(),
  z.object({ kind: z.literal('occurrence'), transactionId: z.string().uuid(), amount: paymentMoney }).strict(),
  z.object({ kind: z.literal('recurrence'), recurringId: z.string().uuid(), amount: paymentMoney }).strict(),
  z.object({ kind: z.literal('existing'), transactionId: z.string().uuid() }).strict(),
]);
export type CapturePaymentItem = z.infer<typeof capturePaymentItemSchema>;
export const MAX_CAPTURE_PAYMENT_ITEMS = 10;

const paymentItemKey = (item: CapturePaymentItem): string =>
  item.kind === 'invoice' ? `invoice:${item.cardAccountId}:${item.month}` : item.kind === 'recurrence' ? `recurrence:${item.recurringId}` : `tx:${item.transactionId}`;

export const confirmCapturePaymentSchema = z.object({
  sourceAccountId: z.string().uuid().optional(),
  date: localDateSchema,
  items: z.array(capturePaymentItemSchema).min(1).max(MAX_CAPTURE_PAYMENT_ITEMS),
}).strict().superRefine((body, ctx) => {
  const seen = new Set<string>();
  body.items.forEach((item, index) => {
    const key = paymentItemKey(item);
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['items', index], message: 'The same bill appears twice' });
    seen.add(key);
  });
});
export type ConfirmCapturePaymentInput = z.infer<typeof confirmCapturePaymentSchema>;

export const accountRuleSchema = z.object({
  package: z.string().min(1, 'package is required').max(150).refine(noNul, NUL_MESSAGE),
  kind: z.enum(CAPTURE_KINDS),
  accountId: z.string().uuid(),
}).strict();

export const replaceAccountRulesSchema = z.object({
  rules: z.array(accountRuleSchema).max(MAX_ACCOUNT_RULES, `At most ${MAX_ACCOUNT_RULES} rules`),
}).strict().superRefine((body, ctx) => {
  const seen = new Set<string>();
  body.rules.forEach((rule, index) => {
    const key = JSON.stringify([rule.package, rule.kind]);
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['rules', index], message: `Duplicate rule for package "${rule.package}" and kind ${rule.kind}` });
    }
    seen.add(key);
  });
});

export type ConfirmCaptureInput = z.infer<typeof confirmCaptureSchema>;
export type AccountRuleInput = z.infer<typeof accountRuleSchema>;

// Card-ending rules: the account of the purchases of one card (the four digits the notification carries).
export const CARD_LAST4_PATTERN = /^\d{4}$/;

export const cardRuleSchema = z.object({
  package: z.string().min(1, 'package is required').max(150).refine(noNul, NUL_MESSAGE),
  cardLast4: z.string().regex(CARD_LAST4_PATTERN, 'cardLast4 must be the last four digits of the card'),
  accountId: z.string().uuid(),
}).strict();

export const replaceCardRulesSchema = z.object({
  rules: z.array(cardRuleSchema).max(MAX_ACCOUNT_RULES, `At most ${MAX_ACCOUNT_RULES} rules`),
}).strict().superRefine((body, ctx) => {
  const seen = new Set<string>();
  body.rules.forEach((rule, index) => {
    const key = JSON.stringify([rule.package, rule.cardLast4]);
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['rules', index], message: `Duplicate rule for package "${rule.package}" and card ending ${rule.cardLast4}` });
    }
    seen.add(key);
  });
});

export type CardRuleInput = z.infer<typeof cardRuleSchema>;

/**
 * GET /captures/possible-matches (P38 L1): the transactions a capture may repeat, searched by what the screen is about to
 * write (the account and the day the user chose, the amount, the type). `date` stays a 'YYYY-MM-DD' string: the search is
 * calendar arithmetic, with no time zone in it.
 */
export const possibleMatchesQuerySchema = z.object({
  ...householdQuery,
  accountId: z.string().uuid(),
  amount: z.coerce.number().positive('Amount must be positive').max(999999999999),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in format YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Invalid date'),
  type: z.enum(['INCOME', 'EXPENSE']).default('EXPENSE'),
});

/** POST /captures/:id/link: "É o mesmo": the capture becomes (is linked to) a transaction that already exists. */
export const linkCaptureSchema = z.object({ transactionId: z.string().uuid() }).strict();

/** P50 06: the item "O banco mostra diferente" is applied (the fix it offers) or kept as it is. */
export const applyAdjustSchema = z
  .object({
    action: z.enum(['apply', 'keep']),
    /** P48 06: the user saw the paid invoices that change (only for a purchase that becomes installments). */
    acknowledgePaidInvoices: z.boolean().optional(),
  })
  .strict();
export type ApplyAdjustInput = z.infer<typeof applyAdjustSchema>;
export type LinkCaptureInput = z.infer<typeof linkCaptureSchema>;
