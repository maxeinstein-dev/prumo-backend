import { describe, expect, it } from 'vitest';

import { dayString } from './recurring-dates.js';
import { calculateNextRunDate } from './recurring-transactions.service.js';

// Invented data only. Must pass with TZ=UTC, America/Sao_Paulo and Asia/Tokyo.
const next = (day: string, anchor?: number) => {
  const [y, m, d] = day.split('-').map(Number);
  return dayString(calculateNextRunDate(new Date(y!, m! - 1, d!), 'MONTHLY', anchor));
};

describe('calculateNextRunDate (monthly): the anchor only undoes a clamp', () => {
  it('a recurrence the user moved to another day keeps that day (started on the 31st, next run moved to the 5th)', () => {
    expect(next('2026-10-05', 31)).toBe('2026-11-05');
    expect(next('2026-11-05', 31)).toBe('2026-12-05');
    expect(next('2026-10-12', 20)).toBe('2026-11-12');
  });

  it('a short month clamps and the following month returns to the anchor day', () => {
    expect(next('2026-01-31', 31)).toBe('2026-02-28');
    expect(next('2026-02-28', 31)).toBe('2026-03-31');
    expect(next('2026-04-30', 31)).toBe('2026-05-31');
  });

  it('a day that is the last of its month but past the anchor does not overflow', () => {
    expect(next('2026-11-30', 15)).toBe('2026-12-30');
    expect(next('2026-12-31', 31)).toBe('2027-01-31');
  });

  it('without an anchor it keeps the day it has, clamped to the next month', () => {
    expect(next('2026-01-31')).toBe('2026-02-28');
  });
});
