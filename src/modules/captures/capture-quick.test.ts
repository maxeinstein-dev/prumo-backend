import { describe, expect, it } from 'vitest';

import type { CaptureSuggestion } from './capture-suggestion.js';
import { QUICK_MAX_CENTS, QUICK_TIME_ZONE, quickConfirmBody } from './capture-quick.js';

// P27 L3: a capture may be confirmed from the phone notice only with what the server itself suggests, and only when
// that suggestion is complete. Invented values only.

const ACCOUNT = 'dd1f4c74-2b2a-4c5a-8c7b-8f8c3d4e5f60';
const suggestion = (over: Partial<CaptureSuggestion> = {}): CaptureSuggestion => ({
  type: 'EXPENSE',
  accountId: ACCOUNT,
  categoryName: 'FOOD',
  categorySource: 'history',
  amount: 12.5,
  description: 'Padaria Exemplo',
  date: '2026-11-09T15:00:00.000Z',
  cardLast4: null,
  warning: null,
  installments: null,
  installmentAmount: null,
  bankInvoiceMonth: null,
  ...over,
});
const plain = { kind: 'CARD_PURCHASE', transferPair: false };

describe('quickConfirmBody', () => {
  it('a complete suggestion becomes the body the screen would send: paid, the day in the household zone', () => {
    expect(QUICK_TIME_ZONE).toBe('America/Sao_Paulo');
    expect(quickConfirmBody(suggestion(), plain)).toEqual({
      ok: true,
      body: { type: 'EXPENSE', accountId: ACCOUNT, categoryName: 'FOOD', amount: 12.5, date: '2026-11-09', paid: true, description: 'Padaria Exemplo' },
    });
  });

  it('the day is the local one: a purchase at 22:30 in São Paulo is still that day, though UTC is the next', () => {
    const r = quickConfirmBody(suggestion({ date: '2026-11-10T01:30:00.000Z' }), plain);
    expect(r.ok && r.body.date).toBe('2026-11-09');
  });

  it('the amount is rounded to cents, and a description longer than the column is cut', () => {
    const r = quickConfirmBody(suggestion({ amount: 10.005, description: 'x'.repeat(300) }), plain);
    expect(r.ok && r.body.amount).toBe(10.01);
    expect(r.ok && r.body.description?.length).toBe(255);
  });

  it('a blank description is left out', () => {
    const r = quickConfirmBody(suggestion({ description: null }), plain);
    expect(r.ok && 'description' in r.body).toBe(false);
  });

  it('is refused as incomplete when the type, the account, the category or the amount is missing', () => {
    for (const over of [{ type: null }, { accountId: null }, { categoryName: null }, { amount: null }, { amount: 0 }, { amount: 0.004 }]) {
      expect(quickConfirmBody(suggestion(over as Partial<CaptureSuggestion>), plain)).toEqual({ ok: false, reason: 'incomplete' });
    }
  });

  it('never falls back to a default category (it would fill "Outras despesas" and spoil the budgets)', () => {
    expect(quickConfirmBody(suggestion({ categoryName: null, categorySource: null }), plain)).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('is refused when the money may come from or go to another own account', () => {
    expect(quickConfirmBody(suggestion({ warning: 'POSSIBLE_OWN_TRANSFER' }), plain)).toEqual({ ok: false, reason: 'own-transfer' });
    expect(quickConfirmBody(suggestion(), { kind: 'PIX_OUT', transferPair: true })).toEqual({ ok: false, reason: 'own-transfer' });
  });

  it('is refused for an investment draft (XP), which is never a lançamento', () => {
    expect(quickConfirmBody(suggestion(), { kind: 'XP_INCOME', transferPair: false })).toEqual({ ok: false, reason: 'investment' });
  });

  it('is refused above R$ 5.000 (raised by the user on 03/12/2026 from R$ 300, to cover the largest purchase or invoice payment): the amount comes from the text the device sends, so a stolen token could not confirm a larger invented one', () => {
    expect(QUICK_MAX_CENTS).toBe(500000);
    expect(quickConfirmBody(suggestion({ amount: 3000 }), plain).ok).toBe(true);
    expect(quickConfirmBody(suggestion({ amount: 5000 }), plain).ok).toBe(true);
    expect(quickConfirmBody(suggestion({ amount: 5000.01 }), plain)).toEqual({ ok: false, reason: 'over-limit' });
  });

  it('is refused when the date does not parse', () => {
    expect(quickConfirmBody(suggestion({ date: 'not a date' }), plain)).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('an outflow whose value matches bills of the month needs the screen (it may be their payment)', () => {
    expect(quickConfirmBody(suggestion(), { kind: 'PIX_OUT', transferPair: false, billPayment: true })).toEqual({ ok: false, reason: 'bill-payment' });
  });
});

describe('quickConfirmBody: a purchase in installments (P50 04)', () => {
  it('one tap never confirms a suggestion in installments (it would write the total at once): the screen completes it', () => {
    expect(quickConfirmBody(suggestion({ amount: 300, installments: 3, installmentAmount: 100 }), plain)).toEqual({ ok: false, reason: 'incomplete' });
  });

  it('one tap after a merge with the same value confirms the value of the bank (a different one: see P50 13 below)', () => {
    const result = quickConfirmBody(suggestion({ amount: 61.4 }), plain);
    expect(result).toMatchObject({ ok: true, body: { amount: 61.4 } });
  });
});

describe('quickConfirmBody: the bank shows another value (P50 13, point 6)', () => {
  it('one tap never confirms a capture whose bank value differs from the notification: the screen shows both values', () => {
    expect(quickConfirmBody(suggestion({ warning: 'BANK_VALUE_DIFFERS' }), plain)).toEqual({ ok: false, reason: 'incomplete' });
  });
});
