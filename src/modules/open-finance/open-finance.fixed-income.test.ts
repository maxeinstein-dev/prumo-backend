import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { planFixedIncomeAnchors, syncFixedIncomeAnchors, type FixedIncomePosition } from './open-finance.fixed-income.js';
import { PluggyError, type PluggyClient, type PluggyInvestment } from './pluggy.client.js';

// Invented names, issuers, ids and values only.
const TODAY = '2026-12-07';

const bank = (over: Partial<PluggyInvestment>): PluggyInvestment => ({
  id: `i-${Math.random()}`,
  name: 'Título Exemplo',
  code: null,
  type: 'FIXED_INCOME',
  subtype: 'CDB',
  balance: 913.17,
  grossAmount: 1017.43,
  issuer: null,
  quantity: null,
  value: null,
  date: '2026-12-06',
  dueDate: '2028-01-03',
  status: 'ACTIVE',
  ...over,
});

const position = (over: Partial<FixedIncomePosition>): FixedIncomePosition => ({
  id: `p-${Math.random()}`,
  kind: 'FIXED_INCOME',
  name: 'CDB Exemplo',
  maturityDate: '2028-01-03',
  closedAt: null,
  anchor: null,
  ...over,
});

describe('planFixedIncomeAnchors', () => {
  it('matches an open fixed income position to the Pluggy title with the same maturity and anchors the GROSS value on its date', () => {
    const p = position({ id: 'p-1' });
    const plan = planFixedIncomeAnchors({
      positions: [p],
      bank: [bank({ grossAmount: 4817.29, balance: 4402.61, date: '2026-12-05' })],
      today: TODAY,
    });

    expect(plan.writes).toEqual([{ positionId: 'p-1', amountCents: 481729, date: '2026-12-05' }]);
    expect(plan.unchanged).toBe(0);
    expect(plan.warnings).toEqual([]);
  });

  it('never anchors in the future: a Pluggy date after today becomes today; a missing date is today', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-1', maturityDate: '2028-01-03' }), position({ id: 'p-2', maturityDate: '2029-05-15' })],
      bank: [bank({ dueDate: '2028-01-03', date: '2026-12-09' }), bank({ dueDate: '2029-05-15', date: null })],
      today: TODAY,
    });
    expect(plan.writes.map((w) => w.date)).toEqual([TODAY, TODAY]);
  });

  it('writes nothing when the anchor is already the same value on the same day', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ anchor: { amountCents: 101743, date: '2026-12-06' } })],
      bank: [bank({ grossAmount: 1017.43, date: '2026-12-06' })],
      today: TODAY,
    });
    expect(plan.writes).toEqual([]);
    expect(plan.unchanged).toBe(1);
  });

  it('keeps an anchor the user informed after the Pluggy date', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ anchor: { amountCents: 98731, date: TODAY } })],
      bank: [bank({ grossAmount: 1017.43, date: '2026-12-06' })],
      today: TODAY,
    });
    expect(plan.writes).toEqual([]);
    expect(plan.unchanged).toBe(1);
  });

  it('ignores redeemed titles, other kinds of investment, closed positions and stock positions', () => {
    const plan = planFixedIncomeAnchors({
      positions: [
        position({ id: 'p-open' }),
        position({ id: 'p-closed', closedAt: '2026-11-30' }),
        position({ id: 'p-stock', kind: 'STOCK_EXCHANGE', maturityDate: null }),
      ],
      bank: [
        bank({ status: 'TOTAL_WITHDRAWAL', grossAmount: 0 }),
        bank({ type: 'MUTUAL_FUND', subtype: null, grossAmount: 7.19 }),
        bank({ grossAmount: 773.91 }),
      ],
      today: TODAY,
    });
    expect(plan.writes).toEqual([{ positionId: 'p-open', amountCents: 77391, date: '2026-12-06' }]);
    expect(plan.warnings).toEqual([]);
  });

  it('a position with no title of the same maturity (or with no maturity) is a warning, nothing written', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-1', maturityDate: '2030-01-01' }), position({ id: 'p-2', maturityDate: null })],
      bank: [bank({})],
      today: TODAY,
    });
    expect(plan.writes).toEqual([]);
    expect(plan.warnings).toEqual([
      { positionId: 'p-1', reason: 'no_match' },
      { positionId: 'p-2', reason: 'no_maturity' },
    ]);
  });

  it('two titles with the same maturity: the type in the name breaks the tie', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-lca', name: 'LCA Banco Inventado' }), position({ id: 'p-cdb', name: 'CDB pós Banco Inventado' })],
      bank: [bank({ subtype: 'CDB', grossAmount: 263.87 }), bank({ subtype: 'LCA', grossAmount: 137.29 })],
      today: TODAY,
    });
    expect(plan.writes).toEqual([
      { positionId: 'p-lca', amountCents: 13729, date: '2026-12-06' },
      { positionId: 'p-cdb', amountCents: 26387, date: '2026-12-06' },
    ]);
    expect(plan.warnings).toEqual([]);
  });

  it('two titles with the same maturity and type: the issuer in the name breaks the tie (accents and case ignored)', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-1', name: 'CDB Acmé' })],
      bank: [bank({ issuer: 'BANCO ACME S.A.', grossAmount: 341.53 }), bank({ issuer: 'Financeira Zeta', grossAmount: 419.67 })],
      today: TODAY,
    });
    expect(plan.writes).toEqual([{ positionId: 'p-1', amountCents: 34153, date: '2026-12-06' }]);
  });

  it('a tie the name cannot break is a warning, nothing written', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-1', name: 'Título de 2028' })],
      bank: [bank({ grossAmount: 341.53 }), bank({ grossAmount: 419.67 })],
      today: TODAY,
    });
    expect(plan.writes).toEqual([]);
    expect(plan.warnings).toEqual([{ positionId: 'p-1', reason: 'ambiguous' }]);
  });

  it('two positions pointing at the same title are both warnings (the match must be one to one)', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-1', name: 'CDB A' }), position({ id: 'p-2', name: 'CDB B' })],
      bank: [bank({})],
      today: TODAY,
    });
    expect(plan.writes).toEqual([]);
    expect(plan.warnings).toEqual([
      { positionId: 'p-1', reason: 'ambiguous' },
      { positionId: 'p-2', reason: 'ambiguous' },
    ]);
  });

  it('a title without a gross value is a warning: the net balance is never used', () => {
    const plan = planFixedIncomeAnchors({
      positions: [position({ id: 'p-1' })],
      bank: [bank({ grossAmount: null, balance: 953.71 })],
      today: TODAY,
    });
    expect(plan.writes).toEqual([]);
    expect(plan.warnings).toEqual([{ positionId: 'p-1', reason: 'no_gross_amount' }]);
  });
});

// ------------------------------------------------------------------------------------------------------------- sync

const HH = 'c0ffee00-abcd-4def-9abc-fedcba987654';
const ACC = 'deadbeef-cafe-4bad-8eed-facefeedbabe';
const ITEM = 'feedface-beef-4cab-9dad-abcdefabcdef';

function fakeDb(
  over: {
    positions?: Array<Record<string, unknown>>;
    accountType?: string;
  } = {},
) {
  return {
    openFinanceLink: {
      findMany: vi.fn(async () => [{ pluggyItemId: ITEM, pluggyAccountId: 'pa-1', accountId: ACC }]),
    },
    account: {
      findMany: vi.fn(async () => [{ id: ACC, type: over.accountType ?? 'INVESTMENT' }]),
    },
    investmentPosition: {
      findMany: vi.fn(
        async () =>
          over.positions ?? [
            {
              id: 'p-1',
              accountId: ACC,
              kind: 'FIXED_INCOME',
              name: 'CDB Exemplo',
              maturityDate: new Date('2028-01-03T00:00:00Z'),
              closedAt: null,
              anchorAmount: null,
              anchorDate: null,
            },
            {
              id: 'p-2',
              accountId: ACC,
              kind: 'FIXED_INCOME',
              name: 'LCI Exemplo',
              maturityDate: new Date('2029-02-01T00:00:00Z'),
              closedAt: null,
              anchorAmount: { toString: () => '517.83' },
              anchorDate: new Date('2026-12-06T00:00:00Z'),
            },
          ],
      ),
      update: vi.fn(async () => ({})),
    },
  };
}

function fakeClient(over: Partial<PluggyClient> = {}): PluggyClient {
  return {
    getItem: vi.fn(async () => ({
      id: ITEM,
      status: 'UPDATED',
      executionStatus: 'SUCCESS',
      consentExpiresAt: null,
      connectorName: null,
    })),
    listInvestments: vi.fn(async () => [
      bank({ dueDate: '2028-01-03', grossAmount: 4817.3, date: '2026-12-06' }),
      bank({
        subtype: 'LCI',
        dueDate: '2029-02-01',
        grossAmount: 517.83,
        date: '2026-12-06',
      }),
    ]),
    listAccounts: vi.fn(),
    listTransactions: vi.fn(),
    listBills: vi.fn(),
    listCards: vi.fn(),
    checkCredentials: vi.fn(),
    ...over,
  } as unknown as PluggyClient;
}

describe('syncFixedIncomeAnchors', () => {
  it('writes only the anchors that changed, and only the anchor fields of the position', async () => {
    const db = fakeDb();
    const result = await syncFixedIncomeAnchors({
      householdId: HH,
      db: db as never,
      client: fakeClient(),
      today: TODAY,
    });

    expect(db.investmentPosition.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          householdId: HH,
          accountId: { in: [ACC] },
          kind: 'FIXED_INCOME',
          closedAt: null,
        },
      }),
    );
    expect(db.investmentPosition.update).toHaveBeenCalledTimes(1);
    expect(db.investmentPosition.update).toHaveBeenCalledWith({
      where: { id: 'p-1' },
      data: {
        anchorAmount: '4817.30',
        anchorDate: new Date('2026-12-06T00:00:00.000Z'),
      },
    });
    expect(result).toEqual({
      accounts: 1,
      positions: 2,
      written: 1,
      unchanged: 1,
      warnings: {},
    });
  });

  it('links to accounts that are not investment accounts are skipped', async () => {
    const db = fakeDb({ accountType: 'CHECKING' });
    db.account.findMany.mockResolvedValueOnce([]);
    const result = await syncFixedIncomeAnchors({
      householdId: HH,
      db: db as never,
      client: fakeClient(),
      today: TODAY,
    });
    expect(result).toEqual({
      accounts: 0,
      positions: 0,
      written: 0,
      unchanged: 0,
      warnings: {},
    });
    expect(db.investmentPosition.update).not.toHaveBeenCalled();
  });

  it('a Pluggy failure is a warning and writes nothing (and erases nothing)', async () => {
    const db = fakeDb();
    const client = fakeClient({
      listInvestments: vi.fn(async () => Promise.reject(new PluggyError('network'))),
    });
    const result = await syncFixedIncomeAnchors({
      householdId: HH,
      db: db as never,
      client,
      today: TODAY,
    });
    expect(db.investmentPosition.update).not.toHaveBeenCalled();
    expect(result).toEqual({
      accounts: 1,
      positions: 2,
      written: 0,
      unchanged: 0,
      warnings: { pluggy_error: 1 },
    });
  });

  it('a blocked connection (expired authorization) is a warning and writes nothing', async () => {
    const db = fakeDb();
    const client = fakeClient({
      getItem: vi.fn(async () => ({
        id: ITEM,
        status: 'LOGIN_ERROR',
        executionStatus: 'USER_AUTHORIZATION_EXPIRED',
        consentExpiresAt: null,
        connectorName: null,
      })),
    });
    const result = await syncFixedIncomeAnchors({
      householdId: HH,
      db: db as never,
      client,
      today: TODAY,
    });
    expect(db.investmentPosition.update).not.toHaveBeenCalled();
    expect(client.listInvestments).not.toHaveBeenCalled();
    expect(result.warnings).toEqual({ blocked: 1 });
  });

  it('counts the warnings of the plan by reason', async () => {
    const db = fakeDb();
    const client = fakeClient({
      listInvestments: vi.fn(async () => [bank({ dueDate: '2028-01-03', grossAmount: null })]),
    });
    const result = await syncFixedIncomeAnchors({
      householdId: HH,
      db: db as never,
      client,
      today: TODAY,
    });
    expect(result).toEqual({
      accounts: 1,
      positions: 2,
      written: 0,
      unchanged: 0,
      warnings: { no_gross_amount: 1, no_match: 1 },
    });
  });
});

describe('the fixed income sync never creates a lançamento nor moves an account balance', () => {
  const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'open-finance.fixed-income.ts'), 'utf8');
  it.each<[string, RegExp]>([
    ['a Transaction model access', /\.\s*transaction\s*\./],
    ['a write to an account', /\.\s*account\s*\.\s*(update|updateMany|upsert|create|delete)\b/],
    ['a movement write', /investmentMovement/],
    ['the balance service', /balance\.service/],
    ['a raw SQL statement', /\$(executeRaw|queryRaw)/],
  ])('has no %s', (_label, pattern) => {
    expect(pattern.test(text)).toBe(false);
  });
});
