import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { addMonths } from '../../shared/utils/competence.js';
import { notInvoicePaymentWhere } from '../transactions/invoice-payment-link.js';
import { adoptWindowStart, followsLastAmount, matchAdoptable, type AdoptCandidate } from './recurring-adopt-match.js';
import { recurrenceNameKeys } from './recurring-aliases.js';
import { addMonthsClamped, anchorDayOf, dayString, daysInMonth, localDate } from './recurring-dates.js';
import { forecastBatch, localTodayString, referenceMonthOf } from './recurring-forecast.js';

/**
 * P34 L1: "this occurrence of the recurrence was already entered by another path" in ONE place. The rule is the one of
 * the job's adoption (recurring-adopt-match.ts); this module only loads the rows it needs, so the same answer serves
 *  - the job (links the row instead of creating a second charge),
 *  - the forecasts (cash flow, card invoice, income split, ...: the occurrence is not counted again),
 *  - the entry typed by hand after the recurrence (links itself), and
 *  - the read-only list of rows still unlinked (what a later batch links with the user's yes).
 */

type Db = Pick<Prisma.TransactionClient, 'transaction' | 'recurringTransaction' | 'account' | 'recurringLinkMark'>;

/** A recurrence to check: its row, its kind and the amounts an occurrence dated `day` could carry. */
export interface EquivalentSubject {
  row: {
    id: string;
    accountId: string;
    description: string | null;
    aliases: readonly string[] | null;
    amount: { toNumber(): number } | number;
    /** Months between the occurrence date and the month it refers to (null: the same month). */
    competenceOffsetMonths?: number | null;
    /** The forecast follows the last value (a variable bill): the same-name amount band is wider. */
    followLastAmount?: boolean | null;
    forecastStrategy?: string | null;
    /** Default payer (P44): decides which rows it may take (see matchAdoptable). */
    paidByPersonId?: string | null;
  };
  isIncome: boolean;
  /** Occurrence dates ('YYYY-MM-DD') still to be covered: the months not yet holding a linked occurrence. */
  dueDays: readonly string[];
  /** Amounts the occurrence dated `day` may carry (stored, forecast, discounted); default: the stored amount. */
  expectedAmounts?: (day: string) => number[];
}

export interface Equivalent {
  recurringId: string;
  recurringDescription: string | null;
  /** 'YYYY-MM' of the occurrence's date. */
  month: string;
  /** 'YYYY-MM-DD' the occurrence is (or was) due. */
  dueDate: string;
  transactionId: string;
  transactionDescription: string | null;
  amount: number;
  /** 'YYYY-MM-DD' of the row that is equivalent. */
  date: string;
  accountId: string | null;
  /** The row sits on another account than the recurrence's. */
  differentAccount: boolean;
  /** False for a row of an account that may not stand for the recurrence's (only returned with `includeUnlinkable`). */
  linkable: boolean;
  /** 'YYYY-MM' the row counts for: its competence month, else the month of its date. */
  rowMonth: string;
  /** The row counts for the occurrence's own month (its due month or reference month), not only sits near it. */
  inOwnMonth: boolean;
}

const numberOf = (value: { toNumber(): number } | number): number => (typeof value === 'number' ? value : value.toNumber());

/** 'YYYY-MM-DD' of the last day of the month of `day`. */
export function lastDayOfMonth(day: string): string {
  return `${day.slice(0, 7)}-${String(daysInMonth(Number(day.slice(0, 4)), Number(day.slice(5, 7)))).padStart(2, '0')}`;
}

/**
 * Candidate rows of the job's window (unlinked, from a few days before `due` to the end of its month). Only plain bills:
 * an installment, a refund and an invoice payment are never the occurrence of a recurrence (the manual entry already
 * refuses them; the job and the forecasts now do too). Nor is an entry that covers an event of an employment (P48 08: the
 * vacation launched from the Fluxo is not the salary of the month).
 */
export async function loadAdoptCandidates(
  db: Pick<Prisma.TransactionClient, 'transaction'>,
  params: { householdId: string; from: string; toInclusive: string; accountId?: string; type?: 'INCOME' | 'EXPENSE' },
) {
  const end = new Date(`${addMonthsClamped(`${params.toInclusive.slice(0, 7)}-01`, 1, 1)}T00:00:00.000Z`);
  return db.transaction.findMany({
    where: {
      householdId: params.householdId,
      ...(params.accountId && { accountId: params.accountId }),
      type: params.type ?? { in: ['INCOME', 'EXPENSE'] },
      recurringTransactionId: null,
      isRefund: false,
      installmentId: null,
      payrollEventKey: null,
      AND: [{ OR: [{ totalInstallments: null }, { totalInstallments: { lte: 1 } }] }, notInvoicePaymentWhere()],
      date: { gte: new Date(`${params.from}T00:00:00.000Z`), lt: end },
    },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, accountId: true, type: true, description: true, amount: true, date: true, competenceMonth: true, paidByPersonId: true },
  });
}

/**
 * The accounts that may stand for each account of the household: the cards linked to it (`linkedAccountId`) and the
 * account a card is linked to. Another account of the household (the other person's) is never in the set.
 */
export async function loadOtherAccountIds(db: Pick<Prisma.TransactionClient, 'account'>, householdId: string): Promise<Map<string, Set<string>>> {
  const linked = await db.account.findMany({ where: { householdId, linkedAccountId: { not: null } }, select: { id: true, linkedAccountId: true } });
  const map = new Map<string, Set<string>>();
  const add = (from: string, to: string) => map.set(from, (map.get(from) ?? new Set<string>()).add(to));
  for (const account of linked) {
    if (!account.linkedAccountId) continue;
    add(account.linkedAccountId, account.id);
    add(account.id, account.linkedAccountId);
  }
  return map;
}

/**
 * An occurrence of the recurrence dated in the two months before `due`'s month is still unpaid: it is owed before this one,
 * so a payment near this one is more likely a late payment of that one. Then the payment is never taken from the early part
 * of the month (matchAdoptable `ownMonthStart`), nor linked to the next occurrence.
 */
export async function hasPendingBefore(db: Pick<Prisma.TransactionClient, 'transaction'>, householdId: string, recurringId: string, due: string): Promise<boolean> {
  const monthStart = new Date(`${due.slice(0, 7)}-01T00:00:00.000Z`);
  const from = new Date(`${addMonths(due.slice(0, 7), -2)}-01T00:00:00.000Z`);
  const found = await db.transaction.findFirst({
    where: { householdId, recurringTransactionId: recurringId, paid: false, date: { gte: from, lt: monthStart } },
    select: { id: true },
  });
  return found !== null;
}

/** Ids of the entries the user undid, per recurrence ("desfazer": that pair is never linked again). */
export async function loadRejectedIds(db: Pick<Prisma.TransactionClient, 'recurringLinkMark'>, householdId: string, recurringIds?: readonly string[]): Promise<Map<string, Set<string>>> {
  const rows = await db.recurringLinkMark.findMany({
    where: { householdId, rejected: true, ...(recurringIds && { recurringTransactionId: { in: [...recurringIds] } }) },
    select: { recurringTransactionId: true, transactionId: true },
  });
  const map = new Map<string, Set<string>>();
  for (const row of rows) map.set(row.recurringTransactionId, (map.get(row.recurringTransactionId) ?? new Set<string>()).add(row.transactionId));
  return map;
}

/** Normalized names of the household's OTHER active recurrences (a row named exactly like one of them is theirs). */
export async function loadForeignNames(db: Pick<Prisma.TransactionClient, 'recurringTransaction'>, householdId: string, excludeId?: string | null) {
  const others = await db.recurringTransaction.findMany({
    where: { householdId, isActive: true, ...(excludeId && { id: { not: excludeId } }) },
    select: { id: true, description: true, aliases: true },
  });
  return others.map((o) => ({ id: o.id, keys: recurrenceNameKeys(o.description, o.aliases) }));
}

/**
 * For each occurrence date of each recurrence, the unlinked row that already is that occurrence (none when the charge
 * really is still to come). A row is taken by one occurrence only. Only reads.
 */
export async function findEquivalents(
  db: Db,
  params: { householdId: string; subjects: readonly EquivalentSubject[]; includeUnlinkable?: boolean },
): Promise<Equivalent[]> {
  const subjects = params.subjects.filter((s) => s.dueDays.length > 0);
  if (subjects.length === 0) return [];
  const allDue = subjects.flatMap((s) => s.dueDays);
  const from = allDue.map(adoptWindowStart).reduce((a, b) => (a < b ? a : b));
  const to = lastDayOfMonth(allDue.reduce((a, b) => (a > b ? a : b)));
  const rows = await loadAdoptCandidates(db, { householdId: params.householdId, from, toInclusive: to });
  if (rows.length === 0) return [];
  const candidates = rows.map((r) => ({ ...r, day: dayString(r.date), amountNumber: numberOf(r.amount) }));
  const others = await loadForeignNames(db, params.householdId);
  const otherAccounts = await loadOtherAccountIds(db, params.householdId);
  const rejected = await loadRejectedIds(db, params.householdId, subjects.map((s) => s.row.id));

  const taken = new Set<string>();
  const found: Equivalent[] = [];
  for (const subject of subjects) {
    const names = recurrenceNameKeys(subject.row.description, subject.row.aliases);
    if (names.size === 0) continue;
    const foreignNames = new Set<string>();
    for (const other of others) if (other.id !== subject.row.id) for (const key of other.keys) if (!names.has(key)) foreignNames.add(key);
    const type = subject.isIncome ? 'INCOME' : 'EXPENSE';
    const firstDue = subject.dueDays.reduce((a, b) => (a < b ? a : b));
    // The early part of the month is only open to the earliest occurrence still owed, and only while no occurrence of the month before waits unpaid
    const earlierOwed = await hasPendingBefore(db, params.householdId, subject.row.id, firstDue);
    for (const dueDay of subject.dueDays) {
      const start = adoptWindowStart(dueDay);
      const end = lastDayOfMonth(dueDay);
      const pool = candidates.filter((c) => c.type === type && !taken.has(c.id) && c.day >= start && c.day <= end);
      const adoptable: AdoptCandidate[] = pool.map((c) => ({ id: c.id, description: c.description, amount: c.amountNumber, date: c.day, accountId: c.accountId, competenceMonth: c.competenceMonth, paidByPersonId: c.paidByPersonId }));
      const referenceMonth = referenceMonthOf(localDate(dueDay), subject.row.competenceOffsetMonths ?? null);
      const [best] = matchAdoptable(adoptable, {
        names,
        expectedAmounts: subject.expectedAmounts ? subject.expectedAmounts(dueDay) : [numberOf(subject.row.amount)],
        dueDay,
        foreignNames,
        accountId: subject.row.accountId,
        otherAccountIds: otherAccounts.get(subject.row.accountId),
        rejectedIds: rejected.get(subject.row.id),
        referenceMonth,
        followsLastAmount: followsLastAmount(subject.row),
        ownMonthStart: dueDay === firstDue && !earlierOwed,
        includeUnlinkable: params.includeUnlinkable,
        paidByPersonId: subject.row.paidByPersonId ?? null,
      });
      if (!best) continue;
      const row = pool.find((c) => c.id === best.id)!;
      const rowMonth = row.competenceMonth ?? row.day.slice(0, 7);
      if (best.linkable) taken.add(row.id);
      found.push({
        recurringId: subject.row.id,
        recurringDescription: subject.row.description,
        month: dueDay.slice(0, 7),
        dueDate: dueDay,
        transactionId: row.id,
        transactionDescription: row.description,
        amount: row.amountNumber,
        date: row.day,
        accountId: row.accountId,
        differentAccount: best.differentAccount,
        linkable: best.linkable,
        rowMonth,
        inOwnMonth: rowMonth === dueDay.slice(0, 7) || rowMonth === referenceMonth,
      });
    }
  }
  return found;
}

/**
 * Adds the keys the projections guard with (`<id>:<YYYY-MM>` and `<id>:<YYYY-MM-DD>`) for every covered occurrence. Only
 * rows that may stand for the recurrence cover it. With `byMonth` (the screens that sum a calendar month: the income
 * split, the spreadsheet mirror) only a row that counts for the occurrence's own month covers it: a row paid on 28/11
 * with no month marked is November's spending, so December still owes its occurrence there. The cash flow does not ask
 * for it: the money already left the account whatever month the row counts for.
 */
export function markCovered(generated: Set<string>, found: readonly Equivalent[], options: { byMonth?: boolean } = {}): void {
  for (const f of found) {
    if (!f.linkable) continue;
    if (options.byMonth && !f.inOwnMonth) continue;
    generated.add(`${f.recurringId}:${f.month}`);
    generated.add(`${f.recurringId}:${f.dueDate}`);
  }
}

/**
 * Keys of the occurrences already generated ("<id>:<YYYY-MM-DD>" and "<id>:<YYYY-MM>") for the months from `fromMonth` to
 * `toMonth`: the linked rows dated in them, and those that refer to a month in them by their competence month (an
 * occurrence paid ahead is dated in the month before). A row counts for the month of the occurrence it is: its
 * competence month less the recurrence's offset when it has one (a voucher paid in September for October), else the
 * month of its date. The exact date is kept too, for the recurrences that are not monthly.
 */
export async function loadGeneratedKeys(
  db: Pick<Prisma.TransactionClient, 'transaction'>,
  params: { householdId: string; recurrences: ReadonlyArray<{ id: string; competenceOffsetMonths: number | null }>; fromMonth: string; toMonth: string },
): Promise<Set<string>> {
  const from = new Date(`${params.fromMonth}-01T00:00:00.000Z`);
  const until = new Date(`${addMonths(params.toMonth, 1)}-01T00:00:00.000Z`);
  const offsets = new Map(params.recurrences.map((r) => [r.id, r.competenceOffsetMonths ?? 0]));
  const existing = await db.transaction.findMany({
    where: {
      householdId: params.householdId,
      recurringTransactionId: { in: params.recurrences.map((r) => r.id) },
      // The competence month of a row can be a few months after the occurrence it is (a recurrence offset)
      OR: [{ date: { gte: from, lt: until } }, { competenceMonth: { gte: params.fromMonth, lte: addMonths(params.toMonth, 12) } }],
    },
    select: { recurringTransactionId: true, date: true, competenceMonth: true },
  });
  const generated = new Set<string>();
  for (const t of existing) {
    if (!t.recurringTransactionId) continue;
    const day = dayString(t.date);
    generated.add(`${t.recurringTransactionId}:${day}`);
    const month = t.competenceMonth ? addMonths(t.competenceMonth, -(offsets.get(t.recurringTransactionId) ?? 0)) : day.slice(0, 7);
    generated.add(`${t.recurringTransactionId}:${month}`);
  }
  return generated;
}

/** The day of `month` a monthly recurrence anchored to `anchor` is due. */
function dueInMonth(month: string, anchor: number): string {
  return addMonthsClamped(`${month}-01`, 0, anchor);
}

export interface UnlinkedEquivalent {
  recurringId: string;
  recurringDescription: string;
  month: string;
  dueDate: string;
  transactionId: string;
  transactionDescription: string;
  amount: number;
  date: string;
  accountId: string | null;
  differentAccount: boolean;
  /** False when the row sits on an account that may not stand for the recurrence's (the other person's): reported, never linked. */
  linkable: boolean;
}

/**
 * Read-only: for the current month and the next, the active monthly recurrences whose occurrence was already entered
 * by another path but is not linked to the recurrence (a month already holding a linked occurrence is left out).
 * Nothing is changed: linking them takes the user's yes.
 */
export async function listUnlinkedEquivalents(householdId: string, now: Date | string = localTodayString()): Promise<UnlinkedEquivalent[]> {
  const today = typeof now === 'string' ? now : dayString(now);
  const months = [today.slice(0, 7), addMonths(today.slice(0, 7), 1)];
  const recurrences = await prisma.recurringTransaction.findMany({ where: { householdId, isActive: true, frequency: 'MONTHLY' } });
  if (recurrences.length === 0) return [];
  const batch = await forecastBatch(prisma, recurrences);

  const rangeStart = new Date(`${months[0]}-01T00:00:00.000Z`);
  const rangeEnd = new Date(`${addMonthsClamped(`${months[1]}-01`, 1, 1)}T00:00:00.000Z`);
  const linked = await prisma.transaction.findMany({
    where: { householdId, recurringTransactionId: { in: recurrences.map((r) => r.id) }, OR: [{ date: { gte: rangeStart, lt: rangeEnd } }, { competenceMonth: { in: months } }] },
    select: { recurringTransactionId: true, date: true, competenceMonth: true },
  });
  const occupied = new Set<string>();
  for (const t of linked) {
    if (!t.recurringTransactionId) continue;
    occupied.add(`${t.recurringTransactionId}:${dayString(t.date).slice(0, 7)}`);
    if (t.competenceMonth) occupied.add(`${t.recurringTransactionId}:${t.competenceMonth}`);
  }

  const subjects: EquivalentSubject[] = recurrences.map((r) => {
    const anchor = anchorDayOf(r.startDate);
    const first = dayString(r.nextRunAt).slice(0, 7);
    const start = dayString(r.startDate);
    const end = r.endDate ? dayString(r.endDate) : null;
    const dueDays = months
      .filter((month) => month >= first && !occupied.has(`${r.id}:${month}`))
      .map((month) => dueInMonth(month, anchor))
      .filter((due) => due >= start && (!end || due <= end));
    return {
      row: r,
      isIncome: batch.isIncome(r),
      dueDays,
      expectedAmounts: (day: string) => [r.amount.toNumber(), batch.expected(r, referenceMonthOf(localDate(day), r.competenceOffsetMonths)).amount],
    };
  });
  const found = await findEquivalents(prisma, { householdId, subjects, includeUnlinkable: true });
  return found
    .map((f) => ({ ...f, recurringDescription: f.recurringDescription ?? '', transactionDescription: f.transactionDescription ?? '' }))
    .sort((a, b) => a.month.localeCompare(b.month) || a.recurringDescription.localeCompare(b.recurringDescription));
}
