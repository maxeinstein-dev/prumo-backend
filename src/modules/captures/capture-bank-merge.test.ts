import { describe, expect, it } from 'vitest';

import { buildSuggestion } from './capture-suggestion.js';
import { bankLineToReference, bankMergePairs, mergedIntoOf, mergedReading, samePlace, type MergeBankLine, type MergeNotification } from './capture-bank-merge.js';

/** P50 04: the same card purchase seen by the phone notification and by the bank (Pluggy). Invented names and values. */
const CARD_A = 'card-a';
const CARD_B = 'card-b';

const notif = (id: string, cents: number, over: Partial<MergeNotification> = {}): MergeNotification => ({
  id,
  accountId: CARD_A,
  type: 'EXPENSE',
  cents,
  day: '2026-12-08',
  place: 'Farmácia Exemplo',
  ...over,
});
const line = (id: string, cents: number, over: Partial<MergeBankLine> = {}): MergeBankLine => ({
  id,
  accountId: CARD_A,
  type: 'EXPENSE',
  cents,
  day: '2026-12-08',
  place: 'FARMACIA EXEMPLO',
  ...over,
});

describe('bankMergePairs (P50 04)', () => {
  it('a pending notification of R$ 59,90 at Farmácia Exemplo and the bank line of R$ 59,90 on the same card and day are one pair', () => {
    expect(bankMergePairs([notif('n1', 5990)], [line('l1', 5990)])).toEqual([{ notificationId: 'n1', lineId: 'l1', sameValue: true }]);
  });

  it('two equal purchases on the same day are two pairs, one for each', () => {
    const pairs = bankMergePairs([notif('n1', 5990), notif('n2', 5990)], [line('l1', 5990), line('l2', 5990)]);
    expect(pairs).toHaveLength(2);
    expect(new Set(pairs.map((p) => p.notificationId))).toEqual(new Set(['n1', 'n2']));
    expect(new Set(pairs.map((p) => p.lineId))).toEqual(new Set(['l1', 'l2']));
  });

  it('another place with another value is no pair', () => {
    expect(bankMergePairs([notif('n1', 5990)], [line('l1', 6140, { place: 'Padaria Exemplo' })])).toEqual([]);
  });

  it('the same purchase on another card is no pair, whatever the value (the card is part of the pair)', () => {
    expect(bankMergePairs([notif('n1', 5990, { accountId: CARD_B })], [line('l1', 5990)])).toEqual([]);
    expect(bankMergePairs([notif('n1', 5990, { accountId: CARD_B })], [line('l1', 6140)])).toEqual([]);
  });

  it('a notification whose card is not known is no pair', () => {
    expect(bankMergePairs([notif('n1', 5990, { accountId: null })], [line('l1', 5990)])).toEqual([]);
  });

  it('same value: one day apart pairs, two days apart does not; another type never does', () => {
    expect(bankMergePairs([notif('n1', 5990, { day: '2026-12-07' })], [line('l1', 5990)])).toHaveLength(1);
    expect(bankMergePairs([notif('n1', 5990, { day: '2026-12-06' })], [line('l1', 5990)])).toEqual([]);
    expect(bankMergePairs([notif('n1', 5990, { type: 'INCOME' })], [line('l1', 5990)])).toEqual([]);
  });

  it('a purchase in installments: the notification of the total, or of one installment, pairs with installment 1', () => {
    expect(bankMergePairs([notif('n1', 30000)], [line('l1', 10000, { totalCents: 30000 })])).toEqual([{ notificationId: 'n1', lineId: 'l1', sameValue: true }]);
    expect(bankMergePairs([notif('n1', 10000)], [line('l1', 10000, { totalCents: 30000 })])).toEqual([{ notificationId: 'n1', lineId: 'l1', sameValue: true }]);
  });

  it('another value: a similar place on the same day pairs, with the difference flagged', () => {
    expect(bankMergePairs([notif('n1', 5990)], [line('l1', 6140)])).toEqual([{ notificationId: 'n1', lineId: 'l1', sameValue: false }]);
  });

  it('another value: never on another day, and never with two candidates on one side', () => {
    expect(bankMergePairs([notif('n1', 5990, { day: '2026-12-07' })], [line('l1', 6140)])).toEqual([]);
    expect(bankMergePairs([notif('n1', 5990)], [line('l1', 6140), line('l2', 6200)])).toEqual([]);
    expect(bankMergePairs([notif('n1', 5990), notif('n2', 5800)], [line('l1', 6140)])).toEqual([]);
  });

  it('an exact pair is taken first, and what it took is no longer a candidate for another value', () => {
    const pairs = bankMergePairs([notif('n1', 5990), notif('n2', 7000)], [line('l1', 5990), line('l2', 7150)]);
    expect(pairs).toEqual([
      { notificationId: 'n1', lineId: 'l1', sameValue: true },
      { notificationId: 'n2', lineId: 'l2', sameValue: false },
    ]);
  });
});

describe('samePlace', () => {
  it('ignores case, accents, punctuation and spaces, and accepts one name inside the other', () => {
    expect(samePlace('Farmácia Exemplo', 'FARMACIA EXEMPLO')).toBe(true);
    expect(samePlace('Farmácia Exemplo', 'Farmacia Exemplo*Centro')).toBe(true);
    expect(samePlace('Farmácia Exemplo', 'Padaria Exemplo')).toBe(false);
    expect(samePlace('AB', 'ABC Loja')).toBe(false);
    expect(samePlace(null, 'Farmácia Exemplo')).toBe(false);
  });
});

describe('mergedReading', () => {
  const reading = { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 5990, amount: 59.9, description: 'Farmácia Exemplo', merchant: 'Farmácia Exemplo', cardLast4: '1234' };

  it('keeps everything the notification read and adds the bank data; same value, no warning', () => {
    const merged = mergedReading(reading, { pluggyTransactionId: 'l1', amountCents: 5990, date: '2026-12-08' });
    expect(merged).toEqual({ ...reading, bank: { pluggyTransactionId: 'l1', amountCents: 5990, date: '2026-12-08' } });
  });

  it('another value: the warning BANK_VALUE_DIFFERS', () => {
    const merged = mergedReading(reading, { pluggyTransactionId: 'l1', amountCents: 6140, date: '2026-12-08' });
    expect(merged).toMatchObject({ amountCents: 5990, warning: 'BANK_VALUE_DIFFERS', bank: { amountCents: 6140 } });
  });

  it('a notification of one installment is not another value', () => {
    const bank = { pluggyTransactionId: 'l1', amountCents: 30000, date: '2026-12-08', installments: 3, installmentAmountCents: 10000, billMonth: '2027-01' };
    expect(mergedReading({ ...reading, amountCents: 10000, amount: 100 }, bank)).not.toHaveProperty('warning');
    expect(mergedReading({ ...reading, amountCents: 30000, amount: 300 }, bank)).not.toHaveProperty('warning');
  });

  it('a warning the notification already had is kept', () => {
    const merged = mergedReading({ ...reading, warning: 'POSSIBLE_OWN_TRANSFER' }, { pluggyTransactionId: 'l1', amountCents: 6140, date: '2026-12-08' });
    expect(merged.warning).toBe('POSSIBLE_OWN_TRANSFER');
  });
});

describe('mergedIntoOf', () => {
  it('reads the capture a bank line was merged into, and null otherwise', () => {
    expect(mergedIntoOf({ kind: 'CARD_PURCHASE', mergedInto: 'n1' })).toBe('n1');
    expect(mergedIntoOf({ kind: 'CARD_PURCHASE' })).toBeNull();
    expect(mergedIntoOf(null)).toBeNull();
  });
});

describe('buildSuggestion of a notification that took the bank data', () => {
  const CARD = 'card-a';
  const rules = [{ package: 'com.nu.production', kind: 'CARD_PURCHASE', accountId: CARD }];
  const at = new Date('2026-12-08T18:05:00.000Z');
  const reading = { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 5990, amount: 59.9, description: 'Farmácia Exemplo', merchant: 'Farmácia Exemplo', cardLast4: '1234' };

  it('notification of R$ 59,90 and the bank of R$ 61,40: the value of the bank, the warning, and the place, time and card of the notification', () => {
    const parsed = mergedReading(reading, { pluggyTransactionId: 'l1', amountCents: 6140, date: '2026-12-08' });
    const s = buildSuggestion({ package: 'com.nu.production', postedAt: at, parsed }, rules);
    expect(s).toMatchObject({ amount: 61.4, warning: 'BANK_VALUE_DIFFERS', description: 'Farmácia Exemplo', date: at.toISOString(), cardLast4: '1234', accountId: CARD });
  });

  it('installments and the bill come from the bank', () => {
    const parsed = mergedReading({ ...reading, amountCents: 30000, amount: 300 }, {
      pluggyTransactionId: 'l1', amountCents: 30000, date: '2026-12-08', installments: 3, installmentAmountCents: 10000, billMonth: '2027-03',
    });
    const cards = new Map([[CARD, { closingDay: 2, dueDay: 9 }]]);
    const s = buildSuggestion({ package: 'com.nu.production', postedAt: at, parsed }, rules, [], undefined, cards);
    expect(s).toMatchObject({ amount: 300, installments: 3, installmentAmount: 100, bankInvoiceMonth: '2027-03' });
  });

  it('bank data of the wrong shape is ignored: the notification alone', () => {
    const s = buildSuggestion({ package: 'com.nu.production', postedAt: at, parsed: { ...reading, bank: { amountCents: 'x' } } }, rules);
    expect(s).toMatchObject({ amount: 59.9, installments: null });
  });
});

describe('bankLineToReference', () => {
  it('the bank line a confirm references: of a bank draft, or of the bank data a notification took when posted', () => {
    expect(bankLineToReference({ package: 'open-finance', parsed: { pluggyTransactionId: 'l0' } })).toBe('l0');
    expect(bankLineToReference({ package: 'com.nu.production', parsed: { bank: { pluggyTransactionId: 'l1', amountCents: 5990, date: '2026-12-08' } } })).toBe('l1');
    expect(bankLineToReference({ package: 'com.nu.production', parsed: { bank: { pluggyTransactionId: 'l1', amountCents: 5990, date: '2026-12-08', pending: true } } })).toBeNull();
    expect(bankLineToReference({ package: 'com.nu.production', parsed: { pluggyTransactionId: 'l2' } })).toBeNull();
  });
});
