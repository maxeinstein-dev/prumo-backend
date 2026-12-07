import { describe, expect, it } from 'vitest';
import { installmentAmountsCents, installmentDates } from './installment-rule.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';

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

// P31 review: with a card that closes on the 29th, 30th or 31st the window of February ends on the 28th, and a purchase on
// the 29th of January used to give 29/01, 28/02, 29/03: invoices Jan, Mar, Mar (February empty). The rule now dates each
// installment by the invoice: installment i falls in the invoice of the purchase + i.
describe('installment rule: one installment per invoice, for every closing day', () => {
  /** Invoice ordinal (year * 12 + month) of a local date, read from the REAL invoice window (the oracle). */
  function invoiceOf(date: Date, closingDay: number): number {
    const utc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    const base = date.getFullYear() * 12 + date.getMonth();
    for (const ordinal of [base, base + 1]) {
      const w = creditCardInvoiceWindow(Math.floor(ordinal / 12), (ordinal % 12) + 1, closingDay);
      if (utc >= w.start.getTime() && utc <= w.end.getTime()) return ordinal;
    }
    throw new Error(`no invoice for ${date.toISOString()}`);
  }
  const label = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  it('the example of the review: closing on the 30th, 90 in 3x bought on 29/01/2027 gives Jan, Feb, Mar', () => {
    const dates = installmentDates(new Date(2027, 0, 29), 3, 30);
    const invoices = dates.map((d) => invoiceOf(d, 30));
    expect(invoices[1]).toBe(invoices[0]! + 1);
    expect(invoices[2]).toBe(invoices[0]! + 2);
    expect(dates.map(label)[0]).toBe('2027-01-29');
  });

  it('every day of 2027 and 2028, closing days 1/3/28/29/30/31, 2x to 12x: consecutive invoices, none repeated or skipped', () => {
    const bad: string[] = [];
    for (const closing of [1, 3, 28, 29, 30, 31]) {
      for (let t = new Date(2027, 0, 1); t.getFullYear() <= 2028; t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1)) {
        const first = invoiceOf(t, closing);
        for (let count = 2; count <= 12; count++) {
          const dates = installmentDates(t, count, closing);
          const invoices = dates.map((d) => invoiceOf(d, closing));
          if (invoices.some((inv, i) => inv !== first + i)) bad.push(`close ${closing}, ${label(t)}, ${count}x: ${dates.map(label).join(' ')}`);
          if (label(dates[0]!) !== label(t)) bad.push(`close ${closing}: first installment moved from ${label(t)} to ${label(dates[0]!)}`);
        }
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(bad).toHaveLength(0);
  });

  it('without a closing day the dates keep the old behavior (same day each month, cut at the end of the month)', () => {
    expect(installmentDates(new Date(2027, 0, 31), 3).map(label)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(installmentDates(new Date(2027, 0, 31), 3, null).map(label)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
  });
});
