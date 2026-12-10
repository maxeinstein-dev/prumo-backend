import type { TaxRate } from './portfolio-tax.js';

/** For tests: the rows the migration add_investment_tax_rates seeds, as the loader reads them. */
export const taxRate = (over: Partial<TaxRate> & Pick<TaxRate, 'rule' | 'ratePct'>): TaxRate => ({
  product: null,
  minDays: null,
  maxDays: null,
  monthlyExemptionCents: null,
  validFrom: '2005-01-01',
  validTo: null,
  ...over,
});
const IOF = [96, 93, 90, 86, 83, 80, 76, 73, 70, 66, 63, 60, 56, 53, 50, 46, 43, 40, 36, 33, 30, 26, 23, 20, 16, 13, 10, 6, 3].map((pct, i) =>
  taxRate({ rule: 'IOF', ratePct: pct, minDays: i === 0 ? 0 : i + 1, maxDays: i + 1 }),
);
export const SEEDED_TAX_RATES: TaxRate[] = [
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 22.5, minDays: 0, maxDays: 180 }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 20, minDays: 181, maxDays: 360 }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 17.5, minDays: 361, maxDays: 720 }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 15, minDays: 721 }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 0, product: 'LCA' }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 0, product: 'LCI' }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 0, product: 'CRA' }),
  taxRate({ rule: 'IR_FIXED_INCOME', ratePct: 0, product: 'CRI' }),
  ...IOF,
  taxRate({ rule: 'FII_SALE', ratePct: 20 }),
  taxRate({ rule: 'STOCK_SALE', ratePct: 15, monthlyExemptionCents: 2_000_000 }),
  taxRate({ rule: 'ETF_SALE', ratePct: 15 }),
  taxRate({ rule: 'BDR_SALE', ratePct: 15 }),
  taxRate({ rule: 'CRYPTO_SALE', ratePct: 15, monthlyExemptionCents: 3_500_000 }),
];

