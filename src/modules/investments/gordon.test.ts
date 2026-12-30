import { describe, expect, it } from 'vitest';
import { gordonRange, validatePremises } from './gordon.js';

/** Graham e Gordon, ticket 06: the range of value of a FII by Gordon, from the premises of the user. Invented numbers. */

const base = { type: 'FII_PROPERTY' as const, incomePerQuota: 10, realRatePct: 6, ipca12mPct: 4, premises: { riskPoints: 3, growthPct: 1 } };

describe('gordonRange: income of next year / (required return - growth), one point above and below', () => {
  it('required 6 + 3 = 9%: 10 x 1.01 / (10% - 1%) to 10 x 1.01 / (8% - 1%)', () => {
    expect(gordonRange(base)).toEqual({ requiredPct: 9, growthPct: 1, riskPoints: 3, realRatePct: 6, ipcaPct: null, lowCents: 11222, highCents: 14429 });
  });
  it('a credit fund takes the nominal rate, since its income already follows inflation or the CDI', () => {
    expect(gordonRange({ ...base, type: 'FII_CREDIT' })).toEqual({ requiredPct: 13, growthPct: 1, riskPoints: 3, realRatePct: 6, ipcaPct: 4, lowCents: 7769, highCents: 9182 });
    expect(gordonRange({ ...base, type: 'FII_CREDIT', ipca12mPct: null })).toBeNull();
  });
  it('nothing without premises, income, rate or type', () => {
    for (const o of [{ premises: null }, { incomePerQuota: null }, { incomePerQuota: 0 }, { realRatePct: null }, { type: null }]) expect(gordonRange({ ...base, ...o })).toBeNull();
  });
  it('nothing when the growth reaches the lowest return of the range: the formula breaks', () => {
    expect(gordonRange({ ...base, premises: { riskPoints: 3, growthPct: 8 } })).toBeNull();
    expect(gordonRange({ ...base, premises: { riskPoints: 3, growthPct: 7.5 } })).not.toBeNull();
  });
});

describe('validatePremises', () => {
  it('keeps two decimals and refuses what makes no sense', () => {
    expect(validatePremises({ riskPoints: 3.255, growthPct: -1 })).toEqual({ riskPoints: 3.26, growthPct: -1 });
    for (const p of [{ riskPoints: -1, growthPct: 0 }, { riskPoints: 31, growthPct: 0 }, { riskPoints: 3, growthPct: 21 }, { riskPoints: 3, growthPct: -21 }, { riskPoints: Number.NaN, growthPct: 0 }]) {
      expect(() => validatePremises(p)).toThrow(/0 to 30|-20 to 20/);
    }
  });
});
