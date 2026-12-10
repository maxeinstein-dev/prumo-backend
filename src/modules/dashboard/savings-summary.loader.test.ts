import { beforeEach, describe, expect, it, vi } from 'vitest';

// P27 L5: the loader gathers what other modules already compute; the saved and the accumulated are the Início's own.
// Invented values only.

const db = vi.hoisted(() => ({
  category: { findMany: vi.fn() },
  transaction: { findMany: vi.fn() },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../budgets/budgets.service.js', () => ({ getBudgetSummary: vi.fn() }));
vi.mock('./net-worth.loader.js', () => ({ loadNetWorth: vi.fn() }));
vi.mock('../review/review.service.js', () => ({ getReview: vi.fn() }));
vi.mock('../transactions/credit-card-commitment.js', () => ({ expectedIncomeByMonth: vi.fn() }));
vi.mock('../accounts/money-definitions.loader.js', () => ({ loadCardDebtSummary: vi.fn(), loadGoalsHeld: vi.fn(), loadMoneyInAccountsCents: vi.fn() }));

import { getBudgetSummary } from '../budgets/budgets.service.js';
import { getReview } from '../review/review.service.js';
import { expectedIncomeByMonth } from '../transactions/credit-card-commitment.js';
import { loadCardDebtSummary, loadGoalsHeld, loadMoneyInAccountsCents } from '../accounts/money-definitions.loader.js';
import { loadHomeSummary } from './home-summary.loader.js';
import { loadNetWorth } from './net-worth.loader.js';
import { loadSavingsSummary } from './savings-summary.loader.js';

const HH = 'hh-1';
const budget = (categoryName: string, monthlyLimit: number, spending: number) => ({ categoryName, type: 'EXPENSE', monthlyLimit, spending, measured: spending, measure: 'WHOLE' });
const decision = (key: string, status: string, realizedCents: number) => ({ key, kind: 'FIXED', label: `Item ${key}`, status, realizedCents, confirmedMonths: 3, decidedMonth: '2026-09' });

// P36: the debt of every card, as the one definition (money-definitions) gives it
const cardDebt = {
  totalCents: 130000,
  currentInvoiceCents: 40000,
  currentInvoiceAmountCents: 40000,
  previousOpenCents: 0,
  installmentInvoices: 3,
  lastMonth: '2027-04',
  cards: [
    { accountId: 'card-1', name: 'Cartao 1', totalCents: 100000, currentInvoiceCents: 30000, currentInvoiceMonth: '2026-12', dueDate: '2026-12-12', state: 'closed' as const },
    { accountId: 'card-2', name: 'Cartao 2', totalCents: 30000, currentInvoiceCents: 10000, currentInvoiceMonth: '2027-01', dueDate: '2027-01-12', state: 'open' as const },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  db.category.findMany.mockResolvedValue([{ id: 'inv', name: 'Investimentos' }]);
  db.transaction.findMany.mockResolvedValue([{ amount: { toNumber: () => 200 }, isRefund: false, recurringTransactionId: null }]);
  vi.mocked(loadGoalsHeld).mockResolvedValue({ cents: 20000, count: 2, inInvestmentsCount: 0 });
  vi.mocked(loadMoneyInAccountsCents).mockResolvedValue(125000);
  vi.mocked(getBudgetSummary).mockResolvedValue({ budgets: [budget('CUSTOM:inv', 420, 200), budget('FOOD', 100, 70)] } as never);
  vi.mocked(loadNetWorth).mockResolvedValue({
    months: [{ month: '2026-12', investments: 1000, reserves: 50, cash: 0, fgts: 80, cardDebt: 0, total: 0, savings: { income: 7000.25 } }],
    composition: [
      { kind: 'investment', id: 'a', name: 'Corretora', amount: 1000, estimated: true, valuationDate: null },
      { kind: 'fgts', id: 'f', name: 'FGTS', amount: 80, estimated: true, valuationDate: null },
    ],
  } as never);
  vi.mocked(getReview).mockResolvedValue({
    suggestions: [],
    totals: { realizedCents: 9000 },
    decisions: [decision('a', 'CONFIRMED', 1000), decision('b', 'CONFIRMED', 4000), decision('r', 'RETURNED', 700), decision('c', 'CONFIRMED', 2000), decision('d', 'CONFIRMED', 500)],
  } as never);
  vi.mocked(loadCardDebtSummary).mockResolvedValue(cardDebt);
  vi.mocked(expectedIncomeByMonth).mockResolvedValue(new Map([['2026-12', 900000]]));
});

const run = (month = '2026-12') => loadSavingsSummary({ householdId: HH, month, today: '2026-12-10' });

describe('loadSavingsSummary', () => {
  it('the saved, the goal and the accumulated are exactly the ones of the Início', async () => {
    const home = await loadHomeSummary({ householdId: HH, month: '2026-12', today: '2026-12-10' });
    const s = await run();
    expect(s.savings).toEqual(home.savings);
    expect(s.accumulated.totalCents).toBe(home.savings.accumulatedCents);
    // P36: the goals and piggy banks (200.00) plus the investments (1000.00) plus the reserves (50.00)
    expect(s.savings).toEqual({ savedCents: 20000, goalCents: 42000, accumulatedCents: 125000, estimated: true });
  });

  it('the lines: goals, investments, other assets (FGTS), all in cents', async () => {
    const s = await run();
    expect(s.accumulated.goals).toEqual({ cents: 20000, count: 2, inInvestmentsCount: 0 });
    expect(s.accumulated.investments).toEqual({ cents: 100000, estimated: true });
    expect(s.accumulated.otherAssets).toEqual({ cents: 8000, estimated: true });
    expect(loadGoalsHeld).toHaveBeenCalledWith(HH);
  });

  it('the debt is the one definition of the card debt: the total of every card, and the legacy cents with the same value', async () => {
    const s = await run();
    expect(loadCardDebtSummary).toHaveBeenCalledWith(HH, '2026-12-10');
    expect(s.accumulated.debt).toEqual({ cents: 130000, installmentInvoices: 3, lastMonth: '2027-04', totalCents: 130000, currentInvoiceCents: 40000 });
    expect(s.cardDebt).toEqual(cardDebt);
  });

  it('the money in the accounts is the one definition too', async () => {
    const s = await run();
    expect(loadMoneyInAccountsCents).toHaveBeenCalledWith(HH);
    expect(s.moneyInAccountsCents).toBe(125000);
  });

  it('no credit card is a zero debt', async () => {
    vi.mocked(loadCardDebtSummary).mockResolvedValue({ ...cardDebt, totalCents: 0, currentInvoiceCents: 0, currentInvoiceAmountCents: 0, installmentInvoices: 0, lastMonth: null, cards: [] });
    const s = await run();
    expect(s.accumulated.debt).toEqual({ cents: 0, installmentInvoices: 0, lastMonth: null, totalCents: 0, currentInvoiceCents: 0 });
  });

  it('the income received is the realized one of the net worth and the expected one is the recurrences', async () => {
    const s = await run();
    expect(s.income).toEqual({ receivedCents: 700025, expectedCents: 900000 });
    expect(expectedIncomeByMonth).toHaveBeenCalledWith(HH, ['2026-12']);
  });

  it('the confirmed economy comes from the review: the total, up to three decisions and how many there are', async () => {
    const s = await run();
    expect(getReview).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: '2026-12' });
    expect(s.confirmed?.realizedCents).toBe(9000);
    expect(s.confirmed?.count).toBe(4);
    expect(s.confirmed?.items.map((i) => i.key)).toEqual(['b', 'c', 'a']);
  });

  it('reads the review of the current month even when a future month is asked', async () => {
    await run('2027-01');
    expect(getReview).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: '2026-12' });
  });

  it('a block that fails does not take the others down: it comes back null', async () => {
    vi.mocked(getReview).mockRejectedValue(new Error('review down'));
    vi.mocked(loadCardDebtSummary).mockRejectedValue(new Error('invoice down'));
    vi.mocked(expectedIncomeByMonth).mockRejectedValue(new Error('payroll down'));
    const s = await run();
    expect(s.confirmed).toBeNull();
    expect(s.accumulated.debt).toBeNull();
    expect(s.cardDebt).toBeNull();
    expect(s.income).toEqual({ receivedCents: 700025, expectedCents: null });
    expect(s.savings.savedCents).toBe(20000);
  });
});
