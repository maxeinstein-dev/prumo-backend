import { describe, expect, it } from 'vitest';

import { BACKLOG_MAX_DAYS, BACKLOG_MAX_PENDING, captureBacklog } from './capture-backlog.js';

// P50 ticket 01: the Caixa de capturas "acumulou" when the oldest pending capture waits for more than 2 days, or when
// 10 or more wait. "Waiting" counts from createdAt (when the capture entered the Caixa), never from postedAt.

const NOW = new Date('2026-12-19T15:00:00.000Z');
const daysAgo = (days: number, hours = 0) => new Date(NOW.getTime() - (days * 24 + hours) * 3_600_000);

describe('captureBacklog', () => {
  it('the limits are 2 days and 10 pending', () => {
    expect(BACKLOG_MAX_DAYS).toBe(2);
    expect(BACKLOG_MAX_PENDING).toBe(10);
  });

  it('3 pending, the oldest created 3 days ago: over the limit by age', () => {
    expect(captureBacklog(3, daysAgo(3), NOW)).toEqual({ pending: 3, oldestWaitingDays: 3, overLimit: true });
  });

  it('10 pending created today: over the limit by quantity', () => {
    expect(captureBacklog(10, daysAgo(0, 1), NOW)).toEqual({ pending: 10, oldestWaitingDays: 0, overLimit: true });
  });

  it('9 pending created yesterday: under both limits', () => {
    expect(captureBacklog(9, daysAgo(1), NOW)).toEqual({ pending: 9, oldestWaitingDays: 1, overLimit: false });
  });

  it('a capture waiting 2 days and some hours is not "more than 2 days" yet (whole days, the same number the screen shows)', () => {
    expect(captureBacklog(1, daysAgo(2, 23), NOW)).toEqual({ pending: 1, oldestWaitingDays: 2, overLimit: false });
  });

  it('an empty Caixa', () => {
    expect(captureBacklog(0, null, NOW)).toEqual({ pending: 0, oldestWaitingDays: null, overLimit: false });
  });

  it('a createdAt in the future (clock skew) counts as today', () => {
    expect(captureBacklog(1, new Date(NOW.getTime() + 60_000), NOW)).toEqual({ pending: 1, oldestWaitingDays: 0, overLimit: false });
  });
});
