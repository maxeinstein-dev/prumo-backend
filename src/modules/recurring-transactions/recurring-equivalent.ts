import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { addMonths } from '../../shared/utils/competence.js';
import { adoptWindowStart, matchAdoptable, type AdoptCandidate } from './recurring-adopt-match.js';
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

type Db = Pick<Prisma.TransactionClient, 'transaction' | 'recurringTransaction'>;

/** A recurrence to check: its row, its kind and the amounts an occurrence dated `day` could carry. */
export interface EquivalentSubject {
  row: {
    id: string;
    accountId: string;
    description: string | null;
    aliases: readonly string[] | null;
    amount: { toNumber(): number } | number;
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
}

const numberOf = (value: { toNumber(): number } | number): number => (typeof value === 'number' ? value : value.toNumber());

/** 'YYYY-MM-DD' of the last day of the month of `day`. */
export function lastDayOfMonth(day: string): string {
  return `${day.slice(0, 7)}-${String(daysInMonth(Number(day.slice(0, 4)), Number(day.slice(5, 7)))).padStart(2, '0')}`;
}

/** Candidate rows of the job's window (unlinked, from a few days before `due` to the end of its month). */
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
      date: { gte: new Date(`${params.from}T00:00:00.000Z`), lt: end },
    },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, accountId: true, type: true, description: true, amount: true, date: true },
  });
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
export async function findEquivalents(db: Db, params: { householdId: string; subjects: readonly EquivalentSubject[] }): Promise<Equivalent[]> {
  const subjects = params.subjects.filter((s) => s.dueDays.length > 0);
  if (subjects.length === 0) return [];
  const allDue = subjects.flatMap((s) => s.dueDays);
  const from = allDue.map(adoptWindowStart).reduce((a, b) => (a < b ? a : b));
  const to = lastDayOfMonth(allDue.reduce((a, b) => (a > b ? a : b)));
  const rows = await loadAdoptCandidates(db, { householdId: params.householdId, from, toInclusive: to });
  if (rows.length === 0) return [];
  const candidates = rows.map((r) => ({ ...r, day: dayString(r.date), amountNumber: numberOf(r.amount) }));
  const others = await loadForeignNames(db, params.householdId);

  const taken = new Set<string>();
  const found: Equivalent[] = [];
  for (const subject of subjects) {
    const names = recurrenceNameKeys(subject.row.description, subject.row.aliases);
    if (names.size === 0) continue;
    const foreignNames = new Set<string>();
    for (const other of others) if (other.id !== subject.row.id) for (const key of other.keys) if (!names.has(key)) foreignNames.add(key);
    const type = subject.isIncome ? 'INCOME' : 'EXPENSE';
    for (const dueDay of subject.dueDays) {
      const start = adoptWindowStart(dueDay);
      const end = lastDayOfMonth(dueDay);
      const pool = candidates.filter((c) => c.type === type && !taken.has(c.id) && c.day >= start && c.day <= end);
      const adoptable: AdoptCandidate[] = pool.map((c) => ({ id: c.id, description: c.description, amount: c.amountNumber, date: c.day, accountId: c.accountId }));
      const [best] = matchAdoptable(adoptable, {
        names,
        expectedAmounts: subject.expectedAmounts ? subject.expectedAmounts(dueDay) : [numberOf(subject.row.amount)],
        dueDay,
        foreignNames,
        accountId: subject.row.accountId,
      });
      if (!best) continue;
      const row = pool.find((c) => c.id === best.id)!;
      taken.add(row.id);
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
      });
    }
  }
  return found;
}

/** Adds the keys the projections guard with (`<id>:<YYYY-MM>` and `<id>:<YYYY-MM-DD>`) for every covered occurrence. */
export function markCovered(generated: Set<string>, found: readonly Equivalent[]): void {
  for (const f of found) {
    generated.add(`${f.recurringId}:${f.month}`);
    generated.add(`${f.recurringId}:${f.dueDate}`);
  }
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
  const found = await findEquivalents(prisma, { householdId, subjects });
  return found
    .map((f) => ({ ...f, recurringDescription: f.recurringDescription ?? '', transactionDescription: f.transactionDescription ?? '' }))
    .sort((a, b) => a.month.localeCompare(b.month) || a.recurringDescription.localeCompare(b.recurringDescription));
}
