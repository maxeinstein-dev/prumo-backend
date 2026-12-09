import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { addMonths } from '../../shared/utils/competence.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { adoptWindowStart, matchAdoptable } from './recurring-adopt-match.js';
import { recurrenceNameKeys } from './recurring-aliases.js';
import { addMonthsClamped, anchorDayOf, dayString, localDate, monthBoundsUtc } from './recurring-dates.js';
import { lastDayOfMonth, loadForeignNames, loadOtherAccountIds, loadRejectedIds } from './recurring-equivalent.js';
import { linkRowToOccurrence } from './recurring-link-row.js';
import { forecastBatch, referenceMonthOf } from './recurring-forecast.js';

/**
 * P34 L1: an entry typed by hand AFTER the recurrence exists is linked to the occurrence it already is (decision 1: link
 * on its own, the screen offers "desfazer" through PATCH /transactions/:id with recurringTransactionId null). The rule is
 * the job's (recurring-adopt-match.ts), so the job of the due day finds the month occupied and creates nothing.
 */
export interface LinkedRecurring {
  id: string;
  description: string | null;
  /** The entry sits on another account than the recurrence's (the screen warns). */
  differentAccount: boolean;
}

type Db = Pick<Prisma.TransactionClient, 'transaction'>;

/** A month already holds an occurrence of the recurrence: one dated in it, or one that refers to it by competence month. */
async function monthOccupied(db: Db, householdId: string, recurringId: string, due: string, referenceMonth: string): Promise<boolean> {
  const { start, end } = monthBoundsUtc(due);
  const found = await db.transaction.findFirst({
    where: { householdId, recurringTransactionId: recurringId, OR: [{ date: { gte: start, lt: end } }, { competenceMonth: referenceMonth }] },
    select: { id: true },
  });
  return found !== null;
}

/** An occurrence of the recurrence dated in the two months before `due`'s month is still unpaid: it is owed before this one. */
async function pendingBefore(db: Db, householdId: string, recurringId: string, due: string): Promise<boolean> {
  const monthStart = new Date(`${due.slice(0, 7)}-01T00:00:00.000Z`);
  const from = new Date(`${addMonths(due.slice(0, 7), -2)}-01T00:00:00.000Z`);
  const found = await db.transaction.findFirst({
    where: { householdId, recurringTransactionId: recurringId, paid: false, date: { gte: from, lt: monthStart } },
    select: { id: true },
  });
  return found !== null;
}

const dayDistance = (a: string, b: string): number =>
  Math.abs(Date.UTC(Number(a.slice(0, 4)), Number(a.slice(5, 7)) - 1, Number(a.slice(8, 10))) - Date.UTC(Number(b.slice(0, 4)), Number(b.slice(5, 7)) - 1, Number(b.slice(8, 10)))) / 86_400_000;

/**
 * Links the stored entry to the recurrence occurrence it already is, if any. Never throws for "no match": returns null.
 * Only plain INCOME/EXPENSE rows with a description are looked at (not refunds, installments or invoice payments).
 */
export async function linkEntryToRecurrence(householdId: string, transactionId: string): Promise<LinkedRecurring | null> {
  const entry = await prisma.transaction.findFirst({ where: { id: transactionId, householdId } });
  if (!entry || entry.recurringTransactionId || !entry.description?.trim()) return null;
  if (entry.type !== 'INCOME' && entry.type !== 'EXPENSE') return null;
  if (entry.isRefund || entry.installmentId || (entry.totalInstallments ?? 0) > 1 || isInvoicePayment(entry)) return null;

  const recurrences = await prisma.recurringTransaction.findMany({ where: { householdId, isActive: true, frequency: 'MONTHLY' } });
  if (recurrences.length === 0) return null;
  const batch = await forecastBatch(prisma, recurrences);
  const others = await loadForeignNames(prisma, householdId);
  const otherAccounts = await loadOtherAccountIds(prisma, householdId);
  const rejected = await loadRejectedIds(prisma, householdId, recurrences.map((r) => r.id));
  const day = dayString(entry.date);
  const amount = entry.amount.toNumber();
  const months = [day.slice(0, 7), addMonths(day.slice(0, 7), 1)];

  const options: Array<{ rec: (typeof recurrences)[number]; due: string; differentAccount: boolean; full: number }> = [];
  for (const rec of recurrences) {
    if (batch.isIncome(rec) !== (entry.type === 'INCOME')) continue;
    const names = recurrenceNameKeys(rec.description, rec.aliases);
    if (names.size === 0) continue;
    const foreignNames = new Set<string>();
    for (const other of others) if (other.id !== rec.id) for (const key of other.keys) if (!names.has(key)) foreignNames.add(key);
    const first = dayString(rec.nextRunAt).slice(0, 7);
    const start = dayString(rec.startDate);
    const end = rec.endDate ? dayString(rec.endDate) : null;
    for (const month of months) {
      if (month < first) continue; // the job already went past it
      // An occurrence before this one that nobody generated or settled yet (the recurrence still stands on it) is owed
      // first: the entry is more likely a late payment of it than the next month's, so it is left unlinked
      if (month > first) continue;
      const due = addMonthsClamped(`${month}-01`, 0, anchorDayOf(rec.startDate));
      if (due < start || (end && due > end)) continue;
      const reference = referenceMonthOf(localDate(due), rec.competenceOffsetMonths);
      const full = batch.expected(rec, reference).amount;
      // The pool of the rule: from a few days before the due day to the end of its month
      if (day < adoptWindowStart(due) || day > lastDayOfMonth(due)) continue;
      const [match] = matchAdoptable([{ id: entry.id, description: entry.description, amount, date: day, accountId: entry.accountId, competenceMonth: entry.competenceMonth }], {
        names,
        expectedAmounts: [rec.amount.toNumber(), full],
        dueDay: due,
        foreignNames,
        accountId: rec.accountId,
        otherAccountIds: otherAccounts.get(rec.accountId),
        rejectedIds: rejected.get(rec.id),
        referenceMonth: reference,
      });
      if (!match) continue;
      if (await monthOccupied(prisma, householdId, rec.id, due, reference)) continue;
      if (await pendingBefore(prisma, householdId, rec.id, due)) continue; // a generated occurrence of the month before is still unpaid
      options.push({ rec, due, differentAccount: match.differentAccount, full });
      break; // the earliest free month of this recurrence
    }
  }
  if (options.length === 0) return null;
  options.sort((a, b) => Number(a.differentAccount) - Number(b.differentAccount) || dayDistance(a.due, day) - dayDistance(b.due, day) || a.due.localeCompare(b.due));

  for (const option of options) {
    const { rec, due, full } = option;
    const reference = referenceMonthOf(localDate(due), rec.competenceOffsetMonths);
    const linked = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`recurring:${rec.id}`}))`;
      if (await monthOccupied(tx, householdId, rec.id, due, reference)) return false;
      return linkRowToOccurrence(tx, {
        householdId,
        recurringId: rec.id,
        entry: { id: entry.id, day, competenceMonth: entry.competenceMonth },
        due,
        reference,
        plannedAmount: full,
      });
    });
    if (linked) return { id: rec.id, description: rec.description, differentAccount: option.differentAccount };
  }
  return null;
}
