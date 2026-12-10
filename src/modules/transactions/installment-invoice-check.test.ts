import { describe, expect, it } from 'vitest';

import { expectedInstallmentInvoice, invoiceOrdinalOfDay, originNote, parseOriginNote, withinOriginTolerance } from './installment-invoice-check.js';

// P38: the bank dates installment NN/TT with the purchase day D; the installment falls in the invoice of D plus (NN - 1) months.
const ordinal = (year: number, month: number) => year * 12 + month - 1;

describe('invoiceOrdinalOfDay: the card invoice a purchase day belongs to (Cartões\' rule)', () => {
  it('closing on the 2nd: 15/08 is in the invoice of September, 02/09 is already October, 01/09 still September', () => {
    expect(invoiceOrdinalOfDay('2026-08-15', 2)).toBe(ordinal(2026, 9));
    expect(invoiceOrdinalOfDay('2026-09-01', 2)).toBe(ordinal(2026, 9));
    expect(invoiceOrdinalOfDay('2026-09-02', 2)).toBe(ordinal(2026, 10));
  });

  it('closing on the 28th: 27/09 is September, 28/09 is October', () => {
    expect(invoiceOrdinalOfDay('2026-09-27', 28)).toBe(ordinal(2026, 9));
    expect(invoiceOrdinalOfDay('2026-09-28', 28)).toBe(ordinal(2026, 10));
  });

  it('closing on the 31st and in February (closes on the last day): 27/02 is February, 28/02 is March', () => {
    expect(invoiceOrdinalOfDay('2027-02-27', 31)).toBe(ordinal(2027, 2));
    expect(invoiceOrdinalOfDay('2027-02-28', 31)).toBe(ordinal(2027, 3));
    expect(invoiceOrdinalOfDay('2026-04-29', 31)).toBe(ordinal(2026, 4));
    expect(invoiceOrdinalOfDay('2026-04-30', 31)).toBe(ordinal(2026, 5));
  });
});

describe('expectedInstallmentInvoice: purchase day D and installment NN land NN - 1 invoices after the one of D', () => {
  it('3/10 of a purchase on 15/08 (closing 2) is in the invoice of November', () => {
    expect(expectedInstallmentInvoice('2026-08-15', 3, 2)).toBe(ordinal(2026, 11));
    expect(expectedInstallmentInvoice('2026-08-15', 1, 2)).toBe(ordinal(2026, 9));
  });
});

describe('the purchase day kept in the notes', () => {
  it('writes and reads a stable "Compra original: YYYY-MM-DD" marker, among other notes', () => {
    expect(originNote('2026-08-15')).toBe('Compra original: 2026-08-15');
    expect(parseOriginNote('Planilha: Curso; Compra original: 2026-08-15; outra nota')).toBe('2026-08-15');
    expect(parseOriginNote('sem marcador')).toBeNull();
    expect(parseOriginNote(null)).toBeNull();
  });

  it('tolerates a few days between two purchase dates, not more', () => {
    expect(withinOriginTolerance('2026-08-15', '2026-08-17')).toBe(true);
    expect(withinOriginTolerance('2026-08-15', '2026-08-20')).toBe(false);
    expect(withinOriginTolerance('2026-08-15', '2026-09-15')).toBe(false);
  });
});
