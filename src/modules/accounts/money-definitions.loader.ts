import { prisma } from '../../shared/db/prisma.js';
import { AccountType } from '../../shared/enums/index.js';
import type { InvoiceAllocation } from '../transactions/credit-card-invoice.service.js';
import { getCardDebt } from '../transactions/credit-card-commitment.js';
import { goalIdsWithOwnValue } from '../savings-goals/savings-goals.values.js';
import { buildCardDebtSummary, goalInInvestments, goalsHeldCents, moneyInAccountsCents, type CardDebtSummary } from './money-definitions.js';

const cents = (d: { toNumber(): number }): number => Math.round(d.toNumber() * 100);

/** "Dinheiro em conta" of the household today, in cents (see money-definitions.ts). */
export async function loadMoneyInAccountsCents(householdId: string): Promise<number> {
  const accounts = await prisma.account.findMany({ where: { householdId, isActive: true }, select: { type: true, balance: true } });
  return moneyInAccountsCents(accounts.map((a) => ({ type: a.type, balanceCents: cents(a.balance) })));
}

/** "Dívida do cartão" of every active card of the household as of `today` ('YYYY-MM-DD'), see getCardDebt. */
export async function loadCardDebtSummary(householdId: string, today: string): Promise<CardDebtSummary> {
  const cards = await prisma.account.findMany({
    where: { householdId, isActive: true, type: AccountType.CREDIT },
    select: { id: true, name: true },
    orderBy: { createdAt: 'asc' },
  });
  const asOf = new Date(`${today}T00:00:00.000Z`);
  // one allocation per card for the whole request (the cache key is the card and the day)
  const allocationCache = new Map<string, Promise<InvoiceAllocation>>();
  const debts = await Promise.all(cards.map(async (c) => ({ accountId: c.id, name: c.name, debt: await getCardDebt(c.id, householdId, { today: asOf, allocationCache }) })));
  return buildCardDebtSummary(debts);
}

/**
 * What the savings goals and piggy banks hold (cents), how many of them are in the value (`count`) and how many are left
 * out because their money is already in Investimentos (`inInvestmentsCount`); see goalsHeldCents and goalInInvestments.
 */
export async function loadGoalsHeld(householdId: string): Promise<{ cents: number; count: number; inInvestmentsCount: number }> {
  const rows = await prisma.savingsGoal.findMany({ where: { householdId }, select: { id: true, accountId: true, currentAmount: true } });
  // A savings of the bank linked to a goal is counted by the net worth as a reserve, never here too
  const withPositions = await goalIdsWithOwnValue(rows.map((g) => g.id));
  // the investment accounts are the ones the investments of the accumulated already hold (net worth: every active one)
  const investmentAccounts = await prisma.account.findMany({ where: { householdId, isActive: true, type: AccountType.INVESTMENT }, select: { id: true } });
  const investmentIds = new Set(investmentAccounts.map((a) => a.id));
  const goals = rows.map((g) => ({ id: g.id, accountId: g.accountId, currentCents: cents(g.currentAmount) }));
  const inInvestmentsCount = goals.filter((g) => goalInInvestments(g, withPositions, investmentIds)).length;
  return { cents: goalsHeldCents(goals, withPositions, investmentIds), count: goals.length - inInvestmentsCount, inInvestmentsCount };
}
