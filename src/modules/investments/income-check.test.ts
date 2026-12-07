import { describe, expect, it } from 'vitest';

import type { PluggyTransaction } from '../open-finance/pluggy.client.js';
import { checkIncomes, launchIncomes, matchIncomes, recognizeIncome, type IncomeMovement, type IncomePosition } from './income-check.js';

/**
 * Carteira L11: the income paid by the broker as Pluggy shows it (last 90 days) against the INCOME movements of Prumo.
 * Invented tickers, names and amounts only.
 */
const TODAY = '2026-12-07';

const fii: IncomePosition = { id: 'pos-fii', kind: 'STOCK_EXCHANGE', ticker: 'QZXW11', name: 'Fundo Exemplo', closedAt: null };
const other: IncomePosition = { id: 'pos-oth', kind: 'STOCK_EXCHANGE', ticker: 'MOCK11', name: 'Fundo Mock', closedAt: null };
const lca: IncomePosition = { id: 'pos-lca', kind: 'FIXED_INCOME', ticker: null, name: 'LCA Banco Verde', closedAt: null };
const positions = [fii, other, lca];

function tx(over: Partial<PluggyTransaction>): PluggyTransaction {
  return { id: 'tx-1', accountId: 'pa-x', date: '2026-11-13', description: 'RENDIMENTOS DE CLIENTES QZXW11 S/ 36', amount: 3.68, type: 'CREDIT', status: 'POSTED', ...over };
}
function mov(over: Partial<IncomeMovement>): IncomeMovement {
  return { id: 'mv-1', positionId: 'pos-fii', date: '2026-11-13', amountCents: 368, sourceRef: null, outsideCash: false, ...over };
}

describe('recognizeIncome', () => {
  it('finds the position of a real-estate fund income by the ticker in the text', () => {
    expect(recognizeIncome('RENDIMENTOS DE CLIENTES QZXW11 S/ 36', positions)).toEqual({ positionId: 'pos-fii' });
    expect(recognizeIncome('Rendimentos de clientes mock11 s/ 12', positions)).toEqual({ positionId: 'pos-oth' });
  });

  it('finds a fixed income interest by the title after the bar', () => {
    expect(recognizeIncome('Pgto Juros 123456 | LCA BANCO VERDE', positions)).toEqual({ positionId: 'pos-lca' });
  });

  it('an income text with an unknown ticker or title is unrecognized; anything else is not income', () => {
    expect(recognizeIncome('RENDIMENTOS DE CLIENTES ZZZZ11 S/ 3', positions)).toBe('unrecognized');
    expect(recognizeIncome('Pgto Juros 99 | CDB Banco Azul', positions)).toBe('unrecognized');
    expect(recognizeIncome('TED RECEBIDA', positions)).toBeNull();
    expect(recognizeIncome('COMPRA QZXW11', positions)).toBeNull();
  });
});

describe('matchIncomes', () => {
  it('an income at the bank without an INCOME in Prumo is paid and not launched', () => {
    const result = matchIncomes({ bank: [tx({})], positions, movements: [], today: TODAY });
    expect(result.missing).toEqual([
      { transactionId: 'tx-1', positionId: 'pos-fii', label: 'QZXW11', date: '2026-11-13', amountCents: 368 },
    ]);
    expect(result.unseen).toEqual([]);
    expect(result.unrecognized).toEqual([]);
  });

  it('pairs within 3 days and 1 cent, each movement once', () => {
    const bank = [tx({ id: 'a', date: '2026-11-13', amount: 3.68 }), tx({ id: 'b', date: '2026-11-14', amount: 3.68 })];
    const movements = [mov({ id: 'm1', date: '2026-11-16', amountCents: 369 })];
    const result = matchIncomes({ bank, positions, movements, today: TODAY });
    expect(result.missing.map((m) => m.transactionId)).toEqual(['b']);
    expect(result.unseen).toEqual([]);
  });

  it('does not pair a different position, a date 4 days away or 2 cents apart', () => {
    const bank = [tx({ id: 'a' })];
    for (const m of [mov({ positionId: 'pos-oth' }), mov({ date: '2026-11-17' }), mov({ amountCents: 370 })]) {
      expect(matchIncomes({ bank, positions, movements: [m], today: TODAY }).missing).toHaveLength(1);
    }
  });

  it('a movement launched from this transaction pairs by its reference, whatever the date and value', () => {
    const movements = [mov({ date: '2026-11-01', amountCents: 999, sourceRef: 'pluggy:tx-1' })];
    expect(matchIncomes({ bank: [tx({})], positions, movements, today: TODAY }).missing).toEqual([]);
  });

  it('an INCOME of Prumo without a bank transaction, older than 7 days and inside the window, is launched and not seen', () => {
    const movements = [
      mov({ id: 'old', positionId: 'pos-oth', date: '2026-10-20', amountCents: 468 }),
      mov({ id: 'recent', positionId: 'pos-oth', date: '2026-12-02' }),
      mov({ id: 'outside', positionId: 'pos-oth', date: '2026-08-01' }),
      mov({ id: 'history', positionId: 'pos-oth', date: '2026-10-21', outsideCash: true }),
    ];
    const result = matchIncomes({ bank: [], positions, movements, today: TODAY });
    expect(result.unseen).toEqual([{ movementId: 'old', positionId: 'pos-oth', label: 'MOCK11', date: '2026-10-20', amountCents: 468 }]);
  });

  it('ignores debits, transactions older than 90 days and lists unknown income texts', () => {
    const bank = [
      tx({ id: 'debit', type: 'DEBIT', amount: -3.68 }),
      tx({ id: 'old', date: '2026-09-07' }),
      tx({ id: 'unk', description: 'RENDIMENTOS DE CLIENTES ZZZZ11 S/ 3', amount: 1.5 }),
      tx({ id: 'ted', description: 'TED RECEBIDA', amount: 100 }),
    ];
    const result = matchIncomes({ bank, positions, movements: [], today: TODAY });
    expect(result.missing).toEqual([]);
    expect(result.unrecognized).toEqual([{ transactionId: 'unk', date: '2026-11-13', amountCents: 150, description: 'RENDIMENTOS DE CLIENTES ZZZZ11 S/ 3' }]);
  });

  it('the fixed income interest comes with the position name as label', () => {
    const bank = [tx({ id: 'j', description: 'Pgto Juros 1 | LCA BANCO VERDE', amount: 3.52, date: '2026-11-10' })];
    expect(matchIncomes({ bank, positions, movements: [], today: TODAY }).missing).toEqual([
      { transactionId: 'j', positionId: 'pos-lca', label: 'LCA Banco Verde', date: '2026-11-10', amountCents: 352 },
    ]);
  });
});

// ------------------------------------------------------------------------------------------------ loader and launch

function fakeWorld(bank: PluggyTransaction[]) {
  const movements: Array<IncomeMovement & { type: string }> = [];
  const calls: Array<{ path: string; range?: unknown }> = [];
  const db = {
    openFinanceLink: { findMany: async () => [{ pluggyItemId: 'item-x', pluggyAccountId: 'pa-x', accountId: 'acc-inv' }] },
    account: { findMany: async () => [{ id: 'acc-inv', name: 'Corretora Exemplo', type: 'INVESTMENT' }] },
    investmentPosition: {
      findMany: async () => positions.map((p) => ({ ...p, closedAt: p.closedAt ? new Date(p.closedAt) : null })),
    },
    investmentMovement: {
      findMany: async () =>
        movements.map((m) => ({ id: m.id, positionId: m.positionId, date: new Date(`${m.date}T00:00:00Z`), amount: (m.amountCents / 100).toFixed(2), sourceRef: m.sourceRef, outsideCash: m.outsideCash })),
    },
  };
  const client = {
    getItem: async (id: string) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
    listTransactions: async (accountId: string, range: { from: string; to: string }) => {
      calls.push({ path: accountId, range });
      return bank;
    },
  };
  /** Like the database: one movement per reference (the unique householdId + sourceRef). */
  const createIncome = async (positionId: string, input: { date: string; amountCents: number; sourceRef: string }) => {
    if (movements.some((m) => m.sourceRef === input.sourceRef)) return 'exists' as const;
    movements.push({ id: `mv-${movements.length + 1}`, positionId, date: input.date, amountCents: input.amountCents, sourceRef: input.sourceRef, outsideCash: false, type: 'INCOME' });
    return 'created' as const;
  };
  return { db, client, movements, calls, createIncome };
}

describe('checkIncomes', () => {
  it('reads 90 days (plus the 3 of tolerance) of the linked broker account and answers per account', async () => {
    const w = fakeWorld([tx({})]);
    const result = await checkIncomes({ householdId: 'hh', db: w.db as never, client: w.client as never, today: TODAY });
    expect(w.calls).toEqual([{ path: 'pa-x', range: { from: '2026-09-05', to: TODAY } }]);
    expect(result).toEqual({
      windowDays: 90,
      accounts: [
        expect.objectContaining({
          prumoAccountId: 'acc-inv',
          accountName: 'Corretora Exemplo',
          blocked: null,
          missing: [expect.objectContaining({ transactionId: 'tx-1', amountCents: 368 })],
        }),
      ],
    });
  });
});

describe('launchIncomes (acceptance of the spec: launch creates one, launching again does not duplicate)', () => {
  it('a Pluggy income without INCOME is listed, Lançar creates one, and a second launch creates nothing', async () => {
    const w = fakeWorld([tx({})]);
    const args = { householdId: 'hh', db: w.db as never, client: w.client as never, today: TODAY, createIncome: w.createIncome };

    const before = await checkIncomes(args);
    expect(before.accounts[0]).toMatchObject({ missing: [{ transactionId: 'tx-1' }] });

    const first = await launchIncomes({ ...args, transactionIds: ['tx-1'] });
    expect(first).toEqual({ launched: [expect.objectContaining({ transactionId: 'tx-1', positionId: 'pos-fii', amountCents: 368 })], skipped: [] });
    expect(w.movements).toEqual([expect.objectContaining({ positionId: 'pos-fii', date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' })]);

    const after = await checkIncomes(args);
    expect(after.accounts[0]).toMatchObject({ missing: [] });

    const again = await launchIncomes({ ...args, transactionIds: ['tx-1'] });
    expect(again).toEqual({ launched: [], skipped: [{ transactionId: 'tx-1', reason: 'changed' }] });
    expect(w.movements).toHaveLength(1);
  });

  it('Lançar todos: each item still missing is created, an item launched meanwhile is taken out and reported', async () => {
    const w = fakeWorld([tx({ id: 'a' }), tx({ id: 'b', description: 'Pgto Juros 1 | LCA BANCO VERDE', amount: 3.52, date: '2026-11-10' })]);
    const args = { householdId: 'hh', db: w.db as never, client: w.client as never, today: TODAY, createIncome: w.createIncome };
    // launched by another path (the XP capture) between the reading and the confirmation
    w.movements.push({ id: 'cap', positionId: 'pos-fii', date: '2026-11-13', amountCents: 368, sourceRef: 'notif:x', outsideCash: false, type: 'INCOME' });

    const result = await launchIncomes({ ...args, transactionIds: ['a', 'b', 'nope'] });
    expect(result.launched.map((l) => l.transactionId)).toEqual(['b']);
    expect(result.skipped).toEqual([
      { transactionId: 'a', reason: 'changed' },
      { transactionId: 'nope', reason: 'changed' },
    ]);
  });

  it('a race on the same reference answers as already launched, never twice', async () => {
    const w = fakeWorld([tx({})]);
    const createIncome = async () => 'exists' as const;
    const result = await launchIncomes({ householdId: 'hh', db: w.db as never, client: w.client as never, today: TODAY, createIncome, transactionIds: ['tx-1'] });
    expect(result).toEqual({ launched: [], skipped: [{ transactionId: 'tx-1', reason: 'already' }] });
  });
});
