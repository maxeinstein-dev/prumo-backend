import { describe, expect, it } from 'vitest';
import { planContribution, type ContributionClassInput } from './contribution.js';

// Carteira L16a (specs/investimentos-carteira-fase2.md section 7): how to split the month's contribution among the types
// to come closer to the plan, never selling, and the whole quotas of each asset by the user's rating. Invented values.

const cls = (assetClass: ContributionClassInput['assetClass'], valueCents: number, plannedPct: number, positions: ContributionClassInput['positions'] = []): ContributionClassInput => ({
  assetClass,
  valueCents,
  plannedPct,
  positions,
});
const byClass = (r: ReturnType<typeof planContribution>) => Object.fromEntries(r.classes.map((c) => [c.assetClass, c]));

describe('planContribution: the contribution among the types', () => {
  it('splits R$ 1.000 between the two types below the plan in the proportion of what each misses; the one above gets nothing; the sum is the contribution', () => {
    // After: 19.000 + 1.000. Ideal: treasury 8.000 (has 10.000, above), fixed income 6.000 (misses 1.000), funds 6.000 (misses 2.000).
    const r = planContribution({
      amountCents: 100_000,
      otherValueCents: 0,
      classes: [cls('TREASURY', 1_000_000, 40), cls('FIXED_INCOME', 500_000, 30), cls('REAL_ESTATE_FUND', 400_000, 30), cls('STOCK', 0, 0)],
    });
    const c = byClass(r);
    expect(c.TREASURY!.buyCents).toBe(0);
    expect(c.STOCK!.buyCents).toBe(0);
    // 1.000 x 1.000/3.000 = 333,33 -> 333; 1.000 x 2.000/3.000 = 666,67 -> 666; the R$ 1 left goes to the type most below.
    expect(c.FIXED_INCOME!.buyCents).toBe(33_300);
    expect(c.REAL_ESTATE_FUND!.buyCents).toBe(66_700);
    expect(r.classes.reduce((s, x) => s + x.buyCents, 0)).toBe(100_000);
  });

  it('rounds down to whole reais; cents of the contribution go with the rest to the type most below', () => {
    const r = planContribution({
      amountCents: 100_050,
      otherValueCents: 0,
      classes: [cls('TREASURY', 1_000_000, 40), cls('FIXED_INCOME', 500_000, 30), cls('REAL_ESTATE_FUND', 400_000, 30), cls('STOCK', 0, 0)],
    });
    const c = byClass(r);
    expect(c.FIXED_INCOME!.buyCents % 100).toBe(0);
    expect(c.REAL_ESTATE_FUND!.buyCents).toBe(100_050 - c.FIXED_INCOME!.buyCents);
  });

  it('shows the share of each type today and after the contribution, each adding up to 100,0', () => {
    const r = planContribution({
      amountCents: 100_000,
      otherValueCents: 0,
      classes: [cls('TREASURY', 1_000_000, 40), cls('FIXED_INCOME', 500_000, 30), cls('REAL_ESTATE_FUND', 400_000, 30), cls('STOCK', 0, 0)],
    });
    const c = byClass(r);
    // 10.000/19.000 = 52,6; 5.000/19.000 = 26,3; 4.000/19.000 = 21,1 (each list sums to 100,0 by the largest remainder)
    expect([c.TREASURY!.beforePct, c.FIXED_INCOME!.beforePct, c.REAL_ESTATE_FUND!.beforePct]).toEqual([52.6, 26.3, 21.1]);
    // 10.000/20.000 = 50,0; 5.333/20.000 = 26,7; 4.667/20.000 = 23,3
    expect([c.TREASURY!.afterPct, c.FIXED_INCOME!.afterPct, c.REAL_ESTATE_FUND!.afterPct, c.STOCK!.afterPct]).toEqual([50, 26.7, 23.3, 0]);
  });

  it('a contribution of zero buys nothing, and a type with no asset yet says "ativo a escolher"', () => {
    const zero = planContribution({ amountCents: 0, otherValueCents: 0, classes: [cls('FIXED_INCOME', 100_000, 50), cls('STOCK', 0, 50)] });
    expect(zero.classes.every((x) => x.buyCents === 0)).toBe(true);
    const r = planContribution({ amountCents: 50_000, otherValueCents: 0, classes: [cls('FIXED_INCOME', 100_000, 50), cls('STOCK', 0, 50)] });
    const stock = byClass(r).STOCK!;
    expect(stock.buyCents).toBe(50_000);
    expect(stock.toChoose).toBe(true);
    expect(stock.assets).toEqual([]);
  });

  it('counts the value of "other" in the portfolio (it is never planned), as the plan status does', () => {
    // Total after 10.000 + 2.000 other + 1.000 = 13.000; ideal fixed income 50% = 6.500, misses 1.500; funds 6.500, misses 1.500.
    const r = planContribution({ amountCents: 100_000, otherValueCents: 200_000, classes: [cls('FIXED_INCOME', 500_000, 50), cls('REAL_ESTATE_FUND', 500_000, 50)] });
    const c = byClass(r);
    expect(c.FIXED_INCOME!.buyCents).toBe(50_000);
    expect(c.REAL_ESTATE_FUND!.buyCents).toBe(50_000);
  });
});

describe('planContribution: the assets of a type, by the rating and in whole quotas', () => {
  // Only the funds are below the plan: they take the whole R$ 500.
  const funds = (positions: ContributionClassInput['positions']) =>
    planContribution({ amountCents: 50_000, otherValueCents: 0, classes: [cls('FIXED_INCOME', 1_000_000, 50), cls('REAL_ESTATE_FUND', 950_000, 50, positions)] });

  it('with no rating in the type it shows only the value of the type', () => {
    const r = funds([{ positionId: 'a', ticker: 'TEST11', name: 'Teste', rating: null, priceCents: 10_000 }]);
    const f = byClass(r).REAL_ESTATE_FUND!;
    expect(f.buyCents).toBe(50_000);
    expect(f.byRating).toBe(false);
    expect(f.assets).toEqual([]);
  });

  it('a rating of 8 gets twice a rating of 4, in whole quotas; what the rounding leaves goes to the next asset and, at the end, to fixed income; a rating of 0 shows with R$ 0', () => {
    const r = funds([
      { positionId: 'b', ticker: 'MOCK11', name: 'Mock', rating: 4, priceCents: 3_000 },
      { positionId: 'a', ticker: 'TEST11', name: 'Teste', rating: 8, priceCents: 10_000 },
      { positionId: 'c', ticker: 'DEMO11', name: 'Demo', rating: 0, priceCents: 1_000 },
    ]);
    const f = byClass(r).REAL_ESTATE_FUND!;
    expect(f.byRating).toBe(true);
    // Highest rating first. TEST11: 500 x 8/12 = 333,33 -> 3 quotas of 100 = 300; 33,33 goes on to MOCK11:
    // 166,67 + 33,33 = 200 -> 6 quotas of 30 = 180; R$ 20 left goes to fixed income.
    expect(f.assets.map((a) => [a.ticker, a.rating, a.quotas, a.buyCents])).toEqual([
      ['TEST11', 8, 3, 30_000],
      ['MOCK11', 4, 6, 18_000],
      ['DEMO11', 0, 0, 0],
    ]);
    expect(f.roundingLeftoverCents).toBe(2_000);
    expect(f.buyCents).toBe(48_000);
    expect(byClass(r).FIXED_INCOME!.buyCents).toBe(2_000);
    expect(r.classes.reduce((s, x) => s + x.buyCents, 0)).toBe(50_000);
  });

  it('an asset with no rating, beside rated ones, gets nothing and is shown as having no rating', () => {
    const r = funds([
      { positionId: 'a', ticker: 'TEST11', name: 'Teste', rating: 5, priceCents: 5_000 },
      { positionId: 'b', ticker: 'MOCK11', name: 'Mock', rating: null, priceCents: 5_000 },
    ]);
    const f = byClass(r).REAL_ESTATE_FUND!;
    expect(f.assets.map((a) => [a.ticker, a.quotas, a.buyCents])).toEqual([
      ['TEST11', 10, 50_000],
      ['MOCK11', 0, 0],
    ]);
  });

  it('an asset with no quote takes its share in reais, with no quotas', () => {
    const r = funds([{ positionId: 'a', ticker: 'TEST11', name: 'Teste', rating: 5, priceCents: null }]);
    const f = byClass(r).REAL_ESTATE_FUND!;
    expect(f.assets[0]).toMatchObject({ quotas: null, buyCents: 50_000 });
    expect(f.roundingLeftoverCents).toBe(0);
  });

  it('every rating 0: the type buys nothing and its share goes to fixed income', () => {
    const r = funds([{ positionId: 'a', ticker: 'TEST11', name: 'Teste', rating: 0, priceCents: 10_000 }]);
    expect(byClass(r).REAL_ESTATE_FUND!.buyCents).toBe(0);
    expect(byClass(r).FIXED_INCOME!.buyCents).toBe(50_000);
  });

  it('treasury and fixed income stay in reais, whatever ratings they have', () => {
    const r = planContribution({
      amountCents: 50_000,
      otherValueCents: 0,
      classes: [cls('FIXED_INCOME', 0, 100, [{ positionId: 'x', ticker: null, name: 'CDB Banco Azul', rating: 9, priceCents: null }])],
    });
    expect(byClass(r).FIXED_INCOME!).toMatchObject({ buyCents: 50_000, byRating: false, assets: [] });
  });

  it('an asset whose rating still misses answers says how many (carteira L16c)', () => {
    const r = funds([
      { positionId: 'a', ticker: 'TEST11', name: 'Teste', rating: 7, priceCents: 5_000, pendingAnswers: 3 },
      { positionId: 'b', ticker: 'MOCK11', name: 'Mock', rating: 8, priceCents: 5_000 },
    ]);
    const f = byClass(r).REAL_ESTATE_FUND!;
    expect(f.assets.map((a) => [a.ticker, a.pendingAnswers])).toEqual([
      ['MOCK11', 0],
      ['TEST11', 3],
    ]);
  });
});

describe('planContribution: the assets the user is studying (carteira L20)', () => {
  const asset = (positionId: string, rating: number | null, priceCents: number | null, study = false) => ({ positionId, ticker: positionId, name: positionId, rating, priceCents, study });

  it('a studied asset with a rating splits the type with the held ones, marked as studied', () => {
    const r = planContribution({
      amountCents: 30_000,
      otherValueCents: 0,
      classes: [cls('FIXED_INCOME', 1_000_000, 50), cls('REAL_ESTATE_FUND', 0, 50, [asset('TEST11', 5, 1_000), asset('ESTU11', 5, 1_000, true)])],
    });
    const fii = byClass(r).REAL_ESTATE_FUND!;
    expect(fii.byRating).toBe(true);
    expect(fii.assets.map((a) => [a.positionId, a.study, a.quotas])).toEqual([['TEST11', false, 15], ['ESTU11', true, 15]]);
  });

  it('a studied asset with no rating stays out of the split (a held one with no rating shows R$ 0)', () => {
    const r = planContribution({
      amountCents: 30_000,
      otherValueCents: 0,
      classes: [cls('FIXED_INCOME', 1_000_000, 50), cls('REAL_ESTATE_FUND', 0, 50, [asset('TEST11', 5, 1_000), asset('MOCK11', null, 1_000), asset('NOVO11', null, 1_000, true)])],
    });
    expect(byClass(r).REAL_ESTATE_FUND!.assets.map((a) => a.positionId)).toEqual(['TEST11', 'MOCK11']);
  });

  it('stocks with only studied assets: the rated ones take the value instead of "ativo a escolher"; without a quote, in reais', () => {
    const r = planContribution({
      amountCents: 50_000,
      otherValueCents: 0,
      classes: [cls('FIXED_INCOME', 1_000_000, 50), cls('STOCK', 0, 50, [asset('TEST4', 8, null, true), asset('DEMO3', null, 2_000, true)])],
    });
    const stock = byClass(r).STOCK!;
    expect(stock.toChoose).toBe(false);
    expect(stock.assets).toHaveLength(1);
    expect(stock.assets[0]).toMatchObject({ positionId: 'TEST4', study: true, quotas: null, buyCents: 50_000 });
  });

  it('stocks with only unrated studied assets are still "ativo a escolher"', () => {
    const r = planContribution({
      amountCents: 50_000,
      otherValueCents: 0,
      classes: [cls('FIXED_INCOME', 1_000_000, 50), cls('STOCK', 0, 50, [asset('DEMO3', null, 2_000, true)])],
    });
    expect(byClass(r).STOCK!.toChoose).toBe(true);
  });
});

describe('planContribution: a type planned at 0 gets nothing (P43 L1, decision 6)', () => {
  it('never suggests a purchase in a type at 0%, even with room in the contribution, and the others take it all', () => {
    const r = planContribution({
      amountCents: 100_000,
      otherValueCents: 300_000,
      classes: [cls('TREASURY', 0, 0), cls('FIXED_INCOME', 500_000, 70), cls('REAL_ESTATE_FUND', 0, 30), cls('STOCK', 100_000, 0)],
    });
    const c = byClass(r);
    expect(c.TREASURY!.buyCents).toBe(0);
    expect(c.STOCK!.buyCents).toBe(0);
    expect(c.REAL_ESTATE_FUND!.toChoose).toBe(true);
    expect(r.classes.reduce((s, x) => s + x.buyCents, 0)).toBe(100_000);
  });
});
