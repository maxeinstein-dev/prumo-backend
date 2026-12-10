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
    const result = run([line('m1', 'Padaria Delta', -54.5, '2026-12-05')], { legacy: [row('Padaria Delta', 50, '2026-12-05')] });

    expect(result.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', differenceCents: 450 });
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
    const far = row('Mercado Beta', 410, '2026-12-02');

    const result = run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [far, near] });

    expect(result.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', ambiguous: true, defaultSelected: false });
    expect(result.proposals[0]!.target?.id).toBe(near.id);
  });

  it('does not take a row that is a recorded invoice payment or already tied to a statement line', () => {
    const tied = row('Mercado Beta', 420, '2026-12-02');
    const result = run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [tied], linkedTransactionIds: new Set([tied.id]) });

    expect(result.proposals[0]!.kind).toBe('create');
  });

  it('does not pair amounts that are nowhere near each other (12,00 against 900,00), but pairs 385 with 420', () => {
    const far = run([line('a', 'Mercado Beta', -12, '2026-12-02')], { legacy: [row('Mercado Beta', 900, '2026-12-02')] });
    expect(far.proposals[0]!.kind).toBe('create');
    const near = run([line('b', 'Mercado Beta', -385, '2026-12-02')], { legacy: [row('Mercado Beta', 420, '2026-12-02')] });
    expect(near.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs' });
  });

  it('keeps a split, installment or recurrence row as a possible pair but says why the amount cannot be updated', () => {
    const cases: Array<[string, Partial<StoredCardRow>]> = [
      ['split', { updateBlock: { kind: 'split', people: ['Fulana'] }, mergeBlocked: true }],
      ['installment', { updateBlock: { kind: 'installment', people: [] }, installmentId: 'plan-1', installmentNumber: 2, totalInstallments: 5 }],
      ['recurrence', { updateBlock: { kind: 'recurrence', people: [] }, mergeBlocked: true, recurringTransactionId: 'rec-1' }],
    ];
    for (const [kind, extra] of cases) {
      const result = run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [row('Mercado Beta', 420, '2026-12-02', extra)] });
      expect(result.proposals[0], kind).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', updateBlocked: { kind } });
    }
    const free = run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [row('Mercado Beta', 420, '2026-12-02')] });
    expect(free.proposals[0]!.updateBlocked).toBeNull();
  });

  it('never offers a recorded invoice payment (a marker row) as a pair', () => {
    const marker = row('Mercado Beta', 420, '2026-12-02', { mergeBlocked: true });
    expect(run([line('a', 'Mercado Beta', -385, '2026-12-02')], { legacy: [marker] }).proposals[0]!.kind).toBe('create');
  });
});

describe('reconcile: a third person\'s purchase paid in advance (pairing rules)', () => {
  it('pairs by the smallest distance in days, not by file order: of two purchases of 50, the one closest to the payment', () => {
    const early = line('a', 'Loja Gama', -50, '2026-12-01');
    const late = line('b', 'Loja Delta', -50, '2026-12-09');
    const pay = line('p', 'Pagamento recebido', 50, '2026-12-10');
    const main = line('m', 'Pagamento recebido', 500, '2026-12-03');

    const result = run([early, late, pay, main], { paymentReference: 500 });

    const byRef = (ref: string) => result.proposals.find((p) => p.refs.includes(ref))!;
    expect(byRef(late.ref)).toMatchObject({ defaultSelected: false, reason: 'third-party-paid' });
    expect(byRef(early.ref)).toMatchObject({ defaultSelected: true, reason: null });
    expect(byRef(pay.ref)).toMatchObject({ defaultSelected: false, reason: 'third-party-paid' });
  });

  it('does not pair a payment that already has another reason (the main payment could not be told apart)', () => {
    const a = line('a', 'Pagamento recebido', 50, '2026-12-03');
    const b = line('b', 'Pagamento recebido', 50, '2026-12-10');
    const purchase = line('c', 'Loja Gama', -50, '2026-12-09');

    const result = run([a, b, purchase]);

    expect(result.proposals.filter((p) => p.kind === 'advance-payment').every((p) => p.reason === 'payment-ambiguous')).toBe(true);
    expect(result.proposals.find((p) => p.refs.includes(purchase.ref))).toMatchObject({ kind: 'create', defaultSelected: true, reason: null });
  });
});

describe('reconcile: a consumed future with the bank day before the window, and the partner of a third-party pair', () => {
  it('keeps the future inside the window: the result date is the stored one and the bank day is in the notes', () => {
    const future = row('Curso Alfa 4/10', 100, '2026-11-15', { sourceRef: 'ofx:abc:0a1b2c3d:f1', installmentId: 'ofx:abc', installmentNumber: 4, totalInstallments: 10 });
    const result = run([line('abc', 'Curso Alfa - Parcela 4/10', -100, '2026-08-15')], { futures: [future], window: { start: '2026-11-02', end: '2026-12-02' } });

    const proposal = result.proposals[0]!;
    expect(proposal.kind).toBe('consume-future');
    expect(proposal.result).toMatchObject({ date: '2026-11-15' });
    expect(proposal.result!.notesAppend).toContain('2026-08-15');
  });

  it('names the partner group on both halves of a third-party pair', () => {
    const buy = line('a', 'Loja Gama', -50, '2026-12-09');
    const pay = line('p', 'Pagamento recebido', 50, '2026-12-10');
    const main = line('m', 'Pagamento recebido', 500, '2026-12-03');
    const result = run([buy, pay, main], { paymentReference: 500 });
    const create = result.proposals.find((p) => p.kind === 'create')!;
    const advance = result.proposals.find((p) => p.kind === 'advance-payment')!;
    expect(create.partnerGroup).toBe(advance.group);
    expect(advance.partnerGroup).toBe(create.group);
  });
});

describe('reconcile: the bank day of an installment says which purchase and which invoice it is (P38)', () => {
  const WINDOW = { start: '2026-10-02', end: '2026-11-02' }; // the invoice of November (closing 2)
  const base = { window: WINDOW, closingDay: 2 };
  const inst = (fitid: string, memo: string, amount: number, date: string) => line(fitid, memo, -amount, date);

  it('3/10 dated 15/08 belongs to the invoice of November: a statement of November takes it, ticked', () => {
    const result = run([inst('a', 'Curso Alfa - Parcela 3/10', 100, '2026-08-15')], base);
    expect(result.proposals[0]).toMatchObject({ kind: 'create', defaultSelected: true, reason: null });
  });

  it('3/10 dated 15/08 in a statement of December (window 02/11..01/12) is not that invoice: held back with its own reason', () => {
    const result = run([inst('a', 'Curso Alfa - Parcela 3/10', 100, '2026-08-15')], { window: { start: '2026-11-02', end: '2026-12-02' }, closingDay: 2 });
    expect(result.proposals[0]).toMatchObject({ kind: 'create', defaultSelected: false, reason: 'installment-invoice-differs' });
    expect(result.proposals[0]!.expectedInvoice).toBe('2026-11');
  });

  it('a date inside the window is the statement\'s own day (the issuer dates NN>1 on the closing day): no check', () => {
    const result = run([inst('a', 'Curso Alfa - Parcela 3/10', 100, '2026-10-05')], base);
    expect(result.proposals[0]).toMatchObject({ defaultSelected: true, reason: null });
  });

  it('a stored future whose series began on another day than the line\'s purchase day is not consumed: a different purchase, held with a warning reason', () => {
    const future = row('Curso Alfa - Parcela 3/10', 100, '2026-11-15', { sourceRef: 'ofx:zzz:0a1b2c3d:f2', installmentId: 'ofx:zzz', installmentNumber: 3, totalInstallments: 10 });
    const result = run([inst('a', 'Curso Alfa - Parcela 3/10', 100, '2026-08-15')], { ...base, futures: [future], seriesOrigin: new Map([['ofx:zzz', '2026-05-20']]) });
    expect(result.proposals.map((p) => p.kind)).toEqual(['create']);
    expect(result.proposals[0]).toMatchObject({ defaultSelected: false, reason: 'installment-series-differs' });
    expect(result.proposals[0]!.counterpart?.id).toBe(future.id);
  });

  it('the same series (origin within a few days) is consumed as before, and an unknown origin is accepted', () => {
    const future = row('Curso Alfa - Parcela 3/10', 100, '2026-11-15', { sourceRef: 'ofx:zzz:0a1b2c3d:f2', installmentId: 'ofx:zzz', installmentNumber: 3, totalInstallments: 10 });
    const near = run([inst('a', 'Curso Alfa - Parcela 3/10', 100, '2026-08-15')], { ...base, futures: [future], seriesOrigin: new Map([['ofx:zzz', '2026-08-17']]) });
    expect(near.proposals[0]!.kind).toBe('consume-future');
    const unknown = run([inst('a', 'Curso Alfa - Parcela 3/10', 100, '2026-08-15')], { ...base, futures: [future] });
    expect(unknown.proposals[0]!.kind).toBe('consume-future');
  });

  it('two purchases of the same value and total: each line takes the series of its own purchase day', () => {
    const f1 = row('Curso A - Parcela 3/10', 100, '2026-11-15', { sourceRef: 'ofx:s1:0a1b2c3d:f2', installmentId: 'ofx:s1', installmentNumber: 3, totalInstallments: 10 });
    const f2 = row('Curso B - Parcela 3/10', 100, '2026-11-20', { sourceRef: 'ofx:s2:0a1b2c3d:f2', installmentId: 'ofx:s2', installmentNumber: 3, totalInstallments: 10 });
    const result = run(
      [inst('x', 'Loja X - Parcela 3/10', 100, '2026-08-20')],
      { ...base, futures: [f1, f2], seriesOrigin: new Map([['ofx:s1', '2026-08-02'], ['ofx:s2', '2026-08-20']]) },
    );
    expect(result.proposals[0]).toMatchObject({ kind: 'consume-future' });
    expect(result.proposals[0]!.target?.id).toBe(f2.id);
  });
});
