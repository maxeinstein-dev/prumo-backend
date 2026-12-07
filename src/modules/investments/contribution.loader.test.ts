import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./portfolio.loader.js', () => ({ loadPortfolio: vi.fn() }));
vi.mock('../dashboard/home-summary.loader.js', () => ({ loadInvestmentsBudgetCents: vi.fn() }));
vi.mock('./ratings.service.js', () => ({ ratingsOf: vi.fn() }));

import { loadPortfolio } from './portfolio.loader.js';
import { loadInvestmentsBudgetCents } from '../dashboard/home-summary.loader.js';
import { loadContribution } from './contribution.loader.js';
import { ratingsOf } from './ratings.service.js';

// Carteira L16a: the contribution of the month is read from the portfolio of the person and their plan; it starts from
// the Investimentos budget of the month. Invented values only.
const HH = '00000000-0000-4000-8000-0000000000f0';
const ANA = '00000000-0000-4000-8000-0000000000a1';

const position = (id: string, ticker: string | null, price: number | null) => ({ id, ticker, name: `Ativo ${id}`, lastQuote: price === null ? null : { price, date: '2026-12-04' } });
const klass = (assetClass: string, valueCents: number, plannedPct: number | null, positions: unknown[] = []) => ({ assetClass, valueCents, plannedPct, positions });
const portfolio = (hasPlan: boolean) => ({
  hasPlan,
  groups: [
    { group: 'FIXED_INCOME', classes: [klass('TREASURY', 1_000_000, hasPlan ? 40 : null), klass('FIXED_INCOME', 500_000, hasPlan ? 30 : null, [position('cdb', null, null)])] },
    { group: 'VARIABLE_INCOME', classes: [klass('REAL_ESTATE_FUND', 400_000, hasPlan ? 30 : null, [position('f1', 'TEST11', 98.765)]), klass('STOCK', 0, hasPlan ? 0 : null)] },
    { group: 'OTHER', classes: [klass('OTHER', 0, null)] },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadPortfolio).mockResolvedValue(portfolio(true) as never);
  vi.mocked(loadInvestmentsBudgetCents).mockResolvedValue(100_000);
  vi.mocked(ratingsOf).mockResolvedValue(new Map());
});

describe('loadContribution', () => {
  it('reads the portfolio of the person (with its plan) and splits the amount asked', async () => {
    const r = await loadContribution({ householdId: HH, ownerUserId: ANA, amountCents: 100_000, today: '2026-12-07' });
    expect(loadPortfolio).toHaveBeenCalledWith({ householdId: HH, ownerUserId: ANA });
    expect(r.hasPlan).toBe(true);
    expect(r.amountCents).toBe(100_000);
    expect(r.classes.map((c) => [c.assetClass, c.buyCents])).toEqual([
      ['TREASURY', 0],
      ['FIXED_INCOME', 33_300],
      ['REAL_ESTATE_FUND', 66_700],
      ['STOCK', 0],
    ]);
  });

  it('without an amount, the contribution starts from the Investimentos budget of the month', async () => {
    const r = await loadContribution({ householdId: HH, ownerUserId: ANA, today: '2026-12-07' });
    expect(loadInvestmentsBudgetCents).toHaveBeenCalledWith(HH, '2026-12');
    expect(r.budgetCents).toBe(100_000);
    expect(r.amountCents).toBe(100_000);
    vi.mocked(loadInvestmentsBudgetCents).mockResolvedValue(null);
    const none = await loadContribution({ householdId: HH, ownerUserId: ANA, today: '2026-12-07' });
    expect(none.budgetCents).toBeNull();
    expect(none.amountCents).toBe(0);
  });

  it('with no plan there is nothing to split', async () => {
    vi.mocked(loadPortfolio).mockResolvedValue(portfolio(false) as never);
    const r = await loadContribution({ householdId: HH, ownerUserId: ANA, amountCents: 100_000, today: '2026-12-07' });
    expect(r.hasPlan).toBe(false);
    expect(r.classes).toEqual([]);
  });

  it('splits the funds by the rating of each one (carteira L16b), read for the person whose portfolio it is', async () => {
    vi.mocked(ratingsOf).mockResolvedValue(new Map([['f1', { rating: 8, pending: 2 }]]));
    const r = await loadContribution({ householdId: HH, ownerUserId: ANA, amountCents: 100_000, today: '2026-12-07' });
    expect(ratingsOf).toHaveBeenCalledWith(HH, ANA, [
      { id: 'cdb', assetClass: 'FIXED_INCOME' },
      { id: 'f1', assetClass: 'REAL_ESTATE_FUND' },
    ]);
    const funds = r.classes.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!;
    expect(funds.byRating).toBe(true);
    // R$ 667 at R$ 98,77 a quota (the quote rounded to cents): 6 quotas = R$ 592,62; R$ 74,38 goes to fixed income.
    expect(funds.assets[0]).toMatchObject({ ticker: 'TEST11', rating: 8, pendingAnswers: 2, priceCents: 9_877, quotas: 6, buyCents: 59_262 });
    expect(r.classes.find((c) => c.assetClass === 'FIXED_INCOME')!.buyCents).toBe(33_300 + 7_438);
  });
});
