import { beforeEach, describe, expect, it, vi } from 'vitest';

// P27 L2: the loader only gathers what other modules already compute (budgets, net worth, review). Invented values.

const db = vi.hoisted(() => ({
  category: { findMany: vi.fn() },
  transaction: { findMany: vi.fn() },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../budgets/budgets.service.js', () => ({ getBudgetSummary: vi.fn() }));
vi.mock('./net-worth.loader.js', () => ({ loadNetWorth: vi.fn() }));
vi.mock('../review/review.service.js', () => ({ getReview: vi.fn() }));
vi.mock('../accounts/money-definitions.loader.js', () => ({ loadCardDebtSummary: vi.fn(), loadGoalsHeld: vi.fn(), loadMoneyInAccountsCents: vi.fn() }));

import { getBudgetSummary } from '../budgets/budgets.service.js';
import { getReview } from '../review/review.service.js';
import { loadCardDebtSummary, loadGoalsHeld, loadMoneyInAccountsCents } from '../accounts/money-definitions.loader.js';
import { loadHomeSummary } from './home-summary.loader.js';
import { loadNetWorth } from './net-worth.loader.js';

const HH = 'hh-1';
const budget = (categoryName: string, monthlyLimit: number, spending: number, measured = spending) => ({ categoryName, type: 'EXPENSE', monthlyLimit, spending, measured, measure: 'WHOLE' });
const netWorth = (months: Array<{ month: string; investments: number; reserves: number }>, estimated = false) => ({
  months: months.map((m) => ({ ...m, cash: 0, fgts: 0, cardDebt: 0, total: 0, savings: {} })),
  composition: [{ kind: 'investment', id: 'a', name: 'Corretora', amount: 1, estimated, valuationDate: null }],
});

// The paid entries of each budget's category (reais); `recurring` marks the ones of a recurrence
let paidRows: Record<string, Array<{ amount: number; recurring?: boolean }>> = {};
const paidQuery = () => db.transaction.findMany.mock.calls.map((c) => c[0] as { where: Record<string, unknown> }).filter((a) => !('id' in a.where));

beforeEach(() => {
  vi.clearAllMocks();
  paidRows = { 'CUSTOM:inv': [{ amount: 200 }], FOOD: [{ amount: 70 }] };
  db.category.findMany.mockResolvedValue([{ id: 'inv', name: 'Investimentos' }]);
  // A query by ids reads whether the review's entries are paid (all paid here); the other one, per budget, the paid entries
  db.transaction.findMany.mockImplementation(async (args: { where: { id?: { in: string[] }; categoryName?: string } }) =>
    args.where.id
      ? args.where.id.in.map((id) => ({ id, paid: true }))
      : (paidRows[args.where.categoryName ?? ''] ?? []).map((r) => ({ amount: { toNumber: () => r.amount }, isRefund: false, recurringTransactionId: r.recurring ? 'rec-1' : null })),
  );
  vi.mocked(getBudgetSummary).mockResolvedValue({ budgets: [budget('CUSTOM:inv', 420, 200), budget('FOOD', 100, 70)] } as never);
  vi.mocked(loadNetWorth).mockResolvedValue(netWorth([{ month: '2026-12', investments: 1000, reserves: 50 }]) as never);
  vi.mocked(loadGoalsHeld).mockResolvedValue({ cents: 0, count: 0, inInvestmentsCount: 0 });
  vi.mocked(loadMoneyInAccountsCents).mockResolvedValue(125000);
  vi.mocked(loadCardDebtSummary).mockResolvedValue({ totalCents: 135000, currentInvoiceCents: 45000, currentInvoiceAmountCents: 45000, previousOpenCents: 0, installmentInvoices: 3, lastMonth: '2027-02', cards: [] });
  vi.mocked(getReview).mockResolvedValue({ suggestions: [{ kind: 'DUPLICATE', key: 'd1', label: 'Mercado Exemplo', oneOffCents: 5730, transactionIds: ['t1'] }] } as never);
});

describe('loadHomeSummary', () => {
  it('P36: the accumulated adds the goals and piggy banks to the investments; the money in the accounts and the card debt come from the one definition', async () => {
    vi.mocked(loadGoalsHeld).mockResolvedValue({ cents: 80000, count: 1, inInvestmentsCount: 0 });
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    expect(s.savings.accumulatedCents).toBe(185000);
    expect(s.moneyInAccountsCents).toBe(125000);
    expect(s.cardDebt).toMatchObject({ totalCents: 135000, currentInvoiceCents: 45000 });
    expect(loadCardDebtSummary).toHaveBeenCalledWith(HH, '2026-12-10');
  });

  it('P36: a card debt that cannot be read comes back null, the rest of the Início stays', async () => {
    vi.mocked(loadCardDebtSummary).mockRejectedValue(new Error('invoice down'));
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    expect(s.cardDebt).toBeNull();
    expect(s.savings.savedCents).toBe(20000);
  });

  it('reads the budgets, the net worth and the review of the month and answers in cents', async () => {
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    expect(getBudgetSummary).toHaveBeenCalledWith({ householdId: HH, month: '2026-12' });
    expect(getReview).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: '2026-12' });
    expect(s.savings).toEqual({ savedCents: 20000, goalCents: 42000, accumulatedCents: 105000, estimated: false });
    expect(s.watch.items).toEqual([{ kind: 'DUPLICATE', key: 'd1', label: 'Mercado Exemplo', cents: 5730 }]);
  });

  it('finds the Investimentos budget by the category name, ignoring case and accents', async () => {
    db.category.findMany.mockResolvedValue([{ id: 'x', name: 'Mercado' }, { id: 'inv2', name: '  INVESTIMENTOS ' }]);
    vi.mocked(getBudgetSummary).mockResolvedValue({ budgets: [budget('CUSTOM:inv2', 300, 120)] } as never);
    paidRows['CUSTOM:inv2'] = [{ amount: 120 }];
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    expect(s.savings).toMatchObject({ savedCents: 12000, goalCents: 30000 });
  });

  it('falls back to the system Investimentos category when the household has no custom one', async () => {
    db.category.findMany.mockResolvedValue([]);
    vi.mocked(getBudgetSummary).mockResolvedValue({ budgets: [budget('INVESTMENTS', 300, 50)] } as never);
    paidRows.INVESTMENTS = [{ amount: 50 }];
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    expect(s.savings).toMatchObject({ savedCents: 5000, goalCents: 30000 });
  });

  it('reads the paid entries of each budget once, and scales the paid and the recurring parts to its measure', async () => {
    // FOOD: 70 counted (all paid), own share measures half (35); of the paid, 60 recurring and 10 variable
    vi.mocked(getBudgetSummary).mockResolvedValue({ budgets: [budget('FOOD', 40, 70, 35)] } as never);
    paidRows.FOOD = [{ amount: 60, recurring: true }, { amount: 10 }];
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-03' });
    expect(paidQuery()).toHaveLength(1);
    expect(paidQuery()[0]!.where).toMatchObject({ paid: true, categoryName: 'FOOD' });
    // paid 35 of 40, fixed 30: the variable 5 of the 10 left is a 50% pace on day 3 (10%)
    expect(s.watch.categories).toEqual([{ categoryName: 'FOOD', state: 'ahead', paidCents: 3500, forecastCents: 3500, limitCents: 4000, pacePercent: 50 }]);
  });

  it('a planned entry not paid yet makes the category "will pass", with today and the forecast', async () => {
    vi.mocked(getBudgetSummary).mockResolvedValue({ budgets: [budget('HEALTHCARE', 250, 640)] } as never);
    paidRows.HEALTHCARE = [{ amount: 100 }];
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-02' });
    expect(s.watch.categories).toEqual([{ categoryName: 'HEALTHCARE', state: 'forecast', paidCents: 10000, forecastCents: 64000, limitCents: 25000, pacePercent: null }]);
  });

  it('uses the net worth of the month shown, and flags an estimated investment value', async () => {
    vi.mocked(loadNetWorth).mockResolvedValue(netWorth([{ month: '2026-10', investments: 800, reserves: 0 }, { month: '2026-11', investments: 900, reserves: 0 }, { month: '2026-12', investments: 1000, reserves: 0 }], true) as never);
    const s = await loadHomeSummary({ householdId: HH, month: '2026-10', today: '2026-12-10' });
    expect(loadNetWorth).toHaveBeenCalledWith(expect.objectContaining({ householdId: HH, months: 3 }));
    // today goes along, so the net worth walks back from the same local day (not the UTC one, a month ahead at night)
    expect(vi.mocked(loadNetWorth).mock.calls[0]![0]).toMatchObject({ today: new Date('2026-12-10T00:00:00.000Z') });
    expect(s.savings).toMatchObject({ accumulatedCents: 80000, estimated: true });
  });

  it('never flags an income budget, even far above its limit (earning more is not a problem)', async () => {
    vi.mocked(getBudgetSummary).mockResolvedValue({
      budgets: [{ ...budget('SALARY', 100, 500), type: 'INCOME' }, { ...budget('FOOD', 100, 150), type: 'EXPENSE' }],
    } as never);
    paidRows = { SALARY: [{ amount: 500 }], FOOD: [{ amount: 150 }] };
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    expect(s.watch.categories.map((c) => c.categoryName)).toEqual(['FOOD']);
  });

  it('leaves out a review item made only of entries not paid yet (a forecast typed by the user is not a mistake)', async () => {
    vi.mocked(getReview).mockResolvedValue({
      suggestions: [
        { kind: 'NEW', key: 'n1', label: 'Previsão Exemplo', oneOffCents: 50000, transactionIds: ['t-plan'] },
        { kind: 'DUPLICATE', key: 'd1', label: 'Mercado Exemplo', oneOffCents: 5730, transactionIds: ['t-a', 't-b'] },
      ],
    } as never);
    db.transaction.findMany.mockImplementation(async (args: { where: { id?: { in: string[] } } }) =>
      args.where.id ? [{ id: 't-plan', paid: false }, { id: 't-a', paid: true }, { id: 't-b', paid: false }] : [],
    );
    const s = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-02' });
    expect(s.watch.items.map((i) => i.key)).toEqual(['d1']);
  });

  it('does not ask the review for a future month', async () => {
    const s = await loadHomeSummary({ householdId: HH, month: '2027-01', today: '2026-12-10' });
    expect(getReview).not.toHaveBeenCalled();
    expect(s.watch.items).toEqual([]);
  });
});
