import { describe, expect, it } from 'vitest';
import { futureInstallmentRef, installmentPlan, seriesProblem, TOTAL_ADJUST_CENTS_PER_INSTALLMENT, totalAdjustLimitCents, totalAdjustWithinLimit, type SeriesRowFacts } from './installment-replan.js';

/**
 * P48 04: the plan of a purchase made in cash on the card that becomes a purchase in installments. Pure: the one rule of
 * P31 (installment-rule.ts) over the stored purchase day ('YYYY-MM-DD'), with the invoice of each installment. Invented data.
 * Card that closes on the 3rd: the invoice "2027-01" is 3 Dec..2 Jan, "2027-02" is 3 Jan..2 Feb, "2027-03" is 3 Feb..2 Mar.
 */
describe('installment plan of a purchase that becomes installments', () => {
  it('300,00 in 3x: 100,00 x 3, the first on the purchase day, one invoice each', () => {
    expect(installmentPlan({ totalCents: 30000, installments: 3, date: '2026-12-07', closingDay: 3 })).toEqual([
      { number: 1, amountCents: 10000, date: '2026-12-07', invoiceMonth: '2027-01' },
      { number: 2, amountCents: 10000, date: '2027-01-07', invoiceMonth: '2027-02' },
      { number: 3, amountCents: 10000, date: '2027-02-07', invoiceMonth: '2027-03' },
    ]);
  });

  it('100,00 in 3x: 33,34 + 33,33 + 33,33 (the cents that are left go to the first one)', () => {
    const plan = installmentPlan({ totalCents: 10000, installments: 3, date: '2026-12-07', closingDay: 3 });
    expect(plan.map((r) => r.amountCents)).toEqual([3334, 3333, 3333]);
    expect(plan[0]!.date).toBe('2026-12-07');
  });

  it('a purchase before the closing day falls in the invoice of its own month', () => {
    const plan = installmentPlan({ totalCents: 9000, installments: 2, date: '2026-12-02', closingDay: 3 });
    expect(plan.map((r) => r.invoiceMonth)).toEqual(['2026-12', '2027-01']);
  });

  it('never two installments in the same invoice, for every day of a month and a closing day of 30', () => {
    for (let day = 1; day <= 31; day++) {
      const date = `2027-01-${String(day).padStart(2, '0')}`;
      const plan = installmentPlan({ totalCents: 12345, installments: 6, date, closingDay: 30 });
      expect(new Set(plan.map((r) => r.invoiceMonth)).size, date).toBe(6);
      expect(plan.reduce((sum, r) => sum + r.amountCents, 0), date).toBe(12345);
    }
  });

  it('without a closing day the installments are plain months', () => {
    const plan = installmentPlan({ totalCents: 20000, installments: 2, date: '2027-01-31', closingDay: null });
    expect(plan.map((r) => [r.date, r.invoiceMonth])).toEqual([['2027-01-31', '2027-01'], ['2027-02-28', '2027-02']]);
  });
});

/**
 * P50 14: the installments as the bank charges them. With `installmentAmountCents` every installment is that amount and
 * the total becomes N x installment; the adjustment of the total has a small limit per installment.
 */
describe('installment plan with the amount of each installment from the bank', () => {
  it('57,99 in 2x of 29,00: two installments of 29,00 (total 58,00), the dates and invoices as always', () => {
    const plan = installmentPlan({ totalCents: 5799, installments: 2, date: '2026-12-07', closingDay: 3, installmentAmountCents: 2900 });
    expect(plan).toEqual([
      { number: 1, amountCents: 2900, date: '2026-12-07', invoiceMonth: '2027-01' },
      { number: 2, amountCents: 2900, date: '2027-01-07', invoiceMonth: '2027-02' },
    ]);
  });

  it('without the amount nothing changes: 57,99 in 2x is 29,00 + 28,99', () => {
    expect(installmentPlan({ totalCents: 5799, installments: 2, date: '2026-12-07', closingDay: 3 }).map((r) => r.amountCents)).toEqual([2900, 2899]);
  });

  it('the limit of the adjustment is 5 cents per installment, without confirmation', () => {
    expect(TOTAL_ADJUST_CENTS_PER_INSTALLMENT).toBe(5);
    expect(totalAdjustLimitCents(2)).toBe(10);
    expect(totalAdjustWithinLimit(5799, 2, 2900)).toBe(true);
    expect(totalAdjustWithinLimit(5790, 2, 2900)).toBe(true);
    expect(totalAdjustWithinLimit(5789, 2, 2900)).toBe(false);
    expect(totalAdjustWithinLimit(5811, 2, 2900)).toBe(false);
  });
});

describe('reference of the new installments', () => {
  it('follows the future shape of the original reference (the statement of its month adopts it)', () => {
    expect(futureInstallmentRef('notif:abc123', 2)).toBe('notif:abc123:f1');
    expect(futureInstallmentRef('notif:abc123', 3)).toBe('notif:abc123:f2');
  });

  it('a purchase typed by hand has no reference, and so have its installments', () => {
    expect(futureInstallmentRef(null, 2)).toBeNull();
  });

  it('a reference that would not fit the column (120) is left empty', () => {
    expect(futureInstallmentRef(`x:${'a'.repeat(117)}`, 2)).toBeNull();
  });
});

/**
 * P48 05: a purchase that is already in installments can be replanned only when its series is whole and nothing hangs on
 * the installments that would leave (2..N). Invented data.
 */
describe('series that can be replanned', () => {
  const row = (number: number, extra: Partial<SeriesRowFacts> = {}): SeriesRowFacts => ({
    id: `id-${number}`,
    installmentNumber: number,
    totalInstallments: 3,
    accountId: 'card-1',
    categoryName: 'CLOTHING',
    bankLine: false,
    capture: false,
    settlement: false,
    sharesKey: '',
    ...extra,
  });

  it('a whole series in the same account and category has no problem', () => {
    expect(seriesProblem([row(1), row(2), row(3)])).toBeNull();
  });

  it('a series that starts in the middle (imported history) is incomplete: the first missing number', () => {
    expect(seriesProblem([row(2), row(3)])).toEqual({ code: 'INSTALLMENT_PLAN_SERIES_INCOMPLETE', params: { missing: 1, total: 3 } });
    expect(seriesProblem([row(1), row(3)])).toEqual({ code: 'INSTALLMENT_PLAN_SERIES_INCOMPLETE', params: { missing: 2, total: 3 } });
  });

  it('two rows with the same number or a different count is a series edited by hand', () => {
    expect(seriesProblem([row(1), row(2), row(2, { id: 'id-2b' }), row(3)])).toEqual({ code: 'INSTALLMENT_PLAN_SERIES_MIXED', params: { number: 2 } });
    expect(seriesProblem([row(1), row(2), row(3, { totalInstallments: 4 })])).toEqual({ code: 'INSTALLMENT_PLAN_SERIES_MIXED', params: { number: 3 } });
  });

  it('an installment in another account, with another category or another split is a series edited by hand', () => {
    expect(seriesProblem([row(1), row(2, { accountId: 'card-2' }), row(3)])).toEqual({ code: 'INSTALLMENT_PLAN_SERIES_MIXED', params: { number: 2 } });
    expect(seriesProblem([row(1), row(2), row(3, { categoryName: 'FOOD' })])).toEqual({ code: 'INSTALLMENT_PLAN_SERIES_MIXED', params: { number: 3 } });
    expect(seriesProblem([row(1, { sharesKey: 'p1:THEY_OWE_ME' }), row(2), row(3, { sharesKey: 'p1:THEY_OWE_ME' })])).toEqual({
      code: 'INSTALLMENT_PLAN_SERIES_MIXED',
      params: { number: 2 },
    });
  });

  it('an installment that would leave with a bank line, a capture or a settlement says which one and why', () => {
    expect(seriesProblem([row(1), row(2, { bankLine: true }), row(3)])).toEqual({ code: 'INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE', params: { number: 2, total: 3 } });
    expect(seriesProblem([row(1), row(2), row(3, { capture: true })])).toEqual({ code: 'INSTALLMENT_PLAN_INSTALLMENT_CAPTURE', params: { number: 3, total: 3 } });
    expect(seriesProblem([row(1), row(2, { settlement: true }), row(3)])).toEqual({ code: 'INSTALLMENT_PLAN_INSTALLMENT_SETTLEMENT', params: { number: 2, total: 3 } });
  });

  it('installment 1 stays: its own bank line and capture do not block anything', () => {
    expect(seriesProblem([row(1, { bankLine: true, capture: true }), row(2), row(3)])).toBeNull();
  });

  it('the order of the rows does not matter', () => {
    expect(seriesProblem([row(3), row(1), row(2)])).toBeNull();
  });
});
