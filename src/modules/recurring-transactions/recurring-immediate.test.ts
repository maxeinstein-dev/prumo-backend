import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetStore, rowById, rowsOf, seedAccount, seedRecurrence } from './__fixtures__/recurring-fake-db.js';
import { createRecurringTransaction, updateRecurringTransaction } from './recurring-transactions.service.js';

vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/recurring-fake-db.js')).fakePrisma,
}));
vi.mock('../../shared/services/balance.service.js', () => ({
  updateBalanceForNormalTransaction: vi.fn(async () => undefined),
  recalculateCreditCardLimit: vi.fn(async () => undefined),
}));

// Invented data only. The occurrence a create or an edit launches right away is dated on the scheduled day, as the cron
// does (occurrenceDateFor): dated today, the monthly day of the recurrence moved for good (a bill of the 5th became the 20th).
const HH = 'hh-1';
const ACC = 'acc-bank';

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 9, 20, 12, 0, 0)); // 2026-10-20
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  seedAccount({ id: ACC, householdId: HH, name: 'Conta Teste', balance: 870 });
});

afterEach(() => {
  vi.useRealTimers();
});

const occurrenceDays = (recurringId: string) =>
  rowsOf('transaction').filter((t) => t.recurringTransactionId === recurringId).map((t) => t.date);

describe('the occurrence launched right away by a create or an edit of a late monthly recurrence', () => {
  it('create: a bill of the 5th created on the 20th is launched on the 5th and stays on the 5th', async () => {
    const created = await createRecurringTransaction({
      householdId: HH,
      accountId: ACC,
      categoryName: 'UTILITIES',
      amount: 137,
      description: 'Conta de Luz Teste',
      frequency: 'MONTHLY',
      startDate: new Date(2026, 9, 5),
      nextRunAt: new Date(2026, 9, 5),
      isActive: true,
      followLastAmount: false,
      forecastStrategy: 'LAST',
      safetyBusinessDays: 0,
      nonWorkingDays: [],
      optionalHolidays: [],
      aliases: [],
    } as never);

    expect(occurrenceDays(created.id)).toEqual(['2026-10-05']);
    expect(rowById('recurringTransaction', created.id).nextRunAt).toBe('2026-11-05');
  });

  it('edit: dates the occurrence on the scheduled day (Oct 5), not today (Oct 20), so the schedule does not drift', async () => {
    const rec = seedRecurrence({ householdId: HH, accountId: ACC, description: 'Energia Teste', amount: 137, nextRunAt: '2026-10-05', startDate: '2026-07-05' });

    await updateRecurringTransaction(rec.id, HH, { description: 'Energia Eletrica Teste' } as never);

    expect(occurrenceDays(rec.id)).toEqual(['2026-10-05']);
    expect(rowById('recurringTransaction', rec.id).nextRunAt).toBe('2026-11-05');
  });
});
