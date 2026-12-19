/**
 * P50 ticket 01 (decision 8 of the user): when the Caixa de capturas "acumulou", the app warns. Pure: the service reads
 * how many captures are PENDING and the oldest createdAt, and this decides.
 *
 * "Waiting" counts from createdAt (when the capture entered the Caixa), never from postedAt: a capture made by the
 * open-finance import carries the day of the purchase, which may be days before it arrived. Days are whole periods of
 * 24 hours, rounded down, so the rule and the number the screen shows ("a mais antiga há 3 dias") never disagree.
 */

/** More than this many days waiting is over the limit (3 whole days or more). */
export const BACKLOG_MAX_DAYS = 2;
/** This many pending captures or more is over the limit. */
export const BACKLOG_MAX_PENDING = 10;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CaptureBacklog {
  pending: number;
  /** Whole days the oldest pending capture waits; null when nothing waits. */
  oldestWaitingDays: number | null;
  overLimit: boolean;
}

export function captureBacklog(pending: number, oldestCreatedAt: Date | null, now: Date): CaptureBacklog {
  const count = Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0;
  if (count === 0 || !oldestCreatedAt) {
    return { pending: count, oldestWaitingDays: null, overLimit: count >= BACKLOG_MAX_PENDING };
  }
  const oldestWaitingDays = Math.max(0, Math.floor((now.getTime() - oldestCreatedAt.getTime()) / DAY_MS));
  return {
    pending: count,
    oldestWaitingDays,
    overLimit: oldestWaitingDays > BACKLOG_MAX_DAYS || count >= BACKLOG_MAX_PENDING,
  };
}
