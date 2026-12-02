import { describe, expect, it } from 'vitest';

import {
  AHEAD_MARGIN_POINTS,
  AHEAD_MIN_SHARE,
  WATCH_MAX_CATEGORIES,
  buildHomeSummary,
  categoryState,
  monthElapsedShare,
  type HomeInput,
} from './home-summary.js';

// P27 L2: the Início answers "consegui economizar?" and "tem algo para olhar?". Invented names and values only.

const INVEST = 'CUSTOM:inv';
const base: HomeInput = {
  month: '2026-12',
  today: '2026-12-10',
  investmentsCategoryName: INVEST,
  budgets: [],
  review: [],
  investmentsCents: 0,
  reservesCents: 0,
  accumulatedEstimated: false,
};
// measured = paid + planned (what the budget screen counts); paid defaults to all of it
const line = (categoryName: string, limitCents: number, measuredCents: number, recurringCents = 0, paidCents = measuredCents) => ({ categoryName, limitCents, measuredCents, paidCents, recurringCents });

describe('monthElapsedShare', () => {
  it('is the share of the current month already gone, today included', () => {
    expect(monthElapsedShare('2026-12', '2026-12-10')).toBeCloseTo(10 / 31);
    expect(monthElapsedShare('2026-11', '2026-11-30')).toBe(1);
  });

  it('is 1 for a past month and 0 for a future one', () => {
    expect(monthElapsedShare('2026-11', '2026-12-10')).toBe(1);
    expect(monthElapsedShare('2027-01', '2026-12-10')).toBe(0);
  });
});

describe('categoryState', () => {
  it('is over when the measured spending passed the limit', () => {
    expect(categoryState(line('FOOD', 30000, 30001), 0.2)).toBe('over');
    // exactly at the limit is not over (a closed month, so the pace does not come in)
    expect(categoryState(line('FOOD', 30000, 30000), 1)).toBeNull();
  });

  it('is ahead when the variable spending runs the margin above the month gone and half the limit is used', () => {
    // 10 of 31 days gone (32%); 60% of the limit spent, all variable: 28 points ahead
    expect(categoryState(line('FOOD', 10000, 6000), 10 / 31)).toBe('ahead');
  });

  it('is not ahead below the margin', () => {
    // 32% gone, 55% spent: 23 points, under the margin
    expect(AHEAD_MARGIN_POINTS).toBe(25);
    expect(categoryState(line('FOOD', 10000, 5500), 10 / 31)).toBeNull();
  });

  it('is not ahead before half the limit is used, however early', () => {
    // day 1 (3% gone), 45% spent
    expect(AHEAD_MIN_SHARE).toBe(0.5);
    expect(categoryState(line('FOOD', 10000, 4500), 1 / 31)).toBeNull();
  });

  it('leaves the fixed charges out of the pace: a bill paid on day 1 does not make the category ahead', () => {
    // 80 of 100 is a recurring charge already paid; 5 of the 20 left were spent on day 3 (25% of the variable part)
    expect(categoryState(line('EDUCATION', 10000, 8500, 8000), 3 / 31)).toBeNull();
    // the same category spending 15 of the 20 left on day 3 is ahead
    expect(categoryState(line('EDUCATION', 10000, 9500, 8000), 3 / 31)).toBe('ahead');
  });

  it('is never ahead in a past month: it is over or nothing', () => {
    expect(categoryState(line('FOOD', 10000, 9900), 1)).toBeNull();
    expect(categoryState(line('FOOD', 10000, 10100), 1)).toBe('over');
  });

  it('ignores a budget without a limit', () => {
    expect(categoryState(line('FOOD', 0, 500), 0.5)).toBeNull();
  });
});

describe('buildHomeSummary: month', () => {
  it('says how much of the month is gone, in whole percent, for the screen text of an ahead category', () => {
    expect(buildHomeSummary(base).elapsedPercent).toBe(32);
    expect(buildHomeSummary({ ...base, month: '2026-11' }).elapsedPercent).toBe(100);
  });
});

describe('planned entries (decision of 02/12/2026): today is what was paid; the forecast warns apart', () => {
  it('a category within its limit today that the planned entries take past it will pass: forecast', () => {
    // 100 paid of 250; a planned 540 not paid yet
    expect(categoryState(line('HEALTHCARE', 25000, 64000, 0, 10000), 0.1)).toBe('forecast');
  });

  it('over is decided by what was paid; the summary carries both numbers', () => {
    const s = buildHomeSummary({ ...base, budgets: [line('HEALTHCARE', 25000, 61340, 0, 27340)] });
    expect(s.watch.categories).toEqual([{ categoryName: 'HEALTHCARE', state: 'over', paidCents: 27340, forecastCents: 61340, limitCents: 25000, pacePercent: null }]);
  });

  it('a planned entry does not make a category ahead: the pace reads what was paid', () => {
    // 90 counted of 100 on day 3, but only 30 paid: under half the limit, and the 90 is within the limit
    expect(categoryState(line('FOOD', 10000, 9000, 0, 3000), 3 / 31)).toBeNull();
  });

  it('the order is over, then will pass, then ahead', () => {
    const s = buildHomeSummary({
      ...base,
      budgets: [line('FOOD', 10000, 6000), line('HEALTHCARE', 10000, 20000, 0, 5000), line('LEISURE', 10000, 11000)],
    });
    expect(s.watch.categories.map((c) => c.state)).toEqual(['over', 'forecast', 'ahead']);
  });

  it('saved counts only the transfers already made: a planned one is not saved yet', () => {
    const s = buildHomeSummary({ ...base, budgets: [line(INVEST, 42000, 42000, 0, 10000)] });
    expect(s.savings).toMatchObject({ savedCents: 10000, goalCents: 42000 });
  });
});

describe('buildHomeSummary: savings', () => {
  it('saved and goal are the Investimentos budget: what it measures and its limit', () => {
    const s = buildHomeSummary({ ...base, budgets: [line(INVEST, 42000, 20000), line('FOOD', 10000, 100)] });
    expect(s.savings).toMatchObject({ savedCents: 20000, goalCents: 42000 });
  });

  it('without an Investimentos budget there is no goal, and nothing counted as saved', () => {
    const s = buildHomeSummary({ ...base, investmentsCategoryName: null, budgets: [line('FOOD', 10000, 100)] });
    expect(s.savings).toMatchObject({ savedCents: 0, goalCents: null });
  });

  it('the accumulated is the investments plus the reserves kept outside the accounts, with the estimate flag', () => {
    const s = buildHomeSummary({ ...base, investmentsCents: 1200000, reservesCents: 50000, accumulatedEstimated: true });
    expect(s.savings).toMatchObject({ accumulatedCents: 1250000, estimated: true });
  });
});

describe('buildHomeSummary: what to look at', () => {
  it('lists the categories over and ahead, over first by how much they passed, then ahead', () => {
    const s = buildHomeSummary({
      ...base,
      budgets: [
        line('FOOD', 10000, 6000), // ahead
        line('ENTERTAINMENT', 10000, 10500), // over by 5
        line('HEALTHCARE', 10000, 13000), // over by 30
        line('TRANSPORT', 10000, 1000), // fine
      ],
    });
    expect(s.watch.categories.find((c) => c.state === 'over')?.pacePercent).toBeNull();
    expect(s.watch.categories.map((c) => [c.categoryName, c.state])).toEqual([
      ['HEALTHCARE', 'over'],
      ['ENTERTAINMENT', 'over'],
      ['FOOD', 'ahead'],
    ]);
    expect(s.watch.categories[0]).toMatchObject({ paidCents: 13000, forecastCents: 13000, limitCents: 10000 });
  });

  it('an ahead category carries the pace that fired it: the variable spending over what the fixed charges left', () => {
    // 80 of 100 fixed, 15 of the 20 left spent: pace 75%, while the total is 95%
    const s = buildHomeSummary({ ...base, today: '2026-12-03', budgets: [line('EDUCATION', 10000, 9500, 8000)] });
    expect(s.watch.categories).toEqual([{ categoryName: 'EDUCATION', state: 'ahead', paidCents: 9500, forecastCents: 9500, limitCents: 10000, pacePercent: 75 }]);
  });

  it('shows at most three categories', () => {
    expect(WATCH_MAX_CATEGORIES).toBe(3);
    const budgets = ['A', 'B', 'C', 'D'].map((n, i) => line(n, 10000, 11000 + i));
    expect(buildHomeSummary({ ...base, budgets }).watch.categories).toHaveLength(3);
  });

  it('never flags the General budget nor the Investimentos one (saving more than planned is not a problem)', () => {
    const s = buildHomeSummary({ ...base, budgets: [line('GENERAL', 10000, 20000), line(INVEST, 10000, 20000)] });
    expect(s.watch.categories).toEqual([]);
  });

  it('keeps only the possible double charges and the new places of the review, with their amount', () => {
    const s = buildHomeSummary({
      ...base,
      review: [
        { kind: 'DUPLICATE', key: 'd1', label: 'Mercado Exemplo', cents: 5730 },
        { kind: 'INCREASE', key: 'i1', label: 'Lazer', cents: 0 },
        { kind: 'NEW', key: 'n1', label: 'Oficina Exemplo', cents: 32000 },
        { kind: 'FIXED', key: 'f1', label: 'Streaming Exemplo', cents: 0 },
      ],
    });
    expect(s.watch.items).toEqual([
      { kind: 'DUPLICATE', key: 'd1', label: 'Mercado Exemplo', cents: 5730 },
      { kind: 'NEW', key: 'n1', label: 'Oficina Exemplo', cents: 32000 },
    ]);
  });

  it('is empty when nothing passed, nothing runs ahead and the review found nothing', () => {
    const s = buildHomeSummary({ ...base, budgets: [line('FOOD', 10000, 1000)] });
    expect(s.watch).toEqual({ items: [], categories: [] });
  });
});
