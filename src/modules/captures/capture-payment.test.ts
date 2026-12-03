import { describe, expect, it } from 'vitest';
import { MAX_SUGGESTED_ITEMS, capturePaymentRef, planMismatchCents, suggestBills } from './capture-payment.js';

// One bank debit (a Pix, a boleto) that pays one or more bills: a card invoice, occurrences of recurrences, or rows
// already paid in the app. Invented data only.

describe('capturePaymentRef', () => {
  it('each row the capture writes gets its own reference, so a repeated confirm cannot write it twice', () => {
    expect(capturePaymentRef('k'.repeat(40), 0)).toBe(`notif:${'k'.repeat(40)}:p0`);
    expect(capturePaymentRef('k'.repeat(40), 2)).toBe(`notif:${'k'.repeat(40)}:p2`);
  });
});

describe('planMismatchCents', () => {
  it('is zero when the items add up to the captured value, in whole cents', () => {
    expect(planMismatchCents(30000, [10010, 19990])).toBe(0);
  });
  it('is the difference otherwise (positive: the items pay more than the debit)', () => {
    expect(planMismatchCents(30000, [25000])).toBe(-5000);
    expect(planMismatchCents(30000, [25000, 6000])).toBe(1000);
  });
});

describe('suggestBills', () => {
  const bill = (key: string, cents: number) => ({ key, cents });

  it('one bill of the same value', () => {
    expect(suggestBills(54321, [bill('a', 100), bill('b', 54321)])).toEqual(['b']);
  });

  it('two bills that add up to the debit (a condominium and its extra fee paid by one boleto)', () => {
    expect(suggestBills(98000, [bill('rent', 150000), bill('condo', 80000), bill('extra', 18000), bill('gym', 9900)])).toEqual(['condo', 'extra']);
  });

  it('the fewest bills win, and nothing when no combination adds up', () => {
    expect(suggestBills(30000, [bill('a', 10000), bill('b', 20000), bill('c', 30000)])).toEqual(['c']);
    expect(suggestBills(12345, [bill('a', 10000), bill('b', 20000)])).toBeNull();
  });

  it(`at most ${MAX_SUGGESTED_ITEMS} bills, and two combinations of the same size are ambiguous (no suggestion)`, () => {
    expect(suggestBills(5, [bill('a', 1), bill('b', 1), bill('c', 1), bill('d', 1), bill('e', 1)])).toBeNull();
    expect(suggestBills(300, [bill('a', 100), bill('b', 200), bill('c', 150), bill('d', 150)])).toBeNull();
  });
});
