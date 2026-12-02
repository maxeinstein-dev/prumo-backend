import { prisma } from '../../shared/db/prisma.js';
import { AccountType } from '../../shared/enums/index.js';
import { getReview } from '../review/review.service.js';
import { expectedIncomeByMonth, getCardDebt } from '../transactions/credit-card-commitment.js';
import { loadSavingsBlock } from './home-summary.loader.js';
import { buildSavingsSummary, type DebtBlock, type SavingsInput, type SavingsSummary } from './savings-summary.js';

const toCents = (reais: number): number => Math.round(reais * 100);

/** Every credit card of the household: the debt to settle adds them up (see getCardDebt). */
async function loadDebt(householdId: string, today: string): Promise<DebtBlock> {
  const cards = await prisma.account.findMany({ where: { householdId, isActive: true, type: AccountType.CREDIT }, select: { id: true } });
  const asOf = new Date(`${today}T00:00:00.000Z`);
  const debts = await Promise.all(cards.map((c) => getCardDebt(c.id, householdId, { today: asOf })));
  return {
    cents: debts.reduce((sum, d) => sum + d.cents, 0),
    installmentInvoices: debts.reduce((sum, d) => sum + d.installmentInvoices, 0),
    lastMonth: debts.reduce<string | null>((last, d) => (d.lastMonth !== null && (last === null || d.lastMonth > last) ? d.lastMonth : last), null),
  };
}

/**
 * The Economias screen. The saved, the goal and the accumulated come from the same read as the Início
 * (loadSavingsBlock). The debt, the expected income and the confirmed economy are read apart and each one comes back
 * null when its own read fails, so a slow or broken review or invoice never takes the whole screen down; a failure of
 * the savings block itself (budgets, net worth) still fails the request, as it does on the Início.
 */
export async function loadSavingsSummary(params: { householdId: string; month: string; today: string }): Promise<SavingsSummary> {
  const { householdId, month, today } = params;
  const current = today.slice(0, 7);

  const [block, debt, expectedCents, confirmed, goalRows] = await Promise.all([
    loadSavingsBlock({ householdId, month, today }),
    loadDebt(householdId, today).catch(() => null),
    expectedIncomeByMonth(householdId, [month]).then((m) => m.get(month) ?? 0).catch(() => null),
    // The decisions are as of today: the review of the current month, whatever month the screen shows
    getReview(prisma as never, { householdId, month: current }).then(
      (r): SavingsInput['confirmed'] => ({ realizedCents: r.totals.realizedCents, decisions: r.decisions }),
      () => null,
    ),
    prisma.savingsGoal.findMany({ where: { householdId }, select: { currentAmount: true } }),
  ]);

  const composition = block.netWorth.composition;
  const fgts = composition.filter((c) => c.kind === 'fgts');
  return buildSavingsSummary({
    ...block.input,
    month,
    goals: { cents: goalRows.reduce((sum, g) => sum + toCents(g.currentAmount.toNumber()), 0), count: goalRows.length },
    otherAssets: { cents: fgts.reduce((sum, c) => sum + toCents(c.amount), 0), estimated: fgts.some((c) => c.estimated) },
    debt,
    income: { receivedCents: block.shown ? toCents(block.shown.savings.income) : 0, expectedCents },
    confirmed,
  });
}
