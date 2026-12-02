import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { loadPayrollLinks } from '../payroll/payroll.links.js';
import { loadIncomeBases } from './budget-income-share.js';
import { describeIncomeBase, habitualNetSalaryCents, type IncomeBaseView } from './income-base.js';

/** The current month in the server's local calendar, like the rest of the planning screens. */
function currentMonth(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * The income base of the household in `month`: the one in force, the suggestion from the Renda (habitual net salary,
 * see income-base.ts) and whether they differ. Read only: the base changes when the user confirms (setIncomeBase).
 */
export async function getIncomeBase(householdId: string, month: string = currentMonth()): Promise<IncomeBaseView> {
  const [bases, links] = await Promise.all([loadIncomeBases(prisma, householdId), loadPayrollLinks(householdId)]);
  return describeIncomeBase({ bases, suggestionCents: habitualNetSalaryCents(links, month), month });
}

/**
 * Sets the base that holds from `month` on (default the current one): a new row, or the amount of the row that
 * already starts in that month. Months before it keep the base they had. Answers the same view as getIncomeBase.
 */
export async function setIncomeBase(householdId: string, input: { amount: number; month?: string }): Promise<IncomeBaseView> {
  const month = input.month ?? currentMonth();
  const monthStart = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1));
  const amount = new Prisma.Decimal(input.amount);
  await prisma.householdIncomeBase.upsert({
    where: { householdId_month: { householdId, month: monthStart } },
    create: { householdId, month: monthStart, amount },
    update: { amount },
  });
  return getIncomeBase(householdId, month);
}
