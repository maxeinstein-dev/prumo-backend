import { describe, expect, it, vi } from 'vitest';

import { balanceChecks, type BalancesDb } from './open-finance.balances.js';

// Invented ids, names and values only.
const HH = '11111111-1111-4111-8111-111111111111';
const AT = new Date('2026-11-28T13:05:00.000Z');

function fakeDb(links: Array<Record<string, unknown>>, accounts: Array<Record<string, unknown>>, drafts: Array<Record<string, unknown>> = [], txs: Array<Record<string, unknown>> = []) {
  return {
    transaction: { findMany: vi.fn(async () => txs) },
    openFinanceLink: { findMany: vi.fn(async () => links) },
    account: { findMany: vi.fn(async () => accounts) },
    capturedNotification: { findMany: vi.fn(async () => drafts) },
  } as unknown as BalancesDb;
}

describe('balanceChecks', () => {
  it('compares the bank balance of the last import with Prumo\'s balance: exact accounts warn from 1 cent, estimated ones above R$ 5', async () => {
    const db = fakeDb(
      [
        { accountId: 'acc-w', bankBalance: '512.30', bankBalanceAt: AT, bankBalanceEstimated: true },
        { accountId: 'acc-b', bankBalance: '0.00', bankBalanceAt: AT, bankBalanceEstimated: false },
        { accountId: 'acc-c', bankBalance: '12.00', bankBalanceAt: AT, bankBalanceEstimated: false },
        { accountId: 'acc-never', bankBalance: null, bankBalanceAt: null, bankBalanceEstimated: false },
      ],
      [
        { id: 'acc-w', name: 'Carteira Exemplo', totalBalance: '511.80' },
        { id: 'acc-b', name: 'Banco Exemplo', totalBalance: '-0.01' },
        { id: 'acc-c', name: 'Outro Banco', totalBalance: '12.00' },
      ],
    );

    expect(await balanceChecks({ db, householdId: HH })).toEqual([
      { prumoAccountId: 'acc-w', accountName: 'Carteira Exemplo', bankCents: 51230, prumoCents: 51180, diffCents: 50, estimated: true, toleranceCents: 500, alert: false, at: AT.toISOString(), pendingCents: 0, currentCents: 51180, entriesAfterReading: 0 },
      { prumoAccountId: 'acc-b', accountName: 'Banco Exemplo', bankCents: 0, prumoCents: -1, diffCents: 1, estimated: false, toleranceCents: 0, alert: true, at: AT.toISOString(), pendingCents: 0, currentCents: -1, entriesAfterReading: 0 },
      { prumoAccountId: 'acc-c', accountName: 'Outro Banco', bankCents: 1200, prumoCents: 1200, diffCents: 0, estimated: false, toleranceCents: 0, alert: false, at: AT.toISOString(), pendingCents: 0, currentCents: 1200, entriesAfterReading: 0 },
    ]);
  });

  it('the margin of an estimated account is R$ 5,00 (14/12/2026): 4,00 and 5,00 do not warn, 5,01 does; an exact account keeps 1 cent', async () => {
    const diffs = [
      { bank: '504.00', warns: false },
      { bank: '505.00', warns: false },
      { bank: '505.01', warns: true },
      { bank: '494.99', warns: true },
      { bank: '495.00', warns: false },
    ];
    for (const { bank, warns } of diffs) {
      const db = fakeDb(
        [{ accountId: 'acc-w', bankBalance: bank, bankBalanceAt: AT, bankBalanceEstimated: true }],
        [{ id: 'acc-w', name: 'Carteira Exemplo', totalBalance: '500.00' }],
      );
      expect((await balanceChecks({ db, householdId: HH }))[0], bank).toMatchObject({ toleranceCents: 500, alert: warns });
    }
    const exact = fakeDb(
      [{ accountId: 'acc-b', bankBalance: '500.04', bankBalanceAt: AT, bankBalanceEstimated: false }],
      [{ id: 'acc-b', name: 'Banco Exemplo', totalBalance: '500.00' }],
    );
    expect((await balanceChecks({ db: exact, householdId: HH }))[0]).toMatchObject({ toleranceCents: 0, alert: true });
  });

  it('an estimated account warns above R$ 5 of difference', async () => {
    const db = fakeDb(
      [{ accountId: 'acc-w', bankBalance: '512.30', bankBalanceAt: AT, bankBalanceEstimated: true }],
      [{ id: 'acc-w', name: 'Carteira Exemplo', totalBalance: '502.30' }],
    );
    expect((await balanceChecks({ db, householdId: HH }))[0]).toMatchObject({ diffCents: 1000, alert: true });
  });
});

describe('balanceChecks: drafts waiting in the box (27/11/2026)', () => {
  it('each account says how much its pending Open Finance drafts add up to (income +, expense -)', async () => {
    const db = fakeDb(
      [{ accountId: 'acc-w', bankBalance: '1052.70', bankBalanceAt: AT, bankBalanceEstimated: true }],
      [{ id: 'acc-w', name: 'Carteira Exemplo', totalBalance: '412.70' }],
      [
        { parsed: { type: 'INCOME', amountCents: 64000, accountId: 'acc-w' } },
        { parsed: { type: 'EXPENSE', amountCents: 500, accountId: 'acc-w' } },
        { parsed: { type: 'INCOME', amountCents: 999, accountId: 'acc-other' } },
        { parsed: null },
      ],
    );
    const [check] = await balanceChecks({ db, householdId: HH });
    expect(check).toMatchObject({ diffCents: 64000, pendingCents: 63500, alert: true });
    expect(db.capturedNotification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: HH, package: 'open-finance', status: 'PENDING' } }),
    );
  });
});


describe('balanceChecks: Prumo balance at the time of the reading (14/12/2026)', () => {
  // The reading is 28/11 10:05 in Sao Paulo (13:05Z). Entries created after it are not in the bank balance.
  const entry = (over: Record<string, unknown>) => ({
    type: 'EXPENSE', amount: '73.40', paid: true, accountId: 'acc-b', fromAccountId: null, toAccountId: null, isSplit: false,
    date: new Date('2026-11-28T00:00:00.000Z'), createdAt: new Date('2026-11-28T15:00:00.000Z'), ...over,
  });
  const run = (txs: Array<Record<string, unknown>>, prumo = '926.60') =>
    balanceChecks({
      db: fakeDb([{ accountId: 'acc-b', bankBalance: '1000.00', bankBalanceAt: AT, bankBalanceEstimated: false }], [{ id: 'acc-b', name: 'Banco Exemplo', totalBalance: prumo }], [], txs),
      householdId: HH,
    });

  it('a payment entered after the reading does not warn: the bank is compared with the balance of the reading', async () => {
    const [check] = await run([entry({})]);
    expect(check).toMatchObject({ bankCents: 100000, prumoCents: 100000, currentCents: 92660, diffCents: 0, alert: false, entriesAfterReading: 1, at: AT.toISOString() });
  });

  it('an old entry imported after the reading (date before the reading day) still counts', async () => {
    const [check] = await run([entry({ date: new Date('2026-11-20T00:00:00.000Z') })], '926.60');
    expect(check).toMatchObject({ prumoCents: 92660, diffCents: 7340, alert: true, entriesAfterReading: 0 });
  });

  it('a real difference warns', async () => {
    const [check] = await run([], '990.00');
    expect(check).toMatchObject({ diffCents: 1000, alert: true, entriesAfterReading: 0 });
  });

  it('income, unpaid, split, transfers in and out: only what moved the balance is taken off', async () => {
    const [check] = await run(
      [
        entry({ type: 'INCOME', amount: '50.00' }),
        entry({ paid: false, amount: '7.00' }),
        entry({ isSplit: true, amount: '9.00' }),
        entry({ type: 'TRANSFER', accountId: 'acc-b', fromAccountId: 'acc-b', toAccountId: 'acc-x', amount: '20.00' }),
        entry({ type: 'TRANSFER', accountId: 'acc-x', fromAccountId: 'acc-x', toAccountId: 'acc-b', amount: '5.00' }),
        entry({ createdAt: new Date('2026-11-28T12:00:00.000Z'), amount: '3.00' }),
      ],
      '1000.00',
    );
    // after the reading: +50 income, -20 out, +5 in = +35, so at the reading the app had 965.00
    expect(check).toMatchObject({ prumoCents: 96500, currentCents: 100000, entriesAfterReading: 3 });
  });
});
