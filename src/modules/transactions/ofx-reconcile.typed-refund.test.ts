import { describe, expect, it } from 'vitest';

import { reconcileCardOfx, type ReconcileInput, type StoredCardRow, type TypedRefund } from './ofx-reconcile.js';
import {
  cardOfxLineType,
  cardOfxRef,
  classifyCardOfxLine,
  installmentFromMemo,
  merchantFromMemo,
  type CardOfxStatementLine,
} from './parsers/ofx-card.parser.js';

// P50 16: a refund typed by hand and linked to its purchase takes the refund line of the statement; a line the bank lists
// again under the same FITID on another day takes the row that already holds it. Invented stores and amounts only.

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

const typed = (id: string, amount: number, date: string, purchase = 'Streaming Ficticio'): TypedRefund => ({
  row: row(id, 'Devolveram a assinatura', amount, date, { type: 'INCOME' }),
  purchase,
});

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
    window: { start: '2026-09-02', end: '2026-10-02' },
    ...partial,
  });
}

const of = (result: ReturnType<typeof run>, l: CardOfxStatementLine) => result.proposals.find((p) => p.refs.includes(l.ref))!;

describe('reconcile: a refund typed by hand (P50 16)', () => {
  const credit = line('e1', 'Estorno de "Streaming Ficticio"', 39.9, '2026-09-10');

  it('the refund line takes the refund linked to a purchase of that name, on any day of the invoice, and proposes the bank day', () => {
    const refund = typed('r1', 39.9, '2026-09-28');

    const result = run([credit], { typedRefunds: [refund], legacy: [refund.row] });

    expect(result.proposals).toHaveLength(1);
    expect(of(result, credit)).toMatchObject({ kind: 'enrich-exact', defaultSelected: true, ambiguous: false, reason: null, target: { id: 'r1' } });
    // The user's own description stays; the bank's text goes to the notes.
    expect(of(result, credit).result).toEqual({ date: '2026-09-10', description: 'Devolveram a assinatura', notesAppend: `Banco: ${credit.memo}` });
  });

  it('it wins over the reversal pair of the same file: the purchase is left alone', () => {
    const bought = line('c1', 'Streaming Ficticio', -39.9, '2026-09-05');
    const result = run([bought, credit], { typedRefunds: [typed('r1', 39.9, '2026-09-28')] });
    expect(of(result, credit)).toMatchObject({ kind: 'enrich-exact', target: { id: 'r1' } });
    expect(of(result, bought)).toMatchObject({ kind: 'create' });
  });

  it('two equal refunds, or two equal lines, never pair by themselves', () => {
    const twoRows = run([credit], { typedRefunds: [typed('r1', 39.9, '2026-09-12'), typed('r2', 39.9, '2026-09-28')] });
    expect(of(twoRows, credit)).toMatchObject({ kind: 'create', target: null });

    const again = line('e2', 'Estorno de "Streaming Ficticio"', 39.9, '2026-09-15');
    const twoLines = run([credit, again], { typedRefunds: [typed('r1', 39.9, '2026-09-12')] });
    expect(twoLines.proposals.map((p) => p.kind)).toEqual(['create', 'create']);
  });

  it('another amount, another store, a day outside the invoice or a refund already tied to a line: no pair', () => {
    const cases: Array<Partial<ReconcileInput>> = [
      { typedRefunds: [typed('r1', 39.8, '2026-09-28')] },
      { typedRefunds: [typed('r1', 39.9, '2026-09-28', 'Farmacia Gama')] },
      { typedRefunds: [typed('r1', 39.9, '2026-10-02')] },
      { typedRefunds: [typed('r1', 39.9, '2026-09-28')], linkedTransactionIds: new Set(['r1']) },
    ];
    for (const partial of cases) expect(of(run([credit], partial), credit)).toMatchObject({ kind: 'create', target: null });
  });
});

describe('reconcile: the same FITID on another day (P50 16)', () => {
  const vanished = (r: StoredCardRow, fitid: string) => ({ row: r, fitids: [fitid] });

  it('takes the row that already holds it, with the bank day proposed', () => {
    const moved = line('m1', 'Loja Tau - Parcela 1/3', -20, '2026-09-12');
    const old = row('old', 'Presente na Tau', 20, '2026-09-11', { installmentNumber: 1, totalInstallments: 3 });

    const result = run([moved], { vanished: [vanished(old, 'm1')], linkedTransactionIds: new Set(['old']) });

    expect(result.proposals).toHaveLength(1);
    expect(of(result, moved)).toMatchObject({ kind: 'enrich-exact', defaultSelected: true, reason: null, target: { id: 'old' }, result: { date: '2026-09-12', description: 'Presente na Tau' } });
  });

  it('a purchase and its refund with one FITID stay apart by their sign', () => {
    const bought = line('p1', 'Loja Mu', -55.2, '2026-09-09');
    const refund = line('p1', 'Estorno de "Loja Mu"', 55.2, '2026-09-14');
    const rows = [vanished(row('buy', 'Loja Mu', 55.2, '2026-09-08'), 'p1'), vanished(row('back', 'Estorno Loja Mu', 55.2, '2026-09-13', { type: 'INCOME' }), 'p1')];

    const both = run([bought, refund], { vanished: rows });
    expect(of(both, bought).target?.id).toBe('buy');
    expect(of(both, refund).target?.id).toBe('back');

    const onlyPurchase = run([bought, refund], { vanished: [rows[0]!] });
    expect(of(onlyPurchase, bought).target?.id).toBe('buy');
    expect(of(onlyPurchase, refund)).toMatchObject({ kind: 'create', target: null });
  });

  it('two rows of the same FITID, type and amount are left for the user', () => {
    const moved = line('m1', 'Loja Tau', -20, '2026-09-12');
    const result = run([moved], { vanished: [vanished(row('a', 'Loja Tau', 20, '2026-09-10'), 'm1'), vanished(row('b', 'Loja Tau', 20, '2026-09-11'), 'm1')] });
    expect(of(result, moved)).toMatchObject({ kind: 'create', reason: 'changed-in-statement', defaultSelected: false });
  });
});
