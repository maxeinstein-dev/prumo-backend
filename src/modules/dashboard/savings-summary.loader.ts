import { prisma } from '../../shared/db/prisma.js';
import { getReview } from '../review/review.service.js';
import { expectedIncomeByMonth } from '../transactions/credit-card-commitment.js';
import { loadCardDebtSummary, loadMoneyInAccountsCents } from '../accounts/money-definitions.loader.js';
import { loadSavingsBlock } from './home-summary.loader.js';
import { buildSavingsSummary, type SavingsInput, type SavingsSummary } from './savings-summary.js';

const toCents = (reais: number): number => Math.round(reais * 100);

/**
 * The Economias screen. The saved, the goal and the accumulated come from the same read as the Início
 * (loadSavingsBlock). The debt, the expected income and the confirmed economy are read apart and each one comes back
 * null when its own read fails, so a slow or broken review or invoice never takes the whole screen down; a failure of
 * the savings block itself (budgets, net worth) still fails the request, as it does on the Início.
 */
export async function loadSavingsSummary(params: { householdId: string; month: string; today: string }): Promise<SavingsSummary> {
  const { householdId, month, today } = params;
  const current = today.slice(0, 7);

  const [block, cardDebt, moneyInAccountsCents, expectedCents, confirmed] = await Promise.all([
    loadSavingsBlock({ householdId, month, today }),
    loadCardDebtSummary(householdId, today).catch(() => null),
    loadMoneyInAccountsCents(householdId),
    expectedIncomeByMonth(householdId, [month]).then((m) => m.get(month) ?? 0).catch(() => null),
    // The decisions are as of today: the review of the current month, whatever month the screen shows
    getReview(prisma as never, { householdId, month: current }).then(
      (r): SavingsInput['confirmed'] => ({ realizedCents: r.totals.realizedCents, decisions: r.decisions }),
      () => null,
    ),
  ]);

  const composition = block.netWorth.composition;
  const fgts = composition.filter((c) => c.kind === 'fgts');
  return buildSavingsSummary({
    ...block.input,
    month,
    goals: block.goals,
    otherAssets: { cents: fgts.reduce((sum, c) => sum + toCents(c.amount), 0), estimated: fgts.some((c) => c.estimated) },
    debt: cardDebt
      ? { cents: cardDebt.totalCents, installmentInvoices: cardDebt.installmentInvoices, lastMonth: cardDebt.lastMonth, totalCents: cardDebt.totalCents, currentInvoiceCents: cardDebt.currentInvoiceCents }
      : null,
    cardDebt,
    moneyInAccountsCents,
    income: { receivedCents: block.shown ? toCents(block.shown.savings.income) : 0, expectedCents },
    confirmed,
  });
}
