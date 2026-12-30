import { prisma } from '../../shared/db/prisma.js';
import { addMonths, effectiveMonthRangeWhere } from '../../shared/utils/competence.js';
import { NOT_INVOICE_PAYMENT } from '../budgets/budget-spending.js';
import { SPENDING_MONTHS, usualSpending } from '../dashboard/usual-spending.js';
import { loadTheirShares } from '../people/own-share.js';
import { NOT_BALANCE_ADJUSTMENT_WHERE } from '../transactions/balance-adjustment.js';
import { NOT_PAID_SETTLEMENT_WHERE } from '../transactions/settlement-income.js';

/** `coverage` of an EMERGENCY goal: how many months of spending it holds now, and how many its target is. */
export interface GoalCoverage {
  months: number;
  targetMonths: number;
  /** The usual spending of a month, in reais: the average of the last `averageMonths` full months. */
  monthlySpending: number;
  averageMonths: number;
}

const oneDecimal = (n: number): number => Math.round(n * 10) / 10;

export function coverageOf(goal: { currentAmount: number; targetAmount: number }, spending: { monthlyCents: number; months: number }): GoalCoverage | null {
  if (spending.monthlyCents <= 0) return null;
  const monthly = spending.monthlyCents / 100;
  return { months: oneDecimal(goal.currentAmount / monthly), targetMonths: oneDecimal(goal.targetAmount / monthly), monthlySpending: monthly, averageMonths: spending.months };
}

/** The usual spending of the household before `month` ('YYYY-MM'), recurring bills and installments included. */
export async function loadUsualSpending(householdId: string, month: string): Promise<{ monthlyCents: number; months: number }> {
  const last = addMonths(month, -1);
  const range = effectiveMonthRangeWhere(addMonths(month, -SPENDING_MONTHS), last);
  const [rows, theirShares] = await Promise.all([
    prisma.transaction.findMany({
      where: { householdId, OR: [{ type: 'EXPENSE' }, { type: 'INCOME', isRefund: true }], AND: [range, NOT_INVOICE_PAYMENT, NOT_PAID_SETTLEMENT_WHERE, NOT_BALANCE_ADJUSTMENT_WHERE] },
      select: { id: true, type: true, amount: true, date: true, competenceMonth: true, recurringTransactionId: true, installmentId: true, totalInstallments: true, refundOfTransactionId: true, account: { select: { type: true } } },
    }),
    loadTheirShares(prisma, householdId, { AND: [range, NOT_INVOICE_PAYMENT] }),
  ]);
  return usualSpending(rows, theirShares, last, { everydayOnly: false });
}
