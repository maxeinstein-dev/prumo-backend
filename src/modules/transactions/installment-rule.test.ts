import { describe, expect, it } from 'vitest';
import { installmentAmountsCents, installmentDates } from './installment-rule.js';

// The card issuer does the same on real statements: 188,36 in 3x came as 62,80 + 62,78 + 62,78 and 306,40 in 6x as
// 51,10 + 5 x 51,06 (invented equivalents below): the cents that are left sit on the FIRST installment, the others are
// equal, so installments can differ by more than 1 cent. Hence the check is the exact sum + equal 2..n + first = rest.
// P31 L1: the one rule that splits a purchase in installments (form, capture and OFX use it). Integer cents, the cents
// that are left go to the FIRST installment, the others are equal. Invented data.
describe('installment rule: amounts in cents', () => {
  it.each([
    [10000, 3, [3334, 3333, 3333]],
    [25005, 10, [2505, 2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500]],
    [50000, 6, [8335, 8333, 8333, 8333, 8333, 8333]],
    [5, 3, [3, 1, 1]],
    [18836, 3, [6280, 6278, 6278]],
    [30640, 6, [5110, 5106, 5106, 5106, 5106, 5106]],
  ])('%i cents in %i installments adds up to the total, the rest in the first one', (total, count, expected) => {
    const amounts = installmentAmountsCents(total, count);
    expect(amounts).toEqual(expected);
    expect(amounts.reduce((a, b) => a + b, 0)).toBe(total);
    // installments 2..n are equal; the first is larger by exactly the cents that were left
    expect(new Set(amounts.slice(1)).size).toBe(1);
    expect(amounts[0]! - amounts[1]!).toBe(total % count);
  });

  it('never loses a cent for any total and count', () => {
    for (let total = 1; total <= 400; total++) {
      for (let count = 2; count <= 24; count++) {
        expect(installmentAmountsCents(total, count).reduce((a, b) => a + b, 0)).toBe(total);
      }
    }
  });

  it('dates: first on the purchase day, the next ones one month apart', () => {
    const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    expect(installmentDates(new Date(2026, 11, 7), 3).map(day)).toEqual(['2026-12-07', '2027-01-07', '2027-02-07']);
  });
});
