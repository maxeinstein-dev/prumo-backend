/**
 * Spending review (P26): reads the household and hands it to the pure rules (review.rules.ts). Read only.
 */
import type { Prisma } from '../../generated/prisma/client.js';
import { pickEffectiveBudgets } from '../budgets/budget-effective.js';
import { loadTheirShares } from '../people/own-share.js';
import { isInstallment } from '../recurring-transactions/detect.js';
import { runDetection } from '../recurring-transactions/recurring-detect.service.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { isIncomeCategory } from '../recurring-transactions/recurring-forecast.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { addMonths, effectiveMonthRangeWhere } from '../../shared/utils/competence.js';
import { buildReview, type Frequency, type ReviewCandidate, type ReviewRecurrence, type ReviewResult, type ReviewRow } from './review.rules.js';

/** Months of history before the reviewed one (the averages use 3; "new place" looks at all of them, so a place last seen
 * longer ago than this counts as new again). */
export const HISTORY_MONTHS = 12;

export type ReviewDb = Pick<
  Prisma.TransactionClient,
  'account' | 'transaction' | 'transactionShare' | 'recurringTransaction' | 'budget' | 'category'
>;

function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const toCents = (n: { toNumber(): number } | number): number => Math.round(Math.abs(typeof n === 'number' ? n : n.toNumber()) * 100);

export async function getReview(
  db: ReviewDb,
  input: { householdId: string; month?: string },
  now: Date = new Date(),
): Promise<ReviewResult> {
  const { householdId } = input;
  const today = localDay(now);
  const month = input.month ?? today.slice(0, 7);
  const from = addMonths(month, -HISTORY_MONTHS);
  const periodWhere = effectiveMonthRangeWhere(from, month);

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
      _count: { select: { shares: true } },
    },
  });
  const theirShares = await loadTheirShares(db, householdId, periodWhere as Prisma.TransactionWhereInput);

  const rows: ReviewRow[] = txRows.map((r) => {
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
    };
  });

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

  return buildReview({ month, today, rows, recurrences, candidates, ownShareCategories });
}
