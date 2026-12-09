import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P34 L3: between 21:00 and 24:00 in Sao Paulo the UTC day is already the next one. A screen opened at 22:30 on the last day
 * of a month must still be on THAT month: the net worth and the spending by method took "today" from the UTC day and rolled
 * over to the next month three hours early. Invented data only.
 */
const db = vi.hoisted(() => {
  // Every table answers "no rows": the month list is all these tests read
  const table = () => new Proxy({}, { get: () => vi.fn(async () => []) });
  return new Proxy({} as Record<string, unknown>, { get: (target, name: string) => (target[name] ??= name.startsWith('$') ? vi.fn(async () => []) : table()) });
});
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../../shared/config/env.js', () => ({ env: {} }));

import { loadNetWorth } from './net-worth.loader.js';
import { loadSpendingByMethod } from './spending-by-method.loader.js';

const HH = '00000000-0000-4000-8000-0000000000f0';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // 22:30 on 30 November in Sao Paulo = 01:30 on 1 December UTC
  vi.setSystemTime(new Date('2026-12-01T01:30:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the month of the screens at night on the last day of the month', () => {
  it('the spending by method ends in November, the month it still is in Sao Paulo', async () => {
    const result = await loadSpendingByMethod({ householdId: HH, months: 2 });
    expect(result.months.map((m) => m.month)).toEqual(['2026-10', '2026-11']);
  });

  it('the net worth ends in November too', async () => {
    const result = await loadNetWorth({ householdId: HH, months: 2 } as never);
    expect(result.months.map((m) => m.month)).toEqual(['2026-10', '2026-11']);
  });
});
