/**
 * Spending review (P26): reads the household and hands it to the pure rules (review.rules.ts and review.savings.ts).
 * L1: the suggestions of a month (read only). L2: dismissals and "Cancelei" decisions, and the check of each decision.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { monthStartOf, pickEffectiveBudgets } from '../budgets/budget-effective.js';
import { usualMeasure } from '../budgets/budget-usual-measure.js';
import { effectiveLimitCents } from '../budgets/budget-income-share.js';
import { loadIncomeBasesFor } from '../budgets/income-base.loader.js';
import { loadTheirShares } from '../people/own-share.js';
import { isInstallment } from '../recurring-transactions/detect.js';
import { runDetection } from '../recurring-transactions/recurring-detect.service.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { isIncomeCategory } from '../recurring-transactions/recurring-forecast.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { NOT_PAID_SETTLEMENT_WHERE } from '../transactions/settlement-income.js';
import { loadEssentialNames } from '../categories/categories.essential.service.js';
import { DEFAULT_GROUPS, defaultAssignments } from '../category-groups/category-groups.defaults.js';
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import { lockCustomCategory } from '../../shared/utils/categoryLock.js';
import { addMonths, effectiveMonthRangeWhere } from '../../shared/utils/competence.js';
import { GENERAL_BUDGET_CATEGORY } from '../../shared/enums/index.js';
import {
  buildReview,
  categoryBaseline,
  hiddenId,
  reductionLimitCents,
  type Frequency,
  type ReviewCandidate,
  type ReviewInput,
  type ReviewRecurrence,
  type ReviewResult,
  type ReviewRow,
  type Suggestion,
} from './review.rules.js';
import { checkDecisions, type DecisionCheck, type SavingsDecision } from './review.savings.js';
import { NOT_BALANCE_ADJUSTMENT_WHERE } from '../transactions/balance-adjustment.js';

/** Months of history before the reviewed one (the averages use 3; "new place" looks at all of them, so a place last seen
 * longer ago than this counts as new again). */
export const HISTORY_MONTHS = 12;

/** Kinds that take a "Cancelei": the recurring ones a person can stop. */
export const DECIDABLE_KINDS: readonly string[] = ['FIXED', 'ANT'];

export type ReviewDb = Pick<
  Prisma.TransactionClient,
  | 'account'
  | 'transaction'
  | 'transactionShare'
  | 'recurringTransaction'
  | 'budget'
  | 'householdIncomeBase'
  | 'category'
  | 'reviewDismissal'
  | 'reviewDecision'
  | 'categoryEssential'
  | 'categoryGroupAssignment'
  | 'household'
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

/**
 * The categories "where to cut" leaves out (P39 L2): the ones the household marked essential, plus every category of a
 * housing group (Casa), marked or not. A household that never opened the groups has no group row yet: the default Casa
 * group stands in, so the rent is not a cut for it either. Reads only (the groups are not seeded here).
 */
async function loadEssentialCategories(db: ReviewDb, householdId: string): Promise<Set<string>> {
  const out = await loadEssentialNames(db, householdId);
  const household = await db.household.findUnique({ where: { id: householdId }, select: { categoryGroupsSeededAt: true } });
  if (household?.categoryGroupsSeededAt) {
    const assignments = await db.categoryGroupAssignment.findMany({ where: { householdId, group: { isHousing: true } }, select: { categoryName: true } });
    for (const a of assignments) out.add(a.categoryName);
  } else {
    const custom = await db.category.findMany({ where: { householdId, type: 'EXPENSE' }, select: { id: true, name: true, type: true } });
    const housing = DEFAULT_GROUPS.find((g) => g.isHousing)?.name;
    for (const [categoryName, groupName] of defaultAssignments(custom)) if (groupName === housing) out.add(categoryName);
  }
  return out;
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
      AND: [periodWhere, { OR: [{ type: 'EXPENSE' }, { type: 'INCOME', isRefund: true }] }, NOT_PAID_SETTLEMENT_WHERE, NOT_BALANCE_ADJUSTMENT_WHERE],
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
    // An end date, past or still to come, means it is already ending (the person switched plans): nothing left to cut
    if (r.endDate) continue;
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

  const essentialCategories = await loadEssentialCategories(db, householdId);

  const hidden = new Set<string>();
  if (withHidden) {
    const dismissals = await db.reviewDismissal.findMany({ where: { householdId }, select: { kind: true, key: true } });
    for (const d of dismissals) hidden.add(hiddenId(d.kind, d.key));
    for (const d of decisions) hidden.add(hiddenId(d.kind, d.key));
  }

  return { input: { month, today, rows, recurrences, candidates, ownShareCategories, essentialCategories, hidden }, allRows, decisions, today };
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

/** "Cancelei" and "Reduzir" only on a month from 12 months back to the current one; the bounds go in `params`. */
function monthOutOfRange(currentMonth: string): CodedError {
  const from = addMonths(currentMonth, -DECIDE_MAX_MONTHS_BACK);
  return new CodedError('REVIEW_MONTH_OUT_OF_RANGE', `The reviewed month must be between ${from} and ${currentMonth}`, { from, to: currentMonth });
}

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
  if (!DECIDABLE_KINDS.includes(kind)) throw new CodedError('REVIEW_KIND_NOT_CANCELLABLE', 'Only FIXED and ANT suggestions can be marked as cancelled');
  const currentMonth = localDay(now).slice(0, 7);
  if (month > currentMonth || month < addMonths(currentMonth, -DECIDE_MAX_MONTHS_BACK)) {
    throw monthOutOfRange(currentMonth);
  }

  const c = await collect(db, householdId, month, now, false);
  const stored = c.decisions.find((d) => d.kind === kind && d.key === key);
  if (stored) {
    const [check] = checkDecisions([stored], c.allRows, c.today);
    return { ...check!, endedRecurrence: false };
  }

  const suggestion: Suggestion | undefined = buildReview(c.input).suggestions.find((s) => s.kind === kind && s.key === key);
  if (!suggestion) throw new NotFoundError('Review suggestion');
  // An essential charge (housing, health...) is not cancelled: the screen only offers to renegotiate it
  if (suggestion.essential) throw new CodedError('REVIEW_ESSENTIAL_NOT_CANCELLABLE', 'This is an essential category: it can be renegotiated, not marked as cancelled');

  const detail = suggestion.detail as { source?: string; recurrenceId?: string; totalCents?: number };
  const monthlyCents = kind === 'ANT' ? detail.totalCents ?? 0 : suggestion.monthlyCents ?? 0;
  if (monthlyCents <= 0) throw new CodedError('REVIEW_NOTHING_TO_CANCEL', 'This suggestion costs nothing: there is nothing to cancel');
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

export interface Reduction {
  categoryName: string;
  percent: number;
  /** The average the budget starts from (cents) and the months it came from. */
  baselineCents: number;
  baselineMonths: string[];
  limitCents: number;
  /** First month the budget holds ('YYYY-MM'): the current one. */
  startMonth: string;
  /** Limit of the budget in force this month before the reduction (cents); null when there is none. */
  currentLimitCents: number | null;
  /** The new limit is above the one in force: "reduce" would raise it (allowed only with `confirmHigher`). */
  higherThanCurrent: boolean;
  /** A budget of the category already set to start in a later month ('YYYY-MM'): it would take over from then on. */
  laterBudgetMonth: string | null;
  /** The category had no spending in the months before: there is no average to start from, nothing is written (P39 L1). */
  noBaseline: boolean;
  /** null on a preview (dryRun) and when there is no starting point. */
  budgetId: string | null;
}

/**
 * L4: reduce a category through its budget (replaces the FinAssist "reduce category" goal). The limit is the average of
 * the up to 3 months before the reviewed month (the INCREASE suggestion's number, measured like the budget) minus
 * `percent`; the average is kept as `referenceAmount` so the budget screen can say how far below it the limit is. The
 * budget holds from the CURRENT month on, like a "Cancelei"; a budget already starting this month is adjusted, an older
 * one keeps the months before (a new limit is a new budget from that month on, P15). The measure of the budget in force
 * is kept. The INCREASE suggestion of that category and month is hidden in the same transaction.
 *
 * A budget in force with a LOWER limit is never raised silently: without `confirmHigher` the call is refused, and the
 * preview (`dryRun`, nothing written) tells the screen so it can warn before asking. A budget of the category already
 * set for a LATER month would take over again from then on, so saving is refused and the preview says when.
 * The average is measured like the budget in force TODAY (the one being replaced), not like the reviewed month's.
 * A category with no spending in those months has no average: the answer carries `noBaseline` (preview and save alike)
 * and nothing is written.
 */
export async function reduceCategory(
  db: ReviewDb,
  input: { householdId: string; categoryName: string; month: string; percent: number; confirmHigher?: boolean; dryRun?: boolean },
  now: Date = new Date(),
): Promise<Reduction> {
  const { householdId, categoryName, month, percent } = input;
  const currentMonth = localDay(now).slice(0, 7);
  if (month > currentMonth || month < addMonths(currentMonth, -DECIDE_MAX_MONTHS_BACK)) {
    throw monthOutOfRange(currentMonth);
  }
  if (categoryName === GENERAL_BUDGET_CATEGORY || (await isIncomeCategory(db, householdId, categoryName))) {
    throw new CodedError('REVIEW_REDUCE_ONLY_EXPENSE', 'Only an expense category can be reduced');
  }

  const budgets = await db.budget.findMany({ where: { householdId } });
  const inForceNow = pickEffectiveBudgets(budgets, currentMonth).filter((b) => b.type === 'EXPENSE');
  const inForce = inForceNow.find((b) => b.categoryName === categoryName);
  const ownShareNow = new Set(inForceNow.filter((b) => b.measure === 'OWN_SHARE').map((b) => b.categoryName));
  const laterBudgetMonth =
    budgets
      .filter((b) => b.categoryName === categoryName && b.type === 'EXPENSE')
      .map((b) => b.month.toISOString().slice(0, 7))
      .filter((m) => m > currentMonth)
      .sort()[0] ?? null;

  const c = await collect(db, householdId, month, now, false);
  const baseline = categoryBaseline({ ...c.input, ownShareCategories: ownShareNow }, categoryName);
  const monthStart = monthStartOf(currentMonth);
  // P39 L1: an average of zero is an answer, not an error: the screen explains it instead of "could not save". Nothing is written.
  if (baseline.cents <= 0) {
    return { categoryName, percent, baselineCents: 0, baselineMonths: [], limitCents: 0, startMonth: currentMonth, currentLimitCents: null, higherThanCurrent: false, laterBudgetMonth, noBaseline: true, budgetId: null };
  }
  const limitCents = reductionLimitCents(baseline.cents, percent);
  // The fixed amount wins (P27 L6): a reduction writes an amount and takes the percentage of the budget it replaces off
  const amounts = { monthlyLimit: limitCents / 100, referenceAmount: baseline.cents / 100, incomeSharePercent: null };
  // The ceiling in force today, from the one function every reader uses (a percentage resolves with this month's base)
  const currentLimitCents = inForce ? effectiveLimitCents(inForce, await loadIncomeBasesFor(db, householdId, [inForce]), currentMonth) : null;
  const higherThanCurrent = currentLimitCents !== null && limitCents > currentLimitCents;
  const answer = { categoryName, percent, baselineCents: baseline.cents, baselineMonths: baseline.months, limitCents, startMonth: currentMonth, currentLimitCents, higherThanCurrent, laterBudgetMonth, noBaseline: false };
  if (input.dryRun) return { ...answer, budgetId: null };
  if (laterBudgetMonth) {
    throw new CodedError('REVIEW_LATER_BUDGET', `A budget of this category already starts in ${laterBudgetMonth} and would take over from then on: change that one instead`, { month: laterBudgetMonth });
  }
  if (higherThanCurrent && !input.confirmHigher) {
    throw new CodedError('REVIEW_RAISE_NEEDS_CONFIRM', 'The budget in force has a lower limit than the reduction: confirm to raise it');
  }

  const budget = await db.$transaction(async (tx) => {
    // A custom category merged or deleted meanwhile must not be left as an orphan reference (categoryLock.guard)
    await lockCustomCategory(tx, householdId, categoryName);
    const saved = await tx.budget.upsert({
      where: { householdId_categoryName_month: { householdId, categoryName, month: monthStart } },
      create: { householdId, categoryName, month: monthStart, type: 'EXPENSE', measure: inForce?.measure ?? usualMeasure(budgets, currentMonth), ...amounts },
      update: { ...amounts, endMonth: null },
    });
    const key = `${categoryName}@${month}`;
    await tx.reviewDismissal.upsert({
      where: { householdId_kind_key: { householdId, kind: 'INCREASE', key } },
      create: { householdId, kind: 'INCREASE', key },
      update: {},
    });
    return saved;
  });

  return { ...answer, budgetId: budget.id };
}
