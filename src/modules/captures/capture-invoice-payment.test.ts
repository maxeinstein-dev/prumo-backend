import { describe, expect, it } from 'vitest';
import {
  INVOICE_PAYMENT_MATCH_DAYS,
  canBeInvoicePayment,
  invoiceMonthsAround,
  matchingPayments,
  pickInvoicePaymentSuggestion,
} from './capture-invoice-payment.js';

// A bank notification of the debit of a card invoice payment must not become a second expense next to the payment the
// "Pagar fatura" button already wrote. Invented data only.
const reading = (kind: string, cents: number, type: 'EXPENSE' | 'INCOME' = 'EXPENSE') => ({ kind, type, amountCents: cents, amount: cents / 100 });

describe('canBeInvoicePayment', () => {
  it('an outflow of the checking account can be the payment of an invoice', () => {
    expect(canBeInvoicePayment(reading('PIX_OUT', 12345))).toBe(true);
    expect(canBeInvoicePayment(reading('WALLET_PIX_OUT', 12345))).toBe(true);
  });

  it('a card purchase, an income, an investment draft or a capture without value cannot', () => {
    expect(canBeInvoicePayment(reading('CARD_PURCHASE', 12345))).toBe(false);
    expect(canBeInvoicePayment(reading('PIX_IN', 12345, 'INCOME'))).toBe(false);
    expect(canBeInvoicePayment(reading('XP_INCOME', 12345))).toBe(false);
    expect(canBeInvoicePayment({ kind: 'PIX_OUT', type: 'EXPENSE', amountCents: null })).toBe(false);
    expect(canBeInvoicePayment(null)).toBe(false);
  });
});

describe('invoiceMonthsAround', () => {
  it('the invoice months a payment on a day may settle: the month before, the month itself and the next one', () => {
    expect(invoiceMonthsAround('2026-12-02')).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(invoiceMonthsAround('2026-01-15')).toEqual(['2025-12', '2026-01', '2026-02']);
  });
});

describe('matchingPayments', () => {
  const pay = (id: string, cents: number, day: string) => ({ id, amountCents: cents, date: new Date(`${day}T00:00:00.000Z`) });

  it('keeps the payments of the same value within the window, the closest first', () => {
    const found = matchingPayments(45678, '2026-12-02', [
      pay('far', 45678, '2026-11-20'),
      pay('same-day', 45678, '2026-12-02'),
      pay('other-value', 45679, '2026-12-02'),
      pay('three-days', 45678, '2026-11-29'),
      pay('next-day', 45678, '2026-12-03'),
    ]);
    expect(found.map((p) => p.id)).toEqual(['same-day', 'next-day', 'three-days']);
  });

  it(`the window is ${INVOICE_PAYMENT_MATCH_DAYS} days on each side`, () => {
    const edge = matchingPayments(100, '2026-12-10', [pay('in', 100, `2026-12-${String(10 + INVOICE_PAYMENT_MATCH_DAYS)}`), pay('out', 100, `2026-12-${String(11 + INVOICE_PAYMENT_MATCH_DAYS)}`)]);
    expect(edge.map((p) => p.id)).toEqual(['in']);
  });
});

describe('pickInvoicePaymentSuggestion', () => {
  const existing = { transactionId: 'tx-1', cardAccountId: 'card-1', month: '2026-12' };
  const open = (cardAccountId: string, month: string, matchesAmount: boolean) => ({ cardAccountId, month, matchesAmount });

  it('a payment already written wins: the capture is matched to it and nothing new is created', () => {
    expect(pickInvoicePaymentSuggestion([existing], [open('card-2', '2026-12', true)])).toEqual({ kind: 'existing', transactionId: 'tx-1', cardAccountId: 'card-1', month: '2026-12' });
  });

  it('without one, an open invoice whose remaining value is the captured value', () => {
    expect(pickInvoicePaymentSuggestion([], [open('card-1', '2026-11', false), open('card-2', '2026-12', true)])).toEqual({ kind: 'open', cardAccountId: 'card-2', month: '2026-12' });
  });

  it('no suggestion when nothing has the value', () => {
    expect(pickInvoicePaymentSuggestion([], [open('card-1', '2026-12', false)])).toBeNull();
  });
});
