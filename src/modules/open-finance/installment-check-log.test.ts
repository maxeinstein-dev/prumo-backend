import { describe, expect, it, vi } from 'vitest';
import { recordInstallmentCheck, type InstallmentLogDb } from './installment-check-log.js';
import type { InstallmentCheck } from './open-finance.installments.js';

// The installment check of a card is recorded when it finds differences, so a divergence the screen showed once (on the
// day of a purchase) can be looked at later, side by side. Invented values only.
const divergence = (amountCents: number) => ({
  kind: 'ONLY_PRUMO' as const, description: 'Loja Inventada', number: 1, total: 10, amountCents, prumoMonth: '2027-01', bankMonth: null, transactionId: 'p-1',
  prumo: { transactionId: 'p-1', date: '2026-12-05', month: '2027-01', amountCents }, bank: null,
});
const check = (...divs: ReturnType<typeof divergence>[]): InstallmentCheck => ({ matched: 3, waiting: 1, awaitingBank: 0, refunded: 0, divergences: divs });

function fakeDb(last: { fingerprint: string } | null = null) {
  const created: Array<Record<string, unknown>> = [];
  const db: InstallmentLogDb = {
    installmentCheckRecord: {
      findFirst: vi.fn(async () => last),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        created.push(args.data);
        return {};
      }),
    },
  };
  return { db, created };
}
const at = new Date('2026-12-05T13:00:00.000Z');

describe('recordInstallmentCheck', () => {
  it('records a check that found differences, with the counts and every divergence', async () => {
    const { db, created } = fakeDb();
    await recordInstallmentCheck(db, { householdId: 'hh', accountId: 'card', check: check(divergence(10009)), checkedAt: at });
    expect(created).toEqual([
      expect.objectContaining({
        householdId: 'hh', accountId: 'card', checkedAt: at, matched: 3, waiting: 1, divergences: [divergence(10009)],
        fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    ]);
  });

  it('the same differences as the last record are not recorded again; changed ones are', async () => {
    const first = fakeDb();
    await recordInstallmentCheck(first.db, { householdId: 'hh', accountId: 'card', check: check(divergence(10009)), checkedAt: at });
    const fingerprint = first.created[0]!.fingerprint as string;
    const again = fakeDb({ fingerprint });
    await recordInstallmentCheck(again.db, { householdId: 'hh', accountId: 'card', check: check(divergence(10009)), checkedAt: at });
    expect(again.created).toEqual([]);
    const changed = fakeDb({ fingerprint });
    await recordInstallmentCheck(changed.db, { householdId: 'hh', accountId: 'card', check: check(divergence(10001)), checkedAt: at });
    expect(changed.created).toHaveLength(1);
  });

  it('a clean check is recorded only right after differences (it shows when they went away)', async () => {
    const none = fakeDb();
    await recordInstallmentCheck(none.db, { householdId: 'hh', accountId: 'card', check: check(), checkedAt: at });
    expect(none.created).toEqual([]);
    const afterDiff = fakeDb({ fingerprint: 'x'.repeat(64) });
    await recordInstallmentCheck(afterDiff.db, { householdId: 'hh', accountId: 'card', check: check(), checkedAt: at });
    expect(afterDiff.created).toEqual([expect.objectContaining({ divergences: [] })]);
    const cleanAgain = fakeDb({ fingerprint: afterDiff.created[0]!.fingerprint as string });
    await recordInstallmentCheck(cleanAgain.db, { householdId: 'hh', accountId: 'card', check: check(), checkedAt: at });
    expect(cleanAgain.created).toEqual([]);
  });

  it('the last record is read for that card of that household only', async () => {
    const { db } = fakeDb();
    await recordInstallmentCheck(db, { householdId: 'hh', accountId: 'card', check: check(divergence(1)), checkedAt: at });
    expect(db.installmentCheckRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { householdId: 'hh', accountId: 'card' }, orderBy: { checkedAt: 'desc' } }),
    );
  });
});
