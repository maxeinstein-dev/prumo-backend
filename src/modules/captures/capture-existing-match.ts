import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { localDay } from './capture-quick.js';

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

/**
 * What makes a transaction the same purchase as a capture: the same amount (or its negative, for rows of an older
 * shape), the same type, a day up to three away, and a plain entry. A part of a purchase in installments repeats its value
 * in every part and a refund undoes another entry, so a notification is never the same thing as either (P38 L1 review);
 * an occurrence of a recurrence stays, since the notification of a recurring charge is exactly the case. The one rule
 * for the search and for the check of a link. `accountId` narrows the search; a link does not name one. An expense paid
 * by another person (no account, `paidByPersonId`) is never the pair: the money did not leave any account (P44 L5).
 */
export function sameEntryWhere(householdId: string, query: Omit<MatchQuery, 'accountId'> & { accountId?: string }): Prisma.TransactionWhereInput {
  const { from, to } = matchWindow(query.date);
  const amount = new Prisma.Decimal(Math.round(query.amount * 100)).div(100);
  return {
    householdId,
    ...(query.accountId ? { accountId: query.accountId } : {}),
    type: query.type,
    OR: [{ amount }, { amount: amount.neg() }],
    date: { gte: from, lte: to },
    installmentId: null,
    isRefund: false,
    // An expense a person paid took no money from any account (P44): no Pix or card notification can be its pair
    paidByPersonId: null,
  };
}

/** What a capture says about itself: the amount it read, its type and the local day it was posted (São Paulo). */
export function captureFacts(parsed: unknown, postedAt: Date): { amount: number; type: 'INCOME' | 'EXPENSE'; date: string } | null {
  const reading = (parsed && typeof parsed === 'object' ? parsed : {}) as { amountCents?: unknown; amount?: unknown; type?: unknown };
  const cents = typeof reading.amountCents === 'number' ? reading.amountCents : typeof reading.amount === 'number' ? Math.round(reading.amount * 100) : null;
  const date = localDay(postedAt.toISOString());
  if (cents === null || !Number.isSafeInteger(cents) || cents <= 0 || !date) return null;
  if (reading.type !== 'INCOME' && reading.type !== 'EXPENSE') return null;
  return { amount: cents / 100, type: reading.type, date };
}

export async function findPossibleMatches(householdId: string, query: MatchQuery): Promise<PossibleMatch[]> {
  // No `take`: the database promises no order, so a limit before the sort could drop the closest entry. The window (one
  // account, one amount, one type, seven days) holds a handful of rows.
  const rows = await prisma.transaction.findMany({
    where: {
      ...sameEntryWhere(householdId, query),
      // Already a capture, or the payment a capture confirmed: cannot be linked to another notification
      capturedNotifications: { none: {} },
      capturePayments: { none: {} },
    },
    select: { id: true, description: true, date: true, amount: true, type: true, accountId: true, categoryName: true },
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
