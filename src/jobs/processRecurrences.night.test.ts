import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetStore, rowById, rowsOf, seedAccount, seedRecurrence } from '../modules/recurring-transactions/__fixtures__/recurring-fake-db.js';
import { processDueRecurringTransactions } from './processRecurrences.js';

vi.mock('../shared/config/env.js', () => ({ env: {} }));
vi.mock('../shared/db/prisma.js', async () => ({
  prisma: (await import('../modules/recurring-transactions/__fixtures__/recurring-fake-db.js')).fakePrisma,
}));
vi.mock('../shared/services/balance.service.js', () => ({
  updateBalanceForNormalTransaction: vi.fn(async () => undefined),
  recalculateCreditCardLimit: vi.fn(async () => undefined),
}));

/**
 * P34 L3: the job decides what is due by the Sao Paulo day. Run by hand at 22:30 on 17 December (01:30 on the 18th in UTC),
 * it must not generate the occurrence that is due on the 18th a day early. Invented data only.
 */
const HH = 'hh-1';
const CARD = 'acc-card';

beforeEach(() => {
  resetStore();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T01:30:00.000Z'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', balance: 0 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('processRecurrences at night in Sao Paulo', () => {
  it('leaves the occurrence due tomorrow for tomorrow', async () => {
    const rec = seedRecurrence({ householdId: HH, accountId: CARD, description: 'Seguro Beta', amount: 118.47, nextRunAt: '2026-12-18' });
    await processDueRecurringTransactions();
    expect(rowsOf('transaction')).toHaveLength(0);
    expect(rowById('recurringTransaction', rec.id)).toMatchObject({ nextRunAt: '2026-12-18' });
  });

  it('still generates the one due today', async () => {
    const rec = seedRecurrence({ householdId: HH, accountId: CARD, description: 'Seguro Beta', amount: 118.47, nextRunAt: '2026-12-17' });
    await processDueRecurringTransactions();
    expect(rowsOf('transaction').filter((t) => t.recurringTransactionId === rec.id)).toHaveLength(1);
  });
});
