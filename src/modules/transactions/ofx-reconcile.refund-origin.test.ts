import { describe, expect, it } from 'vitest';

import { reconcileCardOfx, type ReconcileInput, type StoredCardRow } from './ofx-reconcile.js';
import {
  cardOfxLineType,
  cardOfxRef,
  classifyCardOfxLine,
  installmentFromMemo,
  merchantFromMemo,
  type CardOfxStatementLine,
} from './parsers/ofx-card.parser.js';

// P38 L2: a partial credit ("Estorno de ...") is tied to the purchase it comes from when there is one clear candidate;
// otherwise it stays a loose credit, as before. Invented stores and amounts only.

function line(fitid: string, memo: string, signed: number, date: string): CardOfxStatementLine {
  const kind = classifyCardOfxLine(memo, signed);
  return {
    ref: cardOfxRef(fitid, memo, signed, date, 1),
    fitid,
    date,
    amount: Math.abs(signed),
    type: cardOfxLineType(kind),
    kind,
    memo,
    merchant: merchantFromMemo(memo),
    installment: installmentFromMemo(memo),
  };
}

function row(id: string, description: string, amount: number, date: string, extra: Partial<StoredCardRow> = {}): StoredCardRow {
  return { id, description, amount, type: 'EXPENSE', date, sourceRef: null, notes: null, paid: true, installmentId: null, installmentNumber: null, totalInstallments: null, ...extra };
}

function run(lines: CardOfxStatementLine[], partial: Partial<ReconcileInput> = {}) {
  return reconcileCardOfx({
    lines,
    sheetRows: [],
    futures: [],
    legacy: [],
    knownRefs: new Map(),
    linkedTransactionIds: new Set(),
    planNumbers: new Map(),
    paymentReference: null,
    ...partial,
  });
}

const creditOf = (result: ReturnType<typeof run>, ref: string) => result.proposals.find((p) => p.kind === 'create' && p.refs.includes(ref))!;

describe('reconcile: a partial credit ties to the purchase it comes from', () => {
  it('ties "Estorno de Loja Mu" of 30,00 to the Loja Mu purchase of 149,90 in the same file', () => {
    const purchase = line('mu', 'Loja Mu', -149.9, '2026-12-03');
    const credit = line('mu-c', 'Estorno de "Loja Mu" (Loja Mu)', 30, '2026-12-10');

    const result = run([purchase, credit]);

    expect(creditOf(result, credit.ref).origin).toEqual({
      source: 'file',
      description: 'Loja Mu',
      amount: 149.9,
      date: '2026-12-03',
      transactionId: null,
      ref: purchase.ref,
      categoryName: null,
    });
    expect(creditOf(result, purchase.ref).origin).toBeNull();
  });

  it('ties it to a card row (month sheet or typed by hand) of a purchase of an earlier statement', () => {
    const credit = line('c1', 'Estorno de "Padaria Delta"', 17.35, '2026-12-10');

    const bySheet = run([credit], { sheetRows: [row('s1', 'Padaria Delta', 80, '2026-12-01', { sourceRef: 'maxfin:2026-12:credit:1', categoryName: 'RESTAURANT' })] });
    expect(creditOf(bySheet, credit.ref).origin).toMatchObject({ source: 'card', transactionId: 's1', description: 'Padaria Delta', amount: 80, categoryName: 'RESTAURANT', ref: null });

    const byHand = run([credit], { legacy: [row('l1', 'Padaria Delta', 80, '2026-11-20', { categoryName: 'RESTAURANT' })] });
    expect(creditOf(byHand, credit.ref).origin).toMatchObject({ source: 'card', transactionId: 'l1' });
  });

  it('leaves it loose when two purchases could be the origin, when none is larger, or when the names differ', () => {
    const credit = line('c1', 'Estorno de "Loja Mu"', 30, '2026-12-10');
    const two = run([line('a', 'Loja Mu', -149.9, '2026-12-03'), line('b', 'Loja Mu', -60, '2026-12-05'), credit]);
    expect(creditOf(two, credit.ref).origin).toBeNull();

    const smaller = run([line('a', 'Loja Mu', -20, '2026-12-03'), credit]);
    expect(creditOf(smaller, credit.ref).origin).toBeNull();

    const other = run([line('a', 'Farmacia Gama', -149.9, '2026-12-03'), credit]);
    expect(creditOf(other, credit.ref).origin).toBeNull();
  });

  it('two larger purchases of the store: the one with the FITID of the credit is the origin (P50 19)', () => {
    const credit = line('b', 'Estorno de compra (Lojaficticia)', 30, '2026-12-10');
    const own = line('b', 'Lojaficticia.Com', -60, '2026-12-05');
    const other = line('a', 'Lojaficticia.Com', -60, '2026-12-03');
    const result = run([other, own, credit], { knownRefs: new Map([[other.ref, 'ta'], [own.ref, 'tb']]), linkedTransactionIds: new Set(['ta', 'tb']) });
    expect(creditOf(result, credit.ref).origin).toMatchObject({ source: 'file', ref: own.ref });
  });

  it('does not touch a full refund (the reversal step owns it) and never ties a purchase', () => {
    const purchase = line('mu', 'Loja Mu', -149.9, '2026-12-03');
    const full = line('mu-c', 'Estorno de "Loja Mu"', 149.9, '2026-12-10');

    const result = run([purchase, full]);

    expect(result.proposals.map((p) => p.kind)).toEqual(['reversal']);
  });

  it('keeps an origin that is a purchase after the credit out (a credit comes after its purchase)', () => {
    const result = run([line('a', 'Loja Mu', -149.9, '2026-12-20'), line('c', 'Estorno de "Loja Mu"', 30, '2026-12-10')]);

    expect(result.proposals.find((p) => p.kind === 'create' && p.refs[0] === line('c', 'Estorno de "Loja Mu"', 30, '2026-12-10').ref)!.origin).toBeNull();
  });

  it('counts the purchase once: a card row already tied to the purchase line of the file is not a second candidate', () => {
    const purchase = line('mu', 'Loja Mu', -149.9, '2026-12-03');
    const credit = line('mu-c', 'Estorno de "Loja Mu"', 30, '2026-12-10');
    const stored = row('t-mu', 'Loja Mu', 149.9, '2026-12-03', { sourceRef: purchase.ref });

    // Reimport: the purchase line is reconciled by its ref with the row that stands for it.
    const reimport = run([purchase, credit], { knownRefs: new Map([[purchase.ref, 't-mu']]), refundOriginRows: [stored], linkedTransactionIds: new Set(['t-mu']) });

    expect(creditOf(reimport, credit.ref).origin).toMatchObject({ source: 'file', ref: purchase.ref });
  });

  it('counts the purchase once when the line is matched to a sheet row by a proposal', () => {
    const purchase = line('mu', 'Loja Mu', -149.9, '2026-12-01');
    const credit = line('mu-c', 'Estorno de "Loja Mu"', 30, '2026-12-10');
    const sheet = row('s-mu', 'Loja Mu', 149.9, '2026-12-01', { sourceRef: 'maxfin:2026-12:credit:1' });

    const result = run([purchase, credit], { sheetRows: [sheet], refundOriginRows: [sheet] });

    expect(result.proposals.find((p) => p.kind === 'enrich-exact')).toBeTruthy();
    expect(creditOf(result, credit.ref).origin).toMatchObject({ source: 'file', ref: purchase.ref });
  });

  it('does not tie a credit to a card row dated after it (02/12 credit, 20/12 purchase)', () => {
    const credit = line('c1', 'Estorno de "Padaria Delta"', 12, '2026-12-02');
    const later = row('l1', 'Padaria Delta', 80, '2026-12-20');

    expect(creditOf(run([credit], { legacy: [later] }), credit.ref).origin).toBeNull();
    expect(creditOf(run([credit], { legacy: [row('l2', 'Padaria Delta', 80, '2026-12-02')] }), credit.ref).origin).toMatchObject({ transactionId: 'l2' });
  });
});

describe('reconcile: the category of a partial credit tied to a purchase line already on the card', () => {
  it('uses the category of the card row that stands for that purchase line', () => {
    const purchase = line('mu', 'Loja Mu', -149.9, '2026-12-03');
    const credit = line('mu-c', 'Estorno de "Loja Mu"', 30, '2026-12-10');
    const stored = row('t-mu', 'Loja Mu', 149.9, '2026-12-03', { sourceRef: purchase.ref, categoryName: 'GROCERIES' });

    const reimport = run([purchase, credit], { knownRefs: new Map([[purchase.ref, 't-mu']]), refundOriginRows: [stored], linkedTransactionIds: new Set(['t-mu']) });
    expect(creditOf(reimport, credit.ref).origin).toMatchObject({ source: 'file', ref: purchase.ref, categoryName: 'GROCERIES' });

    const sheet = row('s-mu', 'Loja Mu', 149.9, '2026-12-01', { sourceRef: 'maxfin:2026-12:credit:1', categoryName: 'ONLINE_SHOPPING' });
    const matched = run([line('mu2', 'Loja Mu', -149.9, '2026-12-01'), credit], { sheetRows: [sheet], refundOriginRows: [sheet] });
    expect(creditOf(matched, credit.ref).origin).toMatchObject({ source: 'file', categoryName: 'ONLINE_SHOPPING' });
  });
});
