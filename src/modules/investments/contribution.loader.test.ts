import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./portfolio.loader.js', () => ({ loadPortfolio: vi.fn() }));
vi.mock('../dashboard/home-summary.loader.js', () => ({ loadInvestmentsBudgetCents: vi.fn() }));
vi.mock('./ratings.service.js', () => ({ ratingsOf: vi.fn() }));
vi.mock('./study.service.js', () => ({ listStudyAssets: vi.fn() }));

import { loadPortfolio } from './portfolio.loader.js';
import { loadInvestmentsBudgetCents } from '../dashboard/home-summary.loader.js';
import { loadContribution } from './contribution.loader.js';
import { ratingsOf } from './ratings.service.js';
import { listStudyAssets } from './study.service.js';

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
  vi.mocked(listStudyAssets).mockResolvedValue({ ownerUserId: ANA, accounts: [], assets: [] } as never);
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

  it('adds the assets of the study list of the person to their type, marked as studied (carteira L20)', async () => {
    vi.mocked(ratingsOf).mockResolvedValue(new Map([['f1', { rating: 5, pending: 0 }]]));
    vi.mocked(listStudyAssets).mockResolvedValue({
      ownerUserId: ANA,
      accounts: [],
      assets: [
        { positionId: 'e1', accountId: 'a1', ticker: 'ESTU11', name: 'ESTU11', assetClass: 'REAL_ESTATE_FUND', rating: 5, pending: 1, priceCents: 1_000, quoteDate: '2026-12-05' },
        { positionId: 'e2', accountId: 'a1', ticker: 'NOVO11', name: 'NOVO11', assetClass: 'REAL_ESTATE_FUND', rating: null, pending: 0, priceCents: null, quoteDate: null },
      ],
    } as never);
    const r = await loadContribution({ householdId: HH, ownerUserId: ANA, amountCents: 100_000, today: '2026-12-07' });
    expect(listStudyAssets).toHaveBeenCalledWith(HH, ANA);
    const funds = r.classes.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!;
    expect(funds.assets.map((a) => [a.ticker, a.study])).toEqual([['TEST11', false], ['ESTU11', true]]);
    expect(funds.assets[1]).toMatchObject({ pendingAnswers: 1, priceCents: 1_000 });
  });
});

describe('loadContribution with the new classes (P43 L1)', () => {
  it('an ETF or crypto never receives a suggestion (decision 4): they are not among the types, and their value counts as outside the plan', async () => {
    const p = portfolio(true);
    p.groups[1]!.classes.push(klass('ETF', 400_000, 0, [position('e1', 'BOVA11', 120)]), klass('CRYPTO', 0, 0));
    vi.mocked(loadPortfolio).mockResolvedValue(p as never);
    const r = await loadContribution({ householdId: HH, ownerUserId: ANA, amountCents: 100_000, today: '2026-12-07' });
    expect(r.classes.map((c) => c.assetClass)).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
    expect(ratingsOf).toHaveBeenCalledWith(HH, ANA, [
      { id: 'cdb', assetClass: 'FIXED_INCOME' },
      { id: 'f1', assetClass: 'REAL_ESTATE_FUND' },
    ]);
    // The R$ 4.000 of the ETF is in the portfolio the percentages are over (before: 1.000+500+400 + 400 = 2.300).
    expect(r.classes.reduce((s, c) => s + c.beforePct, 0)).toBeCloseTo(100 - (400_000 / 2_300_000) * 100, 0);
  });
});
