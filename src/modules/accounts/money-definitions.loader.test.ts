import { beforeEach, describe, expect, it, vi } from 'vitest';

// P36 L1: the loader reads the rows and hands them to the pure definitions. Invented values only.
const db = vi.hoisted(() => ({ account: { findMany: vi.fn() }, savingsGoal: { findMany: vi.fn() }, investmentPosition: { findMany: vi.fn() }, openFinanceSavings: { findMany: async () => [] } }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../transactions/credit-card-commitment.js', () => ({ getCardDebt: vi.fn() }));

import { getCardDebt } from '../transactions/credit-card-commitment.js';
import { loadCardDebtSummary, loadGoalsHeld, loadMoneyInAccountsCents } from './money-definitions.loader.js';

const dec = (n: number) => ({ toNumber: () => n });

beforeEach(() => vi.clearAllMocks());

describe('loadMoneyInAccountsCents', () => {
  it('counts the cash accounts only', async () => {
    db.account.findMany.mockResolvedValue([
      { type: 'CHECKING', balance: dec(1000) },
      { type: 'CASH', balance: dec(50.1) },
      { type: 'INVESTMENT', balance: dec(5000) },
      { type: 'CREDIT', balance: dec(1350) },
    ]);
    expect(await loadMoneyInAccountsCents('hh-1')).toBe(105010);
    expect(db.account.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: 'hh-1', isActive: true } }));
  });
});

describe('loadCardDebtSummary', () => {
  it('adds every active card of the household, as of the day given', async () => {
    db.account.findMany.mockResolvedValue([{ id: 'card-1', name: 'Cartao 1' }, { id: 'card-2', name: 'Cartao 2' }]);
    vi.mocked(getCardDebt).mockImplementation((async (id: string) =>
      id === 'card-1'
        ? { cents: 100000, installmentInvoices: 2, lastMonth: '2027-02', currentInvoiceCents: 30000, currentInvoiceAmountCents: 30000, previousOpenCents: 0 }
        : { cents: 30000, installmentInvoices: 1, lastMonth: '2027-04', currentInvoiceCents: 10000, currentInvoiceAmountCents: 10000, previousOpenCents: 0 }) as never);
    const summary = await loadCardDebtSummary('hh-1', '2026-12-10');
    expect(db.account.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ householdId: 'hh-1', isActive: true, type: 'CREDIT' }) }));
    expect(getCardDebt).toHaveBeenCalledWith('card-1', 'hh-1', { today: new Date('2026-12-10T00:00:00.000Z'), allocationCache: expect.any(Map) });
    // one cache for the whole request: every card gets the same one
    const [first, second] = vi.mocked(getCardDebt).mock.calls;
    expect(first![2]!.allocationCache).toBe(second![2]!.allocationCache);
    expect(summary).toMatchObject({ totalCents: 130000, currentInvoiceCents: 40000, installmentInvoices: 3, lastMonth: '2027-04' });
  });

  it('no card is no debt', async () => {
    db.account.findMany.mockResolvedValue([]);
    expect(await loadCardDebtSummary('hh-1', '2026-12-10')).toMatchObject({ totalCents: 0, currentInvoiceCents: 0, lastMonth: null, cards: [] });
  });
});

describe('loadGoalsHeld', () => {
  it('a goal worth its investment positions holds nothing of its own and is not counted: it is in inInvestmentsCount', async () => {
    db.savingsGoal.findMany.mockResolvedValue([
      { id: 'g1', currentAmount: dec(150.5) },
      { id: 'g2', currentAmount: dec(49.5) },
      { id: 'g3', currentAmount: dec(999) },
    ]);
    db.investmentPosition.findMany.mockResolvedValue([{ savingsGoalId: 'g3' }]);
    db.account.findMany.mockResolvedValue([]);
    expect(await loadGoalsHeld('hh-1')).toEqual({ cents: 20000, count: 2, inInvestmentsCount: 1 });
  });

  it('a goal linked to an investment account is left out of the count too; one linked to a checking account stays', async () => {
    db.savingsGoal.findMany.mockResolvedValue([
      { id: 'g1', currentAmount: dec(100), accountId: 'broker' },
      { id: 'g2', currentAmount: dec(50), accountId: 'checking' },
      { id: 'g3', currentAmount: dec(25), accountId: null },
    ]);
    db.investmentPosition.findMany.mockResolvedValue([]);
    db.account.findMany.mockResolvedValue([{ id: 'broker' }]);
    expect(await loadGoalsHeld('hh-1')).toEqual({ cents: 7500, count: 2, inInvestmentsCount: 1 });
    expect(db.account.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId: 'hh-1', isActive: true, type: 'INVESTMENT' } }));
  });

  it('three goals: one on a checking account (counted), one on an investment account and one with an open position (both in inInvestmentsCount)', async () => {
    db.savingsGoal.findMany.mockResolvedValue([
      { id: 'g-corrente', currentAmount: dec(250), accountId: 'checking' },
      { id: 'g-corretora', currentAmount: dec(400), accountId: 'broker' },
      { id: 'g-posicao', currentAmount: dec(900), accountId: null },
    ]);
    db.investmentPosition.findMany.mockResolvedValue([{ savingsGoalId: 'g-posicao' }]);
    db.account.findMany.mockResolvedValue([{ id: 'broker' }]);
    expect(await loadGoalsHeld('hh-1')).toEqual({ cents: 25000, count: 1, inInvestmentsCount: 2 });
  });

  it('no goal', async () => {
    db.account.findMany.mockResolvedValue([]);
    db.savingsGoal.findMany.mockResolvedValue([]);
    expect(await loadGoalsHeld('hh-1')).toEqual({ cents: 0, count: 0, inInvestmentsCount: 0 });
  });
});
