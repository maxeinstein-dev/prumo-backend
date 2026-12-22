import { describe, expect, it, vi } from 'vitest';

vi.mock('../shared/db/prisma.js', () => ({ prisma: {} }));

import { connectionLine, importLine, runOpenFinanceJob } from './importOpenFinance.js';
import type { ImportResult } from '../modules/open-finance/open-finance.import.js';
import type { PluggyItem } from '../modules/open-finance/pluggy.client.js';

// P50 08: the job runs every 3 hours, and a connection whose bank data did not change since the last clean read is not
// listed again. Invented ids and dates only.
const HH = 'eeeeeeee-0000-4000-8000-00000000000e';
const ITEM = 'aaaaaaaa-0000-4000-8000-00000000000a';
const PLUGGY_ACCOUNT = 'bbbbbbbb-0000-4000-8000-0000000000a1';
const ok: ImportResult = { refs: 0, drafts: 1, transferDrafts: 0, yieldDrafts: 0, blocked: [], cardDrafts: 0, cardRefs: 0, cardAdjusts: 0, cardFailed: [], cardMerged: 0, accountMerged: 0, cardPending: 0, cardPosted: 0 };

type Row = { householdId: string; pluggyItemId: string; bankUpdatedAt: Date | null; lastSyncAt: Date | null; lastError: string | null };

/** One household, one connection; the bank data date and the item status can change between runs. */
function setup(first: { bankUpdatedAt?: string | null; status?: string; executionStatus?: string } = {}) {
  const item = { lastUpdatedAt: first.bankUpdatedAt === undefined ? '2026-12-19T09:12:00.000Z' : first.bankUpdatedAt, status: first.status ?? 'UPDATED', executionStatus: first.executionStatus ?? 'SUCCESS' };
  const rows: Row[] = [{ householdId: HH, pluggyItemId: ITEM, bankUpdatedAt: null, lastSyncAt: null, lastError: null }];
  const client = {
    getItem: vi.fn(async (id: string): Promise<PluggyItem> => ({
      id,
      status: item.status,
      executionStatus: item.executionStatus,
      consentExpiresAt: null,
      connectorName: null,
      lastUpdatedAt: item.lastUpdatedAt,
    })),
    listAccounts: vi.fn(async () => [{ id: PLUGGY_ACCOUNT }]),
    listTransactions: vi.fn<(accountId: string) => Promise<unknown[]>>(async () => []),
  };
  const db = { openFinanceLink: { findMany: vi.fn(async () => rows.map((r) => ({ ...r }))) } };
  // What the real import does (open-finance.import.ts): reads the connection and, when clean, keeps the time of the data.
  const runImport = vi.fn(async ({ now }: { householdId: string; now: Date }) => {
    const read = await client.getItem(ITEM);
    if (read.status === 'LOGIN_ERROR') {
      for (const r of rows) r.lastError = 'A autorização deste banco venceu: reconecte no Meu Pluggy.';
      return { ...ok, drafts: 0, blocked: [{ itemId: ITEM, reason: 'A autorização deste banco venceu: reconecte no Meu Pluggy.' }] };
    }
    for (const account of await client.listAccounts()) await client.listTransactions(account.id);
    for (const r of rows) Object.assign(r, { lastSyncAt: now, lastError: null, bankUpdatedAt: read.lastUpdatedAt ? new Date(read.lastUpdatedAt) : null });
    return ok;
  });
  const runFixedIncome = vi.fn(async () => ({ accounts: 0, positions: 0, written: 0, unchanged: 0, warnings: {} }));
  const run = (at: string) =>
    runOpenFinanceJob({ db: db as never, readItem: (id) => client.getItem(id), runImport: (args) => runImport({ ...args, now: new Date(at) }), runFixedIncome, now: new Date(at) });
  return { item, rows, client, runImport, runFixedIncome, run };
}

describe('runOpenFinanceJob every 3 hours (P50 08)', () => {
  it('a second run with the same bank data date lists nothing at Pluggy and counts the connection as skipped', async () => {
    const s = setup();

    const first = await s.run('2026-12-19T12:00:00Z');
    expect(first.skipped).toBe(0);
    expect(s.client.listTransactions).toHaveBeenCalledTimes(1);

    const second = await s.run('2026-12-19T15:00:00Z');

    expect(second.skipped).toBe(1);
    expect(s.runImport).toHaveBeenCalledTimes(1);
    expect(s.client.listAccounts).toHaveBeenCalledTimes(1);
    expect(s.client.listTransactions).toHaveBeenCalledTimes(1);
    expect(s.runFixedIncome).toHaveBeenCalledTimes(1); // the fixed income anchors follow the same rule
    expect(second.connections).toEqual([{ itemId: ITEM, executionStatus: 'SUCCESS', bankUpdatedAt: '2026-12-19T09:12:00.000Z', read: false }]);
  });

  it('when the bank has newer data, the next run reads everything again', async () => {
    const s = setup();
    await s.run('2026-12-19T12:00:00Z');
    s.item.lastUpdatedAt = '2026-12-19T14:05:00.000Z'; // a few hours later, well within the day

    const next = await s.run('2026-12-19T15:00:00Z');

    expect(next.skipped).toBe(0);
    expect(s.runImport).toHaveBeenCalledTimes(2);
    expect(s.client.listTransactions).toHaveBeenCalledTimes(2);
    expect(next.connections).toEqual([{ itemId: ITEM, executionStatus: 'SUCCESS', bankUpdatedAt: '2026-12-19T14:05:00.000Z', read: true }]);
  });

  it('reads at least once a day even when the bank date does not move (as the daily run did)', async () => {
    const s = setup();
    await s.run('2026-12-19T12:00:00Z');

    expect((await s.run('2026-12-20T09:00:00Z')).skipped).toBe(1);
    expect((await s.run('2026-12-20T12:00:00Z')).skipped).toBe(0);
    expect(s.runImport).toHaveBeenCalledTimes(2);
  });

  it('a connection whose bank sends no date is always read', async () => {
    const s = setup({ bankUpdatedAt: null });
    await s.run('2026-12-19T12:00:00Z');

    expect((await s.run('2026-12-19T15:00:00Z')).skipped).toBe(0);
    expect(s.runImport).toHaveBeenCalledTimes(2);
  });

  it('an expired authorization is never skipped: every run fails again, so the issue stays open', async () => {
    const s = setup();
    await s.run('2026-12-19T12:00:00Z');
    s.item.status = 'LOGIN_ERROR';
    s.item.executionStatus = 'USER_AUTHORIZATION_EXPIRED';

    await expect(s.run('2026-12-19T15:00:00Z')).rejects.toThrow('reconecte no Meu Pluggy');
    await expect(s.run('2026-12-19T18:00:00Z')).rejects.toThrow('reconecte no Meu Pluggy');
    expect(s.runImport).toHaveBeenCalledTimes(3);
  });

  it('a link that failed the last run (an error kept on it) is read again, even with the same date', async () => {
    const s = setup();
    await s.run('2026-12-19T12:00:00Z');
    s.rows[0].lastError = 'Pluggy answered with an error (HTTP 500)';

    expect((await s.run('2026-12-19T15:00:00Z')).skipped).toBe(0);
    expect(s.runImport).toHaveBeenCalledTimes(2);
  });

  it('when the state of the connection cannot be read, the import runs (and reports the problem itself)', async () => {
    const s = setup();
    await s.run('2026-12-19T12:00:00Z');
    s.client.getItem.mockRejectedValueOnce(new Error('Pluggy could not be reached'));

    const next = await s.run('2026-12-19T15:00:00Z');

    expect(next.skipped).toBe(0);
    expect(s.runImport).toHaveBeenCalledTimes(2);
    expect(next.connections).toEqual([{ itemId: ITEM, executionStatus: null, bankUpdatedAt: null, read: true }]);
  });
});

describe('report lines (P50 08)', () => {
  it('the import line says how many connections were skipped and how many new lines came', () => {
    expect(
      importLine({
        households: 1, refs: 3, drafts: 2, transferDrafts: 1, yieldDrafts: 4, blocked: [], cardDrafts: 5, cardRefs: 6, cardMerged: 7, accountMerged: 8, cardPending: 9, cardPosted: 10, skipped: 2, connections: [],
        fixedIncome: { accounts: 0, positions: 0, written: 0, unchanged: 0, warnings: {} },
      }),
    ).toContain('skipped (bank data unchanged): 2, new lines: 36');
  });

  it('one line per connection: its short id, the execution status and the time of the bank data, read or skipped', () => {
    expect(connectionLine({ itemId: ITEM, executionStatus: 'SUCCESS', bankUpdatedAt: '2026-12-19T09:12:00.000Z', read: false })).toBe(
      '[OpenFinanceJob] connection aaaaaaaa: execution SUCCESS, bank data of 2026-12-19T09:12:00.000Z, skipped',
    );
    expect(connectionLine({ itemId: ITEM, executionStatus: null, bankUpdatedAt: null, read: true })).toBe(
      '[OpenFinanceJob] connection aaaaaaaa: execution unknown, bank data of unknown, read',
    );
  });
});
