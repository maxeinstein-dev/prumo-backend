import { describe, expect, it } from 'vitest';

import {
  balanceByMonth,
  buildLedger,
  computeBalance,
  countingMonth,
  type LedgerSettlementSource,
  type LedgerShareSource,
} from './balance.js';

// Invented amounts and ids only.

function share(id: string, over: Partial<LedgerShareSource> = {}): LedgerShareSource {
  return {
    id,
    date: '2026-10-01',
    createdAt: 1,
    description: `Compra ${id}`,
    direction: 'THEY_OWE_ME',
    amountCents: 1000,
    transactionId: `tx-${id}`,
    transactionAmountCents: 2000,
    note: null,
    source: 'manual',
    ...over,
  };
}

function settlement(id: string, over: Partial<LedgerSettlementSource> = {}): LedgerSettlementSource {
  return {
    id,
    date: '2026-10-01',
    createdAt: 1,
    description: 'Acerto',
    direction: 'RECEIVED',
    amountCents: 1000,
    transactionId: null,
    transactionAmountCents: null,
    note: null,
    ...over,
  };
}

describe('countingMonth', () => {
  const card = { type: 'CREDIT', closingDay: 20, dueDay: 27 };

  it('a card purchase counts in the month its invoice is due, whatever its reference month', () => {
    expect(countingMonth({ date: '2026-10-19', competenceMonth: '2026-01' }, card)).toBe('2026-10');
    expect(countingMonth({ date: '2026-10-20', competenceMonth: null }, card)).toBe('2026-11');
  });

  it('an invoice that closes at the end of a month is due in the next one', () => {
    const wrap = { type: 'CREDIT', closingDay: 25, dueDay: 5 };
    expect(countingMonth({ date: '2026-11-24', competenceMonth: null }, wrap)).toBe('2026-12');
    expect(countingMonth({ date: '2026-11-25', competenceMonth: null }, wrap)).toBe('2027-01');
  });

  it('derives the closing day from the due day when the card has only the due day', () => {
    // Due on the 3rd closes on the 26th of the month before
    const dueOnly = { type: 'CREDIT', closingDay: null, dueDay: 3 };
    expect(countingMonth({ date: '2026-10-25', competenceMonth: null }, dueOnly)).toBe('2026-11');
    expect(countingMonth({ date: '2026-10-26', competenceMonth: null }, dueOnly)).toBe('2026-12');
  });

  it('a card with no days follows the calendar month', () => {
    expect(countingMonth({ date: '2026-10-31', competenceMonth: null }, { type: 'CREDIT', closingDay: null, dueDay: null })).toBe('2026-10');
  });

  it('anything else counts in the reference month, or in the month of the date without one', () => {
    const checking = { type: 'CHECKING', closingDay: null, dueDay: null };
    expect(countingMonth({ date: '2026-10-31', competenceMonth: '2026-11' }, checking)).toBe('2026-11');
    expect(countingMonth({ date: '2026-10-31', competenceMonth: null }, checking)).toBe('2026-10');
    expect(countingMonth({ date: '2026-10-31', competenceMonth: '2026-12' }, null)).toBe('2026-12');
  });
});

describe('balanceByMonth', () => {
  it('splits at the end of the month, and the two parts add up to the whole balance', () => {
    const shares = [
      { direction: 'THEY_OWE_ME' as const, amountCents: 1001, month: '2026-10' },
      { direction: 'THEY_OWE_ME' as const, amountCents: 1000, month: '2026-11' },
      { direction: 'I_OWE_THEM' as const, amountCents: 300, month: '2026-12' },
    ];
    const settlements = [{ direction: 'RECEIVED' as const, amountCents: 200, month: '2026-10' }];
    const split = balanceByMonth(shares, settlements, '2026-10');
    expect(split.upToMonth).toEqual({ owedToMe: 1001, iOwe: 0, received: 200, paid: 0, balance: 801, openShares: 1 });
    expect(split.future).toBe(700);
    expect(split.upToMonth.balance + split.future).toBe(computeBalance(shares, settlements).balance);
  });
});

describe('computeBalance', () => {
  it('is zero without history', () => {
    expect(computeBalance([], [])).toEqual({ owedToMe: 0, iOwe: 0, received: 0, paid: 0, balance: 0, openShares: 0 });
  });

  it('adds shares they owe me and settlements I paid, subtracts shares I owe and settlements I received', () => {
    const result = computeBalance(
      [
        { direction: 'THEY_OWE_ME', amountCents: 5000 },
        { direction: 'THEY_OWE_ME', amountCents: 2550 },
        { direction: 'I_OWE_THEM', amountCents: 1200 },
      ],
      [
        { direction: 'RECEIVED', amountCents: 3000 },
        { direction: 'PAID', amountCents: 400 },
      ],
    );
    expect(result).toEqual({
      owedToMe: 7550,
      iOwe: 1200,
      received: 3000,
      paid: 400,
      balance: 7550 - 1200 - 3000 + 400,
      openShares: 3,
    });
  });

  it('goes negative when I owe more than they owe me (they are ahead)', () => {
    expect(computeBalance([{ direction: 'I_OWE_THEM', amountCents: 800 }], []).balance).toBe(-800);
    expect(computeBalance([{ direction: 'THEY_OWE_ME', amountCents: 800 }], [{ direction: 'RECEIVED', amountCents: 1000 }]).balance).toBe(-200);
  });
});

describe('buildLedger', () => {
  it('signs each row from my side: > 0 raises what they owe me', () => {
    const rows = buildLedger(
      [share('a', { direction: 'THEY_OWE_ME', amountCents: 5000 }), share('b', { direction: 'I_OWE_THEM', amountCents: 700, date: '2026-10-02' })],
      [
        settlement('c', { direction: 'RECEIVED', amountCents: 1000, date: '2026-10-03' }),
        settlement('d', { direction: 'PAID', amountCents: 300, date: '2026-10-04' }),
      ],
    );
    expect(rows.map((r) => [r.id, r.signedCents])).toEqual([
      ['a', 5000],
      ['b', -700],
      ['c', -1000],
      ['d', 300],
    ]);
  });

  it('computes the running balance in chronological order over the whole history', () => {
    const rows = buildLedger(
      [share('a', { amountCents: 5000, date: '2026-10-01' }), share('b', { amountCents: 2000, date: '2026-10-05' })],
      [settlement('c', { amountCents: 4000, date: '2026-10-03' })],
    );
    expect(rows.map((r) => [r.id, r.balanceAfterCents])).toEqual([
      ['a', 5000],
      ['c', 1000],
      ['b', 3000],
    ]);
    // the last balance equals computeBalance
    expect(rows[rows.length - 1]!.balanceAfterCents).toBe(
      computeBalance(
        [{ direction: 'THEY_OWE_ME', amountCents: 5000 }, { direction: 'THEY_OWE_ME', amountCents: 2000 }],
        [{ direction: 'RECEIVED', amountCents: 4000 }],
      ).balance,
    );
  });

  it('orders by day, then creation time, then id, whatever the input order', () => {
    const rows = buildLedger(
      [
        share('z', { date: '2026-10-01', createdAt: 5 }),
        share('b', { date: '2026-10-01', createdAt: 9 }),
        share('a', { date: '2026-10-01', createdAt: 9 }),
        share('early', { date: '2026-09-30', createdAt: 99 }),
      ],
      [settlement('s', { date: '2026-10-01', createdAt: 7 })],
    );
    expect(rows.map((r) => r.id)).toEqual(['early', 'z', 's', 'a', 'b']);
  });

  it('is stable: the same rows in any order give the same ledger', () => {
    const shares = [share('a', { createdAt: 3 }), share('b', { createdAt: 3, date: '2026-10-02' }), share('c', { createdAt: 1, date: '2026-10-02' })];
    const settlements = [settlement('d', { createdAt: 2, date: '2026-10-02' })];
    const forward = buildLedger(shares, settlements).map((r) => r.id);
    const backward = buildLedger([...shares].reverse(), [...settlements].reverse()).map((r) => r.id);
    expect(backward).toEqual(forward);
  });

  it('carries the transaction link, note and source, with null source for settlements', () => {
    const rows = buildLedger(
      [share('a', { note: 'jantar', source: 'import' })],
      [settlement('s', { transactionId: 'tx-9', transactionAmountCents: 4000, note: 'pix' })],
    );
    const s = rows.find((r) => r.id === 's')!;
    const a = rows.find((r) => r.id === 'a')!;
    expect(a).toMatchObject({ kind: 'share', transactionId: 'tx-a', transactionAmountCents: 2000, note: 'jantar', source: 'import' });
    expect(s).toMatchObject({ kind: 'settlement', transactionId: 'tx-9', transactionAmountCents: 4000, note: 'pix', source: null });
  });
});
