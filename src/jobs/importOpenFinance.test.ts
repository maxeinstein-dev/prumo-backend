import { describe, expect, it, vi } from 'vitest';

vi.mock('../shared/db/prisma.js', () => ({ prisma: {} }));

import { fixedIncomeLine, importLine, OpenFinanceJobError, runOpenFinanceJob } from './importOpenFinance.js';

// Invented ids only.
const HH_A = '11111111-1111-4111-8111-111111111111';
const HH_B = '22222222-2222-4222-8222-222222222222';
const ok = { refs: 1, drafts: 2, transferDrafts: 0, yieldDrafts: 0, blocked: [], cardDrafts: 1, cardRefs: 2, cardAdjusts: 0, cardFailed: [], cardMerged: 3, accountMerged: 1, cardPending: 5, cardPosted: 9 };
const noFixedIncome = { accounts: 0, positions: 0, written: 0, unchanged: 0, warnings: {} };

function fakeDb(households: string[]) {
  return { openFinanceLink: { findMany: vi.fn(async () => households.map((householdId) => ({ householdId }))) } };
}

describe('runOpenFinanceJob', () => {
  it('imports every household with a linked account, one after the other, and sums the results', async () => {
    const db = fakeDb([HH_A, HH_B]);
    const runImport = vi.fn(async () => ok);

    const summary = await runOpenFinanceJob({ db: db as never, runImport });

    expect(db.openFinanceLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { pluggyAccountId: { not: null }, accountId: { not: null } } }),
    );
    expect(runImport.mock.calls.map((c) => (c as unknown as [{ householdId: string }])[0].householdId)).toEqual([HH_A, HH_B]);
    expect(summary).toEqual({ households: 2, refs: 2, drafts: 4, transferDrafts: 0, yieldDrafts: 0, blocked: [], cardDrafts: 2, cardRefs: 4, cardMerged: 6, accountMerged: 2, cardPending: 10, cardPosted: 18, skipped: 0, connections: [], fixedIncome: noFixedIncome });
  });

  it('with nothing linked it does nothing', async () => {
    const runImport = vi.fn();
    expect(await runOpenFinanceJob({ db: fakeDb([]) as never, runImport })).toEqual({
      households: 0, refs: 0, drafts: 0, transferDrafts: 0, yieldDrafts: 0, blocked: [], cardDrafts: 0, cardRefs: 0, cardMerged: 0, accountMerged: 0, cardPending: 0, cardPosted: 0, skipped: 0, connections: [], fixedIncome: noFixedIncome,
    });
    expect(runImport).not.toHaveBeenCalled();
  });

  it('a blocked bank fails the run after every household was imported, saying which connection to renew', async () => {
    const runImport = vi
      .fn()
      .mockResolvedValueOnce({ ...ok, blocked: [{ itemId: 'aaaaaaaa-0000-4000-8000-00000000000a', reason: 'A autorização deste banco venceu: reconecte no Meu Pluggy.' }] })
      .mockResolvedValueOnce(ok);

    const error = await runOpenFinanceJob({ db: fakeDb([HH_A, HH_B]) as never, runImport }).catch((e: unknown) => e);

    expect(runImport).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(OpenFinanceJobError);
    expect((error as Error).message).toContain('aaaaaaaa');
    expect((error as Error).message).toContain('reconecte no Meu Pluggy');
  });

  it('P50 02: a card that could not be read fails the run at the end, after every household was imported, naming the connection', async () => {
    const runImport = vi
      .fn()
      .mockResolvedValueOnce({ ...ok, cardFailed: [{ itemId: 'aaaaaaaa-0000-4000-8000-00000000000a', reason: 'Pluggy answered with an error (HTTP 500)' }] })
      .mockResolvedValueOnce(ok);

    const error = await runOpenFinanceJob({ db: fakeDb([HH_A, HH_B]) as never, runImport }).catch((e: unknown) => e);

    expect(runImport).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(OpenFinanceJobError);
    expect((error as Error).message).toContain('card of connection aaaaaaaa: Pluggy answered with an error (HTTP 500)');
  });

  it('a household that fails does not stop the others, and the run fails at the end', async () => {
    const runImport = vi.fn().mockRejectedValueOnce(new Error('Pluggy could not be reached')).mockResolvedValueOnce(ok);

    const error = await runOpenFinanceJob({ db: fakeDb([HH_A, HH_B]) as never, runImport }).catch((e: unknown) => e);

    expect(runImport).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(OpenFinanceJobError);
    expect((error as Error).message).toContain('Pluggy could not be reached');
  });

  it('when the run fails, the error still carries the fixed income counts for the report', async () => {
    const runImport = vi.fn().mockRejectedValueOnce(new Error('Pluggy could not be reached'));
    const runFixedIncome = vi.fn(async () => ({ ...noFixedIncome, accounts: 1, written: 1 }));

    const error = await runOpenFinanceJob({ db: fakeDb([HH_A]) as never, runImport, runFixedIncome }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpenFinanceJobError);
    expect((error as OpenFinanceJobError).summary?.fixedIncome).toEqual({ ...noFixedIncome, accounts: 1, written: 1 });
  });

  it('after each household is imported, the fixed income values from Pluggy are anchored, and the counts are summed', async () => {
    const order: string[] = [];
    const runImport = vi.fn(async ({ householdId }: { householdId: string }) => {
      order.push(`import ${householdId.slice(0, 1)}`);
      return ok;
    });
    const runFixedIncome = vi.fn(async ({ householdId }: { householdId: string }) => {
      order.push(`fixed ${householdId.slice(0, 1)}`);
      return { accounts: 1, positions: 3, written: 2, unchanged: 1, warnings: { no_match: 1 } };
    });

    const summary = await runOpenFinanceJob({ db: fakeDb([HH_A, HH_B]) as never, runImport, runFixedIncome });

    expect(order).toEqual(['import 1', 'fixed 1', 'import 2', 'fixed 2']);
    expect(summary.fixedIncome).toEqual({ accounts: 2, positions: 6, written: 4, unchanged: 2, warnings: { no_match: 2 } });
  });

  it('a failing fixed income sync is a warning: it does not fail the run nor stop the others', async () => {
    const runFixedIncome = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ...noFixedIncome, accounts: 1, written: 1 });

    const summary = await runOpenFinanceJob({ db: fakeDb([HH_A, HH_B]) as never, runImport: vi.fn(async () => ok), runFixedIncome });

    expect(runFixedIncome).toHaveBeenCalledTimes(2);
    expect(summary.fixedIncome).toEqual({ accounts: 1, positions: 0, written: 1, unchanged: 0, warnings: { error: 1 } });
  });
});

describe('importLine', () => {
  it('reports counts only, the card ones included (P50 02, and the notifications that took the bank data, P50 04)', () => {
    expect(importLine({ households: 1, refs: 3, drafts: 2, transferDrafts: 1, yieldDrafts: 4, blocked: [], cardDrafts: 5, cardRefs: 6, cardMerged: 7, accountMerged: 8, cardPending: 9, cardPosted: 10, skipped: 0, connections: [], fixedIncome: noFixedIncome })).toBe(
      '[OpenFinanceJob] households: 1, references: 3, drafts: 2, transfer drafts: 1, yield drafts: 4, card drafts: 5, card references: 6, card merged into notifications: 7, account merged into notifications: 8, card lines pending: 9, card lines posted: 10, skipped (bank data unchanged): 0, new lines: 36',
    );
  });
});

describe('fixedIncomeLine', () => {
  it('reports counts only', () => {
    expect(fixedIncomeLine({ accounts: 1, positions: 4, written: 2, unchanged: 1, warnings: { no_match: 1, ambiguous: 0 } })).toBe(
      '[OpenFinanceJob] fixed income from Pluggy: accounts: 1, positions: 4, anchors written: 2, unchanged: 1, warnings: 1 (no_match: 1)',
    );
    expect(fixedIncomeLine({ accounts: 0, positions: 0, written: 0, unchanged: 0, warnings: {} })).toBe(
      '[OpenFinanceJob] fixed income from Pluggy: accounts: 0, positions: 0, anchors written: 0, unchanged: 0, warnings: 0',
    );
  });
});
