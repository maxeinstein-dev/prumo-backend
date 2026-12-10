import { describe, expect, it } from 'vitest';

import { computeClosing } from './card-ofx-closing.js';
import { reconcileCardOfx, toCents, type ReconcileInput, type StoredCardRow } from './ofx-reconcile.js';
import {
  cardOfxLineType,
  cardOfxRef,
  classifyCardOfxLine,
  installmentFromMemo,
  merchantFromMemo,
  type CardOfxStatementLine,
} from './parsers/ofx-card.parser.js';

const PERIOD = { start: '2026-02-01', end: '2026-03-01' };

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
    id: `r${seq}`,
    description,
    amount,
    type: 'EXPENSE',
    date,
    sourceRef: `maxfin:2026-03:credit:${seq}`,
    notes: null,
    paid: true,
    installmentId: null,
    installmentNumber: null,
    totalInstallments: null,
    ...extra,
  };
}

function closing(lines: CardOfxStatementLine[], sheetRows: StoredCardRow[], stored: StoredCardRow[] = sheetRows, endInclusive = false, extra: Partial<ReconcileInput> = {}) {
  const input: ReconcileInput = {
    lines,
    sheetRows,
    futures: [],
    legacy: [],
    knownRefs: new Map(),
    linkedTransactionIds: new Set(),
    planNumbers: new Map(),
    paymentReference: null,
    ...extra,
  };
  const result = reconcileCardOfx(input);
  const ofxTotalCents = lines
    .filter((l) => l.kind !== 'payment')
    .reduce((total, l) => total + (l.type === 'EXPENSE' ? toCents(l.amount) : -toCents(l.amount)), 0);
  return computeClosing({ period: PERIOD, endInclusive, ofxTotalCents, lines, result, stored });
}

describe('computeClosing', () => {
  it('closes at zero when every line is matched to a row inside the period', () => {
    const rows = [row('Mercado', 100, '2026-02-01'), row('Posto', 50, '2026-02-01')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), line('b', 'Posto Y', -50, '2026-02-12')];

    const result = closing(lines, rows);

    expect(result).toMatchObject({ ofxTotal: 150, recordedTotal: 150, delta: 0, explained: true });
    expect(result.components).toMatchObject({ uncreated: 0, heldMatches: 0, sheetOnlyInPeriod: 0, foreignInPeriod: 0, residual: 0 });
  });

  it('explains a new purchase held back and a sheet row without a bank line inside the period', () => {
    const rows = [row('Mercado', 100, '2026-02-01'), row('Sem par', 30, '2026-02-01')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), line('b', 'Livraria', -40, '2026-02-12')];

    const result = closing(lines, rows);

    // The bank charged 140; the card will hold 130 (100 + the leftover sheet row): +40 held back, -30 extra.
    expect(result).toMatchObject({ ofxTotal: 140, recordedTotal: 130, delta: 10, explained: true });
    expect(result.components).toMatchObject({ uncreated: 40, sheetOnlyInPeriod: 30, residual: 0 });
  });

  it('counts a selected new purchase in the card total (nothing sheet-side is left over)', () => {
    const rows = [row('Mercado', 100, '2026-02-01')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), line('b', 'Livraria', -40, '2026-02-12')];

    const result = closing(lines, rows);

    expect(result).toMatchObject({ recordedTotal: 140, delta: 0, explained: true });
  });

  it('keeps a sheet row dated outside the period out of the card total and reports it apart', () => {
    const rows = [row('Mercado', 100, '2026-02-01'), row('Sem par', 30, '2026-03-02')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10')];

    const result = closing(lines, rows);

    expect(result.sheetOnlyOutsidePeriod).toBe(30);
    expect(result.components.sheetOnlyInPeriod).toBe(0);
    expect(result.recordedTotal).toBe(100);
  });

  it('counts a card row of another statement inside the period as foreign', () => {
    const rows = [row('Mercado', 100, '2026-02-01')];
    const foreign = row('De outro mes', 25, '2026-02-20', { sourceRef: 'maxfin:2026-02:credit:9' });
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10')];

    const result = closing(lines, rows, [...rows, foreign]);

    expect(result).toMatchObject({ recordedTotal: 125, delta: -25, explained: true });
    expect(result.components.foreignInPeriod).toBe(25);
  });

  it('shows a merge at the bank amount, absorbed rows gone', () => {
    const rows = [row('Zorbyt - Item A', 36.86, '2026-02-01'), row('Zorbyt - Item B', 54.44, '2026-02-01')];
    const lines = [line('m', 'Zorbit Gama', -91.3, '2026-02-14')];

    const result = closing(lines, rows);

    expect(result).toMatchObject({ ofxTotal: 91.3, recordedTotal: 91.3, delta: 0, explained: true });
  });

  it('splits an amount difference (beyond the near-amount step) between a held new purchase and the sheet row that stands for it', () => {
    const rows = [row('Mercado', 100.5, '2026-02-01')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10')];

    const result = closing(lines, rows);

    expect(result.delta).toBe(-0.5);
    expect(result.components).toMatchObject({ uncreated: 100, sheetOnlyInPeriod: 100.5, residual: 0 });
    expect(result.explained).toBe(true);
  });

  it('names the lines dated outside the window apart when a matched row ends up outside it', () => {
    const rows = [row('Mercado', 100, '2026-02-01')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-03-10')];

    const result = closing(lines, rows);

    expect(result.recordedTotal).toBe(0);
    expect(result.delta).toBe(100);
    expect(result.components).toMatchObject({ outsideWindow: 100, residual: 0 });
  });

  it('leaves the closing day to the next statement unless the OFX lists lines on it', () => {
    const rows = [row('Mercado', 100, '2026-02-01')];
    const next = row('Da proxima fatura', 60, '2026-03-01', { sourceRef: 'maxfin:2026-04:credit:1' });
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10')];

    const exclusive = closing(lines, rows, [...rows, next]);
    const inclusive = closing(lines, rows, [...rows, next], true);

    expect(exclusive).toMatchObject({ recordedTotal: 100, endInclusive: false });
    expect(inclusive).toMatchObject({ recordedTotal: 160, endInclusive: true });
    expect(inclusive.components.foreignInPeriod).toBe(60);
  });

  it('explains the sheet credit that stands for an advance payment (not in the OFX total)', () => {
    const credit = row('Pagamento antecipado', 245.53, '2026-02-01', { type: 'INCOME' });
    const rows = [row('Mercado', 100, '2026-02-01'), credit];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), line('p', 'Pagamento recebido', 245.53, '2026-02-05'), line('q', 'Pagamento recebido', 900, '2026-02-06')];

    const result = closing(lines, rows);

    expect(result.components.advancePayments).toBe(-245.53);
    expect(result).toMatchObject({ ofxTotal: 100, recordedTotal: -145.53, delta: 245.53, explained: true });
  });

  it('explains an advance payment credit that is already reconciled with its payment line', () => {
    const credit = row('Pagamento antecipado', 245.53, '2026-02-01', { type: 'INCOME' });
    const rows = [row('Mercado', 100, '2026-02-01'), credit];
    const advance = line('p', 'Pagamento recebido', 245.53, '2026-02-05');
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), advance, line('q', 'Pagamento recebido', 900, '2026-02-06')];

    const result = closing(lines, rows, rows, false, { knownRefs: new Map([[advance.ref, credit.id]]), linkedTransactionIds: new Set([credit.id]) });

    expect(result.components.advancePayments).toBe(-245.53);
    expect(result).toMatchObject({ delta: 245.53, explained: true });
  });

  it('shows a near-amount match at the bank amount (the row adopts it)', () => {
    const rows = [row('Livraria', 100.03, '2026-02-01')];
    const lines = [line('a', 'Livraria Zeta', -100, '2026-02-10')];

    const result = closing(lines, rows);

    expect(result).toMatchObject({ ofxTotal: 100, recordedTotal: 100, delta: 0, explained: true });
  });
  it('counts an unpaired advance payment as recorded once its proposal is selected (and explains it)', () => {
    const rows = [row('Mercado', 100, '2026-02-01')];
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), line('p', 'Pagamento recebido', 40, '2026-02-12'), line('q', 'Pagamento recebido', 900, '2026-02-06')];

    const result = closing(lines, rows, rows, false, { paymentReference: 900 });

    expect(result.components.advancePayments).toBe(-40);
    expect(result).toMatchObject({ ofxTotal: 100, recordedTotal: 60, delta: 40, explained: true });
  });

  it('leaves a held-back advance payment out of the card total', () => {
    const rows = [row('Mercado', 100, '2026-02-01')];
    const credit = row('Pagamento', 40.03, '2026-02-01', { type: 'INCOME' });
    const lines = [line('a', 'Mercado Zeta', -100, '2026-02-10'), line('p', 'Pagamento recebido', 40, '2026-02-12'), line('q', 'Pagamento recebido', 900, '2026-02-06')];

    const result = closing(lines, [...rows, credit], [...rows, credit], false, { paymentReference: 900 });

    expect(result.components.advancePayments).toBe(0);
    expect(result.explained).toBe(true);
  });
});

describe('computeClosing: a possible pair with another value is not an explanation', () => {
  it('does not call the difference explained while a possible pair (same day, another value) is unresolved', () => {
    const stored = row('Mercado Beta', 420, '2026-02-10', { sourceRef: null });
    const lines = [line('a', 'Mercado Beta', -385, '2026-02-10')];

    const result = closing(lines, [], [stored], false, { legacy: [stored] });

    // The pair is unselected: the card keeps 420 and the bank charged 385. The numbers add up (a held match of -35) but
    // the difference is a decision waiting for the user, not a settled explanation.
    expect(result).toMatchObject({ ofxTotal: 385, recordedTotal: 420, delta: -35, pendingPairs: 1, explained: false });
    expect(result.components).toMatchObject({ heldMatches: -35, residual: 0 });
  });

  it('closes when the pair is resolved by taking the bank value', () => {
    const stored = row('Mercado Beta', 420, '2026-02-10', { sourceRef: null });
    const lines = [line('a', 'Mercado Beta', -385, '2026-02-10')];
    const input: ReconcileInput = {
      lines, sheetRows: [], futures: [], legacy: [stored], knownRefs: new Map(), linkedTransactionIds: new Set(), planNumbers: new Map(), paymentReference: null,
    };
    const result = reconcileCardOfx(input);
    // The user ticks it: the proposal is applied in the projection.
    const selected = { ...result, proposals: result.proposals.map((p) => ({ ...p, defaultSelected: true })) };

    const after = computeClosing({ period: PERIOD, endInclusive: false, ofxTotalCents: 38500, lines, result: selected, stored: [stored] });

    expect(after).toMatchObject({ delta: 0, pendingPairs: 0, explained: true });
  });
});

describe('computeClosing: lines dated outside the window are named apart', () => {
  it('counts a held purchase only by its part inside the window and names the part outside', () => {
    const lines = [line('a', 'Livraria Nova', -40, '2026-02-10'), line('b', 'Padaria Delta', -210, '2026-03-01')];
    const result = reconcileCardOfx({ lines, sheetRows: [], futures: [], legacy: [], knownRefs: new Map(), linkedTransactionIds: new Set(), planNumbers: new Map(), paymentReference: null });
    // Both come as new purchases; the user unticks them.
    const heldAll = { ...result, proposals: result.proposals.map((p) => ({ ...p, defaultSelected: false })) };

    const closed = computeClosing({ period: PERIOD, endInclusive: false, ofxTotalCents: 25000, lines, result: heldAll, stored: [] });

    expect(closed).toMatchObject({ ofxTotal: 250, recordedTotal: 0, delta: 250, explained: true });
    expect(closed.components).toMatchObject({ uncreated: 40, outsideWindow: 210, residual: 0 });
  });

  it('a selected purchase outside the window does not reach the card total of the window', () => {
    const lines = [line('a', 'Livraria Nova', -40, '2026-02-10'), line('b', 'Padaria Delta', -210, '2026-03-01')];
    const result = reconcileCardOfx({ lines, sheetRows: [], futures: [], legacy: [], knownRefs: new Map(), linkedTransactionIds: new Set(), planNumbers: new Map(), paymentReference: null });

    const closed = computeClosing({ period: PERIOD, endInclusive: false, ofxTotalCents: 25000, lines, result, stored: [] });

    expect(closed).toMatchObject({ recordedTotal: 40, delta: 210, explained: true });
    expect(closed.components).toMatchObject({ outsideWindow: 210, uncreated: 0, residual: 0 });
  });
});

describe('computeClosing: lines dated outside the window that are not really outside it', () => {
  it('an installment line the bank dated on the original purchase day, matched to a row inside the window, is not outside the window', () => {
    const rows = [row('Curso Alfa 3/10', 100, '2026-02-01', { installmentId: 'plan-a', installmentNumber: 3, totalInstallments: 10 })];
    const lines = [line('a', 'Curso Alfa - Parcela 3/10', -100, '2025-12-15')];

    const result = closing(lines, rows, rows, false, { window: PERIOD });

    expect(result).toMatchObject({ ofxTotal: 100, recordedTotal: 100, delta: 0, explained: true });
    expect(result.components).toMatchObject({ outsideWindow: 0, residual: 0 });
  });

  it('an installment line with no match (a new purchase) dated before the window is not outside it either: it is a future-dated plan line', () => {
    const lines = [line('a', 'Curso Alfa - Parcela 3/10', -100, '2025-12-15')];

    const result = closing(lines, [], [], false, { window: PERIOD });

    expect(result.components.outsideWindow).toBe(0);
    expect(result.explained).toBe(true);
  });

  it('a line already reconciled by ref with a row that sits inside the window is not outside it', () => {
    const stored = row('Mercado', 100, '2026-02-10', { sourceRef: null });
    const lines = [line('a', 'Mercado Zeta', -100, '2026-01-20')];

    const result = closing(lines, [], [stored], false, { knownRefs: new Map([[lines[0]!.ref, stored.id]]), linkedTransactionIds: new Set([stored.id]) });

    expect(result).toMatchObject({ recordedTotal: 100, delta: 0, explained: true });
    expect(result.components.outsideWindow).toBe(0);
  });

  it('a plain line dated before the window with no row and no installment is still named outside the window', () => {
    const result = closing([line('a', 'Mercado Zeta', -100, '2026-01-20')], [], [], false, { window: PERIOD });

    expect(result.components.outsideWindow).toBe(100);
  });
});

describe('computeClosing: a consumed future installment dated by the bank on the original purchase day', () => {
  it('keeps the stored future inside the window (the bank day goes to the notes) and the closing is explained', () => {
    const future = row('Curso Alfa 4/10', 100, '2026-02-15', { sourceRef: 'ofx:abc:0a1b2c3d:f1', installmentId: 'ofx:abc', installmentNumber: 4, totalInstallments: 10 });
    const lines = [line('abc', 'Curso Alfa - Parcela 4/10', -100, '2025-12-15')];

    const input = { futures: [future], window: PERIOD };
    const result = closing(lines, [], [future], false, input);

    expect(result).toMatchObject({ ofxTotal: 100, recordedTotal: 100, delta: 0, explained: true });
    expect(result.components.outsideWindow).toBe(0);
  });

  it('a credit with an NN/TT memo is not treated as an installment: only purchases move into the window', () => {
    const lines = [line('abc', 'Estorno Curso Alfa - Parcela 3/10', 50, '2025-12-15')];

    const result = closing(lines, [], [], false, { window: PERIOD });

    expect(result.components.outsideWindow).toBe(-50);
  });
});
