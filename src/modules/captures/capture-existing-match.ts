import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';

/**
 * P38 L1: a capture that looks like a transaction already in the books. A pizza of 73,18 typed by hand, or reconciled
 * from the bank file, and then confirmed again from its notification, counts twice, and the review later flags a
 * "possible double charge". Before confirming, the screen asks for the transactions of the same account, the same
 * amount and the same type on a day up to three away, and shows the closest as "parece com ...". The user chooses
 * ("same one: link it" or "different one"): this never blocks anything (decision 1 of P38).
 *
 * Not the notification-to-notification pairing of capture-duplicates.ts (one Pix, two notifications): that one has
 * no transaction involved. A transaction that already became a capture (or the payment of one) is never offered, since
 * it cannot be linked to a second notification.
 */

/** How many days apart a notification and the entry of the same purchase may be (the bank posts a day or two late). */
export const MATCH_WINDOW_DAYS = 3;
const MAX_MATCHES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PossibleMatch {
  id: string;
  description: string | null;
  /** 'YYYY-MM-DD' */
  date: string;
  /** Reais, positive. */
  amount: number;
  type: 'EXPENSE' | 'INCOME';
  accountId: string;
  categoryName: string | null;
}

export interface MatchQuery {
  accountId: string;
  /** Reais. */
  amount: number;
  /** 'YYYY-MM-DD', the day the capture would be written on. */
  date: string;
  type: 'EXPENSE' | 'INCOME';
}

/** Calendar arithmetic on 'YYYY-MM-DD' in UTC, so the machine's time zone never moves a day. */
function utcDay(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

/** The match window around a day, as the two UTC days the date column is compared with. */
export function matchWindow(date: string): { from: Date; to: Date } {
  const center = utcDay(date).getTime();
  return { from: new Date(center - MATCH_WINDOW_DAYS * DAY_MS), to: new Date(center + MATCH_WINDOW_DAYS * DAY_MS) };
}

function dayDistance(a: string, b: string): number {
  return Math.abs(utcDay(a).getTime() - utcDay(b).getTime()) / DAY_MS;
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

export async function findPossibleMatches(householdId: string, query: MatchQuery): Promise<PossibleMatch[]> {
  const { from, to } = matchWindow(query.date);
  const cents = Math.round(query.amount * 100);
  const amount = new Prisma.Decimal(cents).div(100);
  const rows = await prisma.transaction.findMany({
    where: {
      householdId,
      accountId: query.accountId,
      type: query.type,
      // Rows of an older shape kept a signed amount: the same value either way
      OR: [{ amount }, { amount: amount.neg() }],
      date: { gte: from, lte: to },
      // Already a capture, or the payment a capture confirmed: cannot be linked to another notification
      capturedNotifications: { none: {} },
      capturePayments: { none: {} },
    },
    select: { id: true, description: true, date: true, amount: true, type: true, accountId: true, categoryName: true },
    take: 50,
  });
  return rows
    .map((row) => ({
      id: row.id,
      description: row.description,
      date: isoDay(row.date),
      amount: Math.abs(row.amount.toNumber()),
      type: row.type as 'EXPENSE' | 'INCOME',
      accountId: row.accountId as string,
      categoryName: row.categoryName,
    }))
    .sort((a, b) => dayDistance(a.date, query.date) - dayDistance(b.date, query.date) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
    .slice(0, MAX_MATCHES);
}
