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

// P38 L2: the same day, a similar description and another amount is a "possible pair" the user decides on, never a new
// purchase beside the one already there. Invented stores and amounts only.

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

let seq = 0;
function row(description: string, amount: number, date: string, extra: Partial<StoredCardRow> = {}): StoredCardRow {
  seq += 1;
  return {
    id: `row-${seq}`,
    description,
    amount,
    type: 'EXPENSE',
    date,
    sourceRef: null,
    notes: null,
    paid: true,
    installmentId: null,
    installmentNumber: null,
    totalInstallments: null,
    ...extra,
  };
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

describe('reconcile: same day, similar description, another amount (possible pair)', () => {
  it('offers Mercado 385 against the Mercado 420 already on the card as a possible pair of difference 35, unselected', () => {
    const stored = row('Mercado Beta', 420, '2026-12-02');
    const mercado = line('m1', 'Mercado Beta', -385, '2026-12-02');

    const result = run([mercado], { legacy: [stored] });

    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]).toMatchObject({
      kind: 'enrich-near',
      reason: 'value-differs',
      defaultSelected: false,
      ambiguous: false,
      differenceCents: -3500,
    });
    expect(result.proposals[0]!.target?.id).toBe(stored.id);
    expect(result.proposals.some((p) => p.kind === 'create')).toBe(false);
  });

  it('pairs a month-sheet row of the same day too', () => {
    const stored = row('Mercado Beta', 420, '2026-12-02', { sourceRef: 'maxfin:2026-12:credit:3' });

    const result = run([line('m1', 'Mercado Beta', -385, '2026-12-02')], { sheetRows: [stored] });

    expect(result.proposals).toMatchObject([{ kind: 'enrich-near', reason: 'value-differs', defaultSelected: false, differenceCents: -3500 }]);
  });

  it('works when the bank charged more than the app holds (positive difference)', () => {
    const result = run([line('m1', 'Padaria Delta', -61.5, '2026-12-05')], { legacy: [row('Padaria Delta', 50, '2026-12-05')] });

    expect(result.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', differenceCents: 1150 });
  });

  it('does not pair another day, a description with nothing in common, or the other type', () => {
    expect(run([line('a', 'Mercado Beta', -385, '2026-12-03')], { legacy: [row('Mercado Beta', 420, '2026-12-02')] }).proposals[0]!.kind).toBe('create');
    expect(run([line('b', 'Mercado Beta', -385, '2026-12-02')], { legacy: [row('Farmacia Gama', 420, '2026-12-02')] }).proposals[0]!.kind).toBe('create');
    expect(run([line('c', 'Estorno Mercado Beta', 385, '2026-12-02')], { legacy: [row('Mercado Beta', 420, '2026-12-02')] }).proposals[0]!.kind).not.toBe('enrich-near');
  });

  it('leaves a difference of a few cents to the near-amount step and an equal amount to the exact one', () => {
    const near = run([line('a', 'Mercado Beta', -419.97, '2026-12-02')], { legacy: [row('Mercado Beta', 420, '2026-12-02')] });
    expect(near.proposals[0]!.reason).not.toBe('value-differs');
    const exact = run([line('b', 'Mercado Beta', -420, '2026-12-02')], { legacy: [row('Mercado Beta', 420, '2026-12-02')] });
    expect(exact.lines[0]!.status).toBe('reconciled');
    expect(exact.proposals).toEqual([]);
  });

  it('never takes a row an exact match already took, and uses each row once', () => {
    const stored = row('Mercado Beta', 420, '2026-12-02');
    const result = run([line('a', 'Mercado Beta', -420, '2026-12-02'), line('b', 'Mercado Beta', -385, '2026-12-02')], { legacy: [stored] });

    expect(result.lines[0]!.status).toBe('reconciled');
    expect(result.proposals).toMatchObject([{ kind: 'create' }]);
  });

  it('flags it ambiguous when two rows could be the same purchase, and takes the closest amount', () => {
    const near = row('Mercado Beta', 390, '2026-12-02');
    const far = row('Mercado Beta', 500, '2026-12-02');

    const result = run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [far, near] });

    expect(result.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', ambiguous: true, defaultSelected: false });
    expect(result.proposals[0]!.target?.id).toBe(near.id);
  });

  it('does not take a row that is a recorded invoice payment or already tied to a statement line', () => {
    const tied = row('Mercado Beta', 420, '2026-12-02');
    const result = run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [tied], linkedTransactionIds: new Set([tied.id]) });

    expect(result.proposals[0]!.kind).toBe('create');
  });
});
