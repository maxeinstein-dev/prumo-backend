import { describe, expect, it } from 'vitest';

import { buildSuggestion } from './capture-suggestion.js';

// Invented ids. An Open Finance draft already knows its account (the link of the bank account it came from).
const ACC = '00000000-0000-4000-8000-000000000001';
const RULE_ACC = '00000000-0000-4000-8000-000000000002';
const base = { postedAt: new Date('2026-11-25T15:00:00.000Z') };

describe('buildSuggestion: Open Finance drafts', () => {
  it('takes the account from the draft itself, over any rule', () => {
    const suggestion = buildSuggestion(
      { ...base, package: 'open-finance', parsed: { kind: 'PIX_OUT', type: 'EXPENSE', amountCents: 2200, description: 'Pix Exemplo', accountId: ACC } },
      [{ package: 'open-finance', kind: 'PIX_OUT', accountId: RULE_ACC }],
    );
    expect(suggestion).toMatchObject({ accountId: ACC, type: 'EXPENSE', amount: 22, description: 'Pix Exemplo' });
  });

  it('an account written in the reading of a notification app is not trusted (only Open Finance drafts carry one)', () => {
    const suggestion = buildSuggestion(
      { ...base, package: 'com.nu.production', parsed: { kind: 'PIX_OUT', type: 'EXPENSE', amountCents: 2200, accountId: ACC } },
      [{ package: 'com.nu.production', kind: 'PIX_OUT', accountId: RULE_ACC }],
    );
    expect(suggestion.accountId).toBe(RULE_ACC);
  });
});

describe('buildSuggestion: a purchase in installments from the bank (P50 03)', () => {
  const CARD = '00000000-0000-4000-8000-0000000000c1';
  // Bought on 08/12 (noon in Sao Paulo); the card closes on the 2nd and is due on the 9th: Prumo puts it in January.
  const reading = (billMonth: string | null) => ({
    postedAt: new Date('2026-12-08T15:00:00.000Z'),
    package: 'open-finance',
    parsed: {
      kind: 'CARD_PURCHASE', type: 'EXPENSE', method: 'CREDIT', amountCents: 30000, installments: 3, installmentAmountCents: 10000,
      ...(billMonth ? { billMonth } : {}), description: 'Loja Exemplo', accountId: CARD,
    },
  });
  const cards = new Map([[CARD, { closingDay: 2, dueDay: 9 }]]);

  it('suggests the total, the number of installments and the value of each one', () => {
    const suggestion = buildSuggestion(reading('2027-01'), [], [], undefined, cards);
    expect(suggestion).toMatchObject({ amount: 300, installments: 3, installmentAmount: 100, bankInvoiceMonth: null, accountId: CARD });
  });

  it('when the bank puts installment 1 in another bill than Prumo would, the suggestion says which (nothing else changes)', () => {
    const suggestion = buildSuggestion(reading('2027-02'), [], [], undefined, cards);
    expect(suggestion).toMatchObject({ amount: 300, installments: 3, bankInvoiceMonth: '2027-02', date: '2026-12-08T15:00:00.000Z' });
  });

  it('no bill month from the bank, or a card whose cycle is unknown: no warning', () => {
    expect(buildSuggestion(reading(null), [], [], undefined, cards).bankInvoiceMonth).toBeNull();
    expect(buildSuggestion(reading('2027-02'), [], [], undefined, new Map()).bankInvoiceMonth).toBeNull();
  });

  it('a capture without installments suggests none', () => {
    const suggestion = buildSuggestion({ ...base, package: 'open-finance', parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 2200, accountId: ACC } }, []);
    expect(suggestion).toMatchObject({ installments: null, installmentAmount: null, bankInvoiceMonth: null });
  });
});

