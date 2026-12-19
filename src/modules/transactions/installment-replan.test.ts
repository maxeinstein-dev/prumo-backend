import { describe, expect, it } from 'vitest';
import { futureInstallmentRef, installmentPlan } from './installment-replan.js';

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
