/**
 * Spending review (P26): reads the household and hands it to the pure rules (review.rules.ts and review.savings.ts).
 * L1: the suggestions of a month (read only). L2: dismissals and "Cancelei" decisions, and the check of each decision.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { pickEffectiveBudgets } from '../budgets/budget-effective.js';
import { loadTheirShares } from '../people/own-share.js';
import { isInstallment } from '../recurring-transactions/detect.js';
import { runDetection } from '../recurring-transactions/recurring-detect.service.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { isIncomeCategory } from '../recurring-transactions/recurring-forecast.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { BadRequestError, NotFoundError } from '../../shared/errors/app-error.js';
import { addMonths, effectiveMonthRangeWhere } from '../../shared/utils/competence.js';
import {
  buildReview,
  hiddenId,
  type Frequency,
  type ReviewCandidate,
  type ReviewInput,
  type ReviewRecurrence,
  type ReviewResult,
  type ReviewRow,
  type Suggestion,
} from './review.rules.js';
import { checkDecisions, type DecisionCheck, type SavingsDecision } from './review.savings.js';

/** Months of history before the reviewed one (the averages use 3; "new place" looks at all of them, so a place last seen
 * longer ago than this counts as new again). */
export const HISTORY_MONTHS = 12;

/** Kinds that take a "Cancelei": the recurring ones a person can stop. */
export const DECIDABLE_KINDS: readonly string[] = ['FIXED', 'ANT'];

export type ReviewDb = Pick<
  Prisma.TransactionClient,
  'account' | 'transaction' | 'transactionShare' | 'recurringTransaction' | 'budget' | 'category' | 'reviewDismissal' | 'reviewDecision'
> & { $transaction: PrismaClient['$transaction'] };

export interface FullReview extends Omit<ReviewResult, 'totals'> {
  decisions: DecisionCheck[];
  totals: ReviewResult['totals'] & { realizedCents: number };
}

function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const toCents = (n: { toNumber(): number } | number): number => Math.round(Math.abs(typeof n === 'number' ? n : n.toNumber()) * 100);

type StoredDecision = SavingsDecision;

interface Collected {
  input: ReviewInput;
  /** Every row read, including the months before the window that the decisions need. */
  allRows: Array<ReviewRow & { recurringTransactionId: string | null }>;
  decisions: StoredDecision[];
  today: string;
}

/** Everything the rules need for `month`, read from the household. `hidden` is empty when `withHidden` is false. */
async function collect(db: ReviewDb, householdId: string, month: string, now: Date, withHidden: boolean): Promise<Collected> {
  const today = localDay(now);
  const from = addMonths(month, -HISTORY_MONTHS);

  const decisionRows = await db.reviewDecision.findMany({
    where: { householdId },
    select: { kind: true, key: true, label: true, categoryName: true, decidedMonth: true, monthlyCents: true, recurrenceId: true },
  });
  const decisions: StoredDecision[] = decisionRows.map((d) => ({ ...d, categoryName: d.categoryName ?? null, recurrenceId: d.recurrenceId ?? null }));
  // A decision older than the window still needs its months
  const readFrom = decisions.reduce((min, d) => (d.decidedMonth < min ? d.decidedMonth : min), from);
  const periodWhere = effectiveMonthRangeWhere(readFrom, month < today.slice(0, 7) ? today.slice(0, 7) : month);

  const txRows = await db.transaction.findMany({
    where: {
      householdId,
      AND: [periodWhere, { OR: [{ type: 'EXPENSE' }, { type: 'INCOME', isRefund: true }] }],
    },
    select: {
      id: true,
      type: true,
      isRefund: true,
      accountId: true,
      description: true,
      categoryName: true,
      amount: true,
      date: true,
      competenceMonth: true,
      paid: true,
      installmentId: true,
      installmentNumber: true,
      totalInstallments: true,
      attachmentUrl: true,
      invoicePaymentAccountId: true,
      recurringTransactionId: true,
      _count: { select: { shares: true } },
    },
  });
  const theirShares = await loadTheirShares(db, householdId, periodWhere as Prisma.TransactionWhereInput);

  const allRows = txRows.map((r) => {
    const date = dayString(r.date);
    const share = theirShares.get(r.id);
    return {
      id: r.id,
      type: String(r.type),
      isRefund: r.isRefund === true,
      accountId: r.accountId,
      description: r.description,
      categoryName: r.categoryName,
      amountCents: toCents(r.amount),
      date,
      month: r.competenceMonth ?? date.slice(0, 7),
      paid: r.paid,
      installment: isInstallment(r),
      invoicePayment: isInvoicePayment(r),
      hasPeople: (r._count?.shares ?? 0) > 0,
      theirShare: share ? { theirCents: share.theirCents, amountCents: share.amountCents } : null,
      recurringTransactionId: r.recurringTransactionId ?? null,
    };
  });
  const rows: ReviewRow[] = allRows.filter((r) => r.month >= from && r.month <= month);

  // Active recurrences that have not ended, expenses only (the type comes from the category)
  const recurrenceRows = await db.recurringTransaction.findMany({
    where: { householdId, isActive: true },
    select: { id: true, description: true, categoryName: true, amount: true, frequency: true, endDate: true, account: { select: { name: true } } },
  });
  const incomeByCategory = new Map<string, boolean>();
  const recurrences: ReviewRecurrence[] = [];
  for (const r of recurrenceRows) {
    if (r.endDate && dayString(r.endDate) < today) continue;
    if (!incomeByCategory.has(r.categoryName)) incomeByCategory.set(r.categoryName, await isIncomeCategory(db, householdId, r.categoryName));
    if (incomeByCategory.get(r.categoryName)) continue;
    recurrences.push({
      id: r.id,
      description: r.description,
      categoryName: r.categoryName,
      amountCents: toCents(r.amount),
      frequency: String(r.frequency) as Frequency,
      accountName: r.account?.name ?? '',
    });
  }

  const detected = await runDetection(db, householdId, 3, HISTORY_MONTHS, now);
  const candidates: ReviewCandidate[] = detected.candidates.map((c) => ({
    key: c.key,
    description: c.description,
    categoryName: c.categoryName,
    medianCents: Math.round(c.medianAmount * 100),
    accountName: c.accountName,
    monthsSeen: c.monthsSeen,
    transactionIds: c.transactionIds,
  }));

  const budgets = await db.budget.findMany({ where: { householdId } });
  const ownShareCategories = new Set(
    pickEffectiveBudgets(budgets, month)
      .filter((b) => b.type === 'EXPENSE' && b.measure === 'OWN_SHARE')
      .map((b) => b.categoryName),
  );

  const hidden = new Set<string>();
  if (withHidden) {
    const dismissals = await db.reviewDismissal.findMany({ where: { householdId }, select: { kind: true, key: true } });
    for (const d of dismissals) hidden.add(hiddenId(d.kind, d.key));
    for (const d of decisions) hidden.add(hiddenId(d.kind, d.key));
  }

  return { input: { month, today, rows, recurrences, candidates, ownShareCategories, hidden }, allRows, decisions, today };
}

export async function getReview(
  db: ReviewDb,
  input: { householdId: string; month?: string },
  now: Date = new Date(),
): Promise<FullReview> {
  const month = input.month ?? localDay(now).slice(0, 7);
  const c = await collect(db, input.householdId, month, now, true);
  const review = buildReview(c.input);
  const decisions = checkDecisions(c.decisions, c.allRows, c.today);
  return {
    ...review,
    decisions,
    totals: { ...review.totals, realizedCents: decisions.reduce((sum, d) => sum + d.realizedCents, 0) },
  };
}

export interface KindKey {
  householdId: string;
  kind: string;
  key: string;
}

export async function dismiss(db: ReviewDb, { householdId, kind, key }: KindKey): Promise<void> {
  await db.reviewDismissal.upsert({
    where: { householdId_kind_key: { householdId, kind, key } },
    create: { householdId, kind, key },
    update: {},
  });
}

export async function undismiss(db: ReviewDb, { householdId, kind, key }: KindKey): Promise<void> {
  await db.reviewDismissal.deleteMany({ where: { householdId, kind, key } });
}

/** How far back the reviewed month of a "Cancelei" may be. */
export const DECIDE_MAX_MONTHS_BACK = 12;

/**
 * "Cancelei" on a FIXED or ANT suggestion of `month` (the reviewed month: up to 12 months back, never in the future).
 * The numbers come from the suggestion the server computes, never from the request, and the decision counts from the
 * CURRENT month (when the user decided): an old reviewed month cannot add saved months that never happened. A second
 * call on the same suggestion changes nothing and answers the stored decision. With `endRecurrence`, a suggestion that
 * comes from a registered recurrence also ends it in the same transaction; otherwise the recurrence job would keep
 * generating the charge. The recurrence is remembered either way, so the check ignores other charges with its name.
 */
export async function decide(
  db: ReviewDb,
  input: KindKey & { month: string; endRecurrence: boolean },
  now: Date = new Date(),
): Promise<DecisionCheck & { endedRecurrence: boolean }> {
  const { householdId, kind, key, month } = input;
  if (!DECIDABLE_KINDS.includes(kind)) throw new BadRequestError('Only FIXED and ANT suggestions can be marked as cancelled');
  const currentMonth = localDay(now).slice(0, 7);
  if (month > currentMonth || month < addMonths(currentMonth, -DECIDE_MAX_MONTHS_BACK)) {
    throw new BadRequestError(`The reviewed month must be between ${addMonths(currentMonth, -DECIDE_MAX_MONTHS_BACK)} and ${currentMonth}`);
  }

  const c = await collect(db, householdId, month, now, false);
  const stored = c.decisions.find((d) => d.kind === kind && d.key === key);
  if (stored) {
    const [check] = checkDecisions([stored], c.allRows, c.today);
    return { ...check!, endedRecurrence: false };
  }

  const suggestion: Suggestion | undefined = buildReview(c.input).suggestions.find((s) => s.kind === kind && s.key === key);
  if (!suggestion) throw new NotFoundError('Review suggestion');

  const detail = suggestion.detail as { source?: string; recurrenceId?: string; totalCents?: number };
  const monthlyCents = kind === 'ANT' ? detail.totalCents ?? 0 : suggestion.monthlyCents ?? 0;
  if (monthlyCents <= 0) throw new BadRequestError('This suggestion costs nothing: there is nothing to cancel');
  const recurrenceId = detail.source === 'recurrence' && detail.recurrenceId ? detail.recurrenceId : null;
  const endRecurrence = input.endRecurrence && recurrenceId !== null;
  const data = {
    label: suggestion.label.slice(0, 200),
    categoryName: suggestion.categoryName,
    decidedMonth: currentMonth,
    monthlyCents,
    recurrenceId,
  };

  await db.$transaction(async (tx) => {
    if (endRecurrence) {
      await tx.recurringTransaction.updateMany({ where: { id: recurrenceId!, householdId }, data: { isActive: false } });
    }
    // Two simultaneous clicks: the second upsert finds the first row and leaves it as it is
    await tx.reviewDecision.upsert({
      where: { householdId_kind_key: { householdId, kind, key } },
      create: { householdId, kind, key, ...data },
      update: {},
    });
  });

  const [check] = checkDecisions([{ kind, key, ...data }], c.allRows, c.today);
  return { ...check!, endedRecurrence: endRecurrence };
}

/** Undo a "Cancelei". A recurrence it ended stays ended (the user reactivates it in Recorrências if needed). */
export async function undecide(db: ReviewDb, { householdId, kind, key }: KindKey): Promise<void> {
  await db.reviewDecision.deleteMany({ where: { householdId, kind, key } });
}
