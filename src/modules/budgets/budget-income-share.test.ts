import { describe, expect, it } from 'vitest';
import { effectiveLimitCents, pickIncomeBase, resolveBudgetLimit, shareLimitCents } from './budget-income-share.js';

// P27 L6: the ceiling of a category is either a fixed amount or a percentage of the household's income base in force
// in the month. Invented values only.
const d = (n: number) => ({ toNumber: () => n });
const bases = [
  { month: '2026-01', amountCents: 400000 },
  { month: '2026-03', amountCents: 500000 },
];

describe('pickIncomeBase: the value typed by hand for a month', () => {
  it('is the row of exactly that month; any other month has none (the automatic base answers there)', () => {
    expect(pickIncomeBase(bases, '2025-12')).toBeNull();
    expect(pickIncomeBase(bases, '2026-01')).toBe(400000);
    expect(pickIncomeBase(bases, '2026-02')).toBeNull();
    expect(pickIncomeBase(bases, '2026-03')).toBe(500000);
    expect(pickIncomeBase(bases, '2026-04')).toBeNull();
    expect(pickIncomeBase(bases, '2027-08')).toBeNull();
  });

  it('does not depend on the order of the rows, and reads stored dates (UTC midnight) as their own month', () => {
    const shuffled = [{ month: new Date(Date.UTC(2026, 2, 1)), amountCents: 500000 }, { month: new Date(Date.UTC(2026, 0, 1)), amountCents: 400000 }];
    expect(pickIncomeBase(shuffled, '2026-02')).toBeNull();
    expect(pickIncomeBase(shuffled, '2026-03')).toBe(500000);
  });
});

describe('shareLimitCents: the percentage of the base, rounded to the cent (half up)', () => {
  it('computes and rounds', () => {
    expect(shareLimitCents(500000, 12.5)).toBe(62500);
    expect(shareLimitCents(100020, 12.5)).toBe(12503); // 12502.5 rounds up
    expect(shareLimitCents(100010, 12.5)).toBe(12501); // 12501.25
    expect(shareLimitCents(333333, 8.333)).toBe(27777); // 27776.64
    expect(shareLimitCents(500000, 100)).toBe(500000);
  });
});

describe('effectiveLimitCents: the one place that turns a budget into a ceiling in reais', () => {
  const fixed = { monthlyLimit: d(300), incomeSharePercent: null };
  const share = { monthlyLimit: d(0), incomeSharePercent: d(12.5) };

  it('a fixed budget is its amount, whatever the bases are', () => {
    expect(effectiveLimitCents(fixed, bases, '2026-02')).toBe(30000);
    expect(effectiveLimitCents(fixed, [], '2026-02')).toBe(30000);
    expect(effectiveLimitCents({ monthlyLimit: 300 }, bases, '2026-02')).toBe(30000); // no percentage field at all
  });

  it('a percentage follows the base of THAT month only: a value typed for March leaves the other months alone', () => {
    expect(effectiveLimitCents(share, bases, '2026-01')).toBe(50000);
    expect(effectiveLimitCents(share, bases, '2026-03')).toBe(62500);
    expect(effectiveLimitCents(share, bases, '2026-02')).toBeNull(); // no hand value, no automatic base here
    expect(effectiveLimitCents(share, bases, '2026-12')).toBeNull();
  });

  it('a percentage reads the automatic base of a month that has no hand value (the resolver of the household)', () => {
    const resolver = { baseCents: (m: string) => (m === '2026-02' ? 480000 : null) };
    expect(effectiveLimitCents(share, resolver, '2026-02')).toBe(60000);
    expect(effectiveLimitCents(share, resolver, '2026-03')).toBeNull();
  });

  it('a percentage without a base has no ceiling (null), not zero', () => {
    expect(effectiveLimitCents(share, bases, '2025-12')).toBeNull();
    expect(effectiveLimitCents(share, [], '2026-02')).toBeNull();
  });

  it('resolveBudgetLimit says which form is in force and the percentage', () => {
    expect(resolveBudgetLimit(fixed, bases, '2026-03')).toEqual({ form: 'fixed', limitCents: 30000, sharePercent: null, baseCents: null });
    expect(resolveBudgetLimit(share, bases, '2026-03')).toEqual({ form: 'share', limitCents: 62500, sharePercent: 12.5, baseCents: 500000 });
    expect(resolveBudgetLimit(share, [], '2026-03')).toEqual({ form: 'share', limitCents: null, sharePercent: 12.5, baseCents: null });
  });
});
