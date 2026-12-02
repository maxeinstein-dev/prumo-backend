import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { currentMonthKey as currentMonth } from './budget-income-share.js';
import { describeIncomeBase, type IncomeBaseView } from './income-base.js';
import { loadIncomeBaseSet } from './income-base.loader.js';

const startOf = (month: string): Date => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1));

/**
 * The income base of the household in `month`: the one in force (typed by hand for that month, else automatic: habitual
 * net salary + the cash benefits of that reference month, see income-base.ts), the automatic one and the manual one.
 * Read only.
 */
export async function getIncomeBase(householdId: string, month: string = currentMonth()): Promise<IncomeBaseView> {
  return describeIncomeBase({ bases: await loadIncomeBaseSet(prisma, householdId), month });
}

/**
 * Types the base of ONE month (default the current one): a new row, or the amount of the row of that month. It holds
 * for that month only; every other month keeps its own. Answers the same view as getIncomeBase.
 */
export async function setIncomeBase(householdId: string, input: { amount: number; month?: string }): Promise<IncomeBaseView> {
  const month = input.month ?? currentMonth();
  const monthStart = startOf(month);
  const amount = new Prisma.Decimal(input.amount);
  await prisma.householdIncomeBase.upsert({
    where: { householdId_month: { householdId, month: monthStart } },
    create: { householdId, month: monthStart, amount },
    update: { amount },
  });
  return getIncomeBase(householdId, month);
}

/** Removes the value typed for `month`: the month goes back to the automatic base. Nothing to remove is not an error. */
export async function deleteIncomeBase(householdId: string, month: string): Promise<IncomeBaseView> {
  await prisma.householdIncomeBase.deleteMany({ where: { householdId, month: startOf(month) } });
  return getIncomeBase(householdId, month);
}
