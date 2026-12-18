import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { ADOPT_DAYS_AFTER, ADOPT_DAYS_BEFORE, adoptWindowStart, followsLastAmount, matchAdoptable } from './recurring-adopt-match.js';
import { recurrenceNameKeys } from './recurring-aliases.js';
import { amountOnDay, earlyDiscountOf } from './early-discount.js';
import { anchorDayOf, dayString, localDate } from './recurring-dates.js';
import { hasPendingBefore, lastDayOfMonth, loadAdoptCandidates, loadForeignNames, loadOtherAccountIds, loadRejectedIds } from './recurring-equivalent.js';
import { linkRowToOccurrence } from './recurring-link-row.js';
import { forecastBatch, localTodayString, referenceMonthOf } from './recurring-forecast.js';
import { monthOccupied } from './recurring-link-entry.js';
import { calculateNextRunDate } from './recurring-transactions.service.js';

/**
 * P34 L3: what the user does with ONE occurrence of a recurrence, the one of `nextRunAt` (the next not generated yet):
 *  - "Pular este mês": the service did not charge. The recurrence moves on without creating an entry and the skip is
 *    kept as history. The forecasts walk from `nextRunAt`, so the occurrence leaves them with it.
 *  - "Já paguei" with an entry that already exists: the candidates are the ones the L1 rule takes for the occurrence
 *    (same rule as the job, the forecasts and the entry typed by hand); linking one makes it the occurrence.
 * Paying now with the planned value is the existing pay-next route.
 */

const lockKey = (recurringId: string) => `recurring:${recurringId}`;

/** The occurrence is no longer the next one (a second tap, the job, a skip): 409 with its own code (P49), nothing created. */
const occurrenceMoved = () => new CodedError('RECURRING_OCCURRENCE_MOVED', 'This occurrence was already generated, paid or skipped');
/** The entry already belongs to a recurrence (this one or another, also when another request linked it meanwhile). */
const linkTaken = () => new CodedError('RECURRING_LINK_TAKEN', 'This transaction already belongs to a recurrence');

/**
 * The occurrence of `due` was already entered. A monthly recurrence has one per month (one dated in it or one that refers to it);
 * any other frequency has no month to guard, so it is the occurrence of that exact date, like the job's own check.
 */
async function occurrenceHeld(
  db: Pick<Prisma.TransactionClient, 'transaction'>,
  householdId: string,
  recurring: { id: string; frequency: string; competenceOffsetMonths: number | null },
  due: string,
): Promise<boolean> {
  if (recurring.frequency === 'MONTHLY') return monthOccupied(db, householdId, recurring.id, due, referenceMonthOf(localDate(due), recurring.competenceOffsetMonths));
  const found = await db.transaction.findFirst({ where: { householdId, recurringTransactionId: recurring.id, date: utcDay(due) }, select: { id: true } });
  return found !== null;
}
const utcDay = (day: string) => new Date(`${day}T00:00:00.000Z`);

async function loadActive(recurringId: string, householdId: string) {
  const recurring = await prisma.recurringTransaction.findFirst({ where: { id: recurringId, householdId } });
  if (!recurring) throw new NotFoundError('Recurring transaction');
  if (!recurring.isActive) throw new CodedError('RECURRING_INACTIVE', 'The recurring transaction is inactive');
  if (recurring.endDate && dayString(recurring.endDate) < dayString(recurring.nextRunAt)) {
    throw new CodedError('RECURRING_ENDED', 'The recurring transaction has ended: there is no occurrence left');
  }
  return recurring;
}

export interface SkipResult {
  skippedDate: string;
  nextRunAt: string;
}

/**
 * Skips the next occurrence. With `dueDate` the call only skips that exact occurrence: a second tap (the recurrence
 * has already moved on) is a 409 and skips nothing more.
 */
export async function skipNextOccurrence(recurringId: string, householdId: string, input: { dueDate?: string } = {}): Promise<SkipResult> {
  const recurring = await loadActive(recurringId, householdId);
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(recurring.id)}))`;
    const current = await tx.recurringTransaction.findFirst({ where: { id: recurringId, householdId }, select: { nextRunAt: true } });
    if (!current) throw new NotFoundError('Recurring transaction');
    const due = dayString(current.nextRunAt);
    if (input.dueDate && input.dueDate !== due) throw occurrenceMoved();
    // A month that already holds an occurrence (an entry linked to it, paid ahead or typed by hand) is not owed: skipping it
    // would leave the entry counted for nothing, and the next date would move past a month that is already settled
    if (await occurrenceHeld(tx, householdId, recurring, due)) {
      throw new CodedError('RECURRING_OCCURRENCE_HELD', 'This occurrence was already entered: there is nothing to skip');
    }
    const nextRunAt = calculateNextRunDate(localDate(due), recurring.frequency, anchorDayOf(recurring.startDate));
    await tx.recurringSkip.create({ data: { householdId, recurringTransactionId: recurringId, dueDate: utcDay(due) } });
    await tx.recurringTransaction.update({ where: { id: recurringId }, data: { nextRunAt } });
    return { skippedDate: due, nextRunAt: dayString(nextRunAt) };
  });
}

export interface UndoSkipResult {
  restoredDate: string;
  nextRunAt: string;
}

/**
 * "Desfazer pulo": the skipped month comes back as the next occurrence. Only while the recurrence still stands right after
 * that skip (nothing was generated, paid or skipped since) and the month has no occurrence meanwhile; else 409 and nothing
 * changes. An unknown date is a 404.
 */
export async function undoSkippedOccurrence(recurringId: string, householdId: string, input: { dueDate: string }): Promise<UndoSkipResult> {
  const recurring = await loadActive(recurringId, householdId);
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(recurring.id)}))`;
    const skip = await tx.recurringSkip.findFirst({ where: { householdId, recurringTransactionId: recurringId, dueDate: utcDay(input.dueDate) }, select: { id: true } });
    if (!skip) throw new NotFoundError('Skipped occurrence');
    const current = await tx.recurringTransaction.findFirst({ where: { id: recurringId, householdId }, select: { nextRunAt: true } });
    if (!current) throw new NotFoundError('Recurring transaction');
    const after = calculateNextRunDate(localDate(input.dueDate), recurring.frequency, anchorDayOf(recurring.startDate));
    if (dayString(current.nextRunAt) !== dayString(after)) throw new CodedError('RECURRING_SKIP_NOT_LATEST', 'The recurrence already moved past this month: only the latest skip can be undone');
    if (await occurrenceHeld(tx, householdId, recurring, input.dueDate)) {
      throw new CodedError('RECURRING_OCCURRENCE_HELD', 'This occurrence was already entered');
    }
    await tx.recurringSkip.delete({ where: { id: skip.id } });
    await tx.recurringTransaction.update({ where: { id: recurringId }, data: { nextRunAt: localDate(input.dueDate) } });
    return { restoredDate: input.dueDate, nextRunAt: input.dueDate };
  });
}

export interface OccurrenceCandidate {
  transactionId: string;
  description: string | null;
  amount: number;
  /** 'YYYY-MM-DD' */
  date: string;
  paid: boolean;
  accountId: string | null;
  accountName: string | null;
  /** The entry sits on another account than the recurrence's. */
  differentAccount: boolean;
}

export interface OccurrenceCandidates {
  /** 'YYYY-MM-DD' of the occurrence the candidates are for (the next one). */
  dueDate: string;
  candidates: OccurrenceCandidate[];
}

/** A short list: more than this is not a choice anymore. */
const MAX_CANDIDATES = 5;

/** The unlinked entries the L1 rule takes for the next occurrence of the recurrence, best first. Only reads. */
export async function listOccurrenceCandidates(recurringId: string, householdId: string): Promise<OccurrenceCandidates> {
  const recurring = await loadActive(recurringId, householdId);
  const due = dayString(recurring.nextRunAt);
  const none = { dueDate: due, candidates: [] };
  const names = recurrenceNameKeys(recurring.description, recurring.aliases);
  if (names.size === 0) return none;

  const batch = await forecastBatch(prisma, [recurring]);
  const isIncome = batch.isIncome(recurring);
  const reference = referenceMonthOf(localDate(due), recurring.competenceOffsetMonths);
  if (await occurrenceHeld(prisma, householdId, recurring, due)) return none;

  const rows = await loadAdoptCandidates(prisma, { householdId, from: adoptWindowStart(due), toInclusive: due, type: isIncome ? 'INCOME' : 'EXPENSE' });
  if (rows.length === 0) return none;
  const others = await loadForeignNames(prisma, householdId, recurring.id);
  const foreignNames = new Set<string>();
  for (const other of others) for (const key of other.keys) if (!names.has(key)) foreignNames.add(key);

  const full = batch.expected(recurring, reference).amount;
  const otherAccounts = await loadOtherAccountIds(prisma, householdId);
  const rejected = await loadRejectedIds(prisma, householdId, [recurring.id]);
  const ranked = matchAdoptable(
    rows.map((r) => ({ id: r.id, description: r.description, amount: r.amount.toNumber(), date: dayString(r.date), accountId: r.accountId, competenceMonth: r.competenceMonth, paidByPersonId: r.paidByPersonId })),
    {
      names,
      expectedAmounts: [recurring.amount.toNumber(), full, amountOnDay(full, earlyDiscountOf(recurring), due, localTodayString())],
      dueDay: due,
      foreignNames,
      accountId: recurring.accountId,
      otherAccountIds: otherAccounts.get(recurring.accountId),
      rejectedIds: rejected.get(recurring.id),
      referenceMonth: reference,
      followsLastAmount: followsLastAmount(recurring),
      ownMonthStart: recurring.frequency === 'MONTHLY' && !(await hasPendingBefore(prisma, householdId, recurring.id, due)),
      paidByPersonId: recurring.paidByPersonId,
    },
  ).slice(0, MAX_CANDIDATES);
  if (ranked.length === 0) return none;

  const details = await prisma.transaction.findMany({
    where: { householdId, id: { in: ranked.map((r) => r.id) } },
    select: { id: true, paid: true, account: { select: { name: true } } },
  });
  const byId = new Map(details.map((d) => [d.id, d]));
  const rowById = new Map(rows.map((r) => [r.id, r]));
  return {
    dueDate: due,
    candidates: ranked.map((match) => {
      const row = rowById.get(match.id)!;
      return {
        transactionId: row.id,
        description: row.description,
        amount: row.amount.toNumber(),
        date: dayString(row.date),
        paid: byId.get(row.id)?.paid ?? false,
        accountId: row.accountId,
        accountName: byId.get(row.id)?.account?.name ?? null,
        differentAccount: match.differentAccount,
      };
    }),
  };
}

export interface LinkResult {
  transaction: { id: string; recurringTransactionId: string | null };
  /** 'YYYY-MM-DD' the recurrence moved on to. */
  nextRunAt: string;
}

/**
 * Makes an entry that already exists the next occurrence of the recurrence: links it (its amount stays what was paid;
 * the planned amount becomes the forecast of the month), applies the default split like the job's adoption does and moves
 * the recurrence on, so the job of the due day creates nothing more for the month.
 */
export async function linkExistingToOccurrence(recurringId: string, householdId: string, input: { transactionId: string }): Promise<LinkResult> {
  const recurring = await loadActive(recurringId, householdId);
  const entry = await prisma.transaction.findFirst({ where: { id: input.transactionId, householdId } });
  if (!entry) throw new NotFoundError('Transaction');
  if (entry.recurringTransactionId) throw linkTaken();
  const batch = await forecastBatch(prisma, [recurring]);
  const isIncome = batch.isIncome(recurring);
  assertCanBeOccurrence(entry, recurring, isIncome);

  const due = dayString(recurring.nextRunAt);
  const reference = referenceMonthOf(localDate(due), recurring.competenceOffsetMonths);
  const full = batch.expected(recurring, reference).amount;
  const entryDay = dayString(entry.date);
  // The same window as the rule, but the user chose this entry: for a monthly recurrence any day of the occurrence's month does
  // (a bill due on the 10th and paid on the 1st), from ADOPT_DAYS_BEFORE before when that is earlier; others keep the strict window
  const monthly = recurring.frequency === 'MONTHLY';
  const offsetDays = Math.round((Date.parse(`${entryDay}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000);
  const tooEarly = monthly ? entryDay < adoptWindowStart(due) : offsetDays < -ADOPT_DAYS_BEFORE;
  const tooLate = monthly ? entryDay > lastDayOfMonth(due) : offsetDays > ADOPT_DAYS_AFTER;
  if (tooEarly || tooLate) {
    throw new CodedError('RECURRING_LINK_TOO_FAR', 'The entry is dated too far from the due date: it is not this occurrence');
  }

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(recurring.id)}))`;
    const current = await tx.recurringTransaction.findFirst({ where: { id: recurringId, householdId }, select: { nextRunAt: true } });
    if (!current || dayString(current.nextRunAt) !== due) throw occurrenceMoved();
    if (await occurrenceHeld(tx, householdId, recurring, due)) throw new CodedError('RECURRING_OCCURRENCE_HELD', 'This month already has an occurrence of the recurrence');
    const nextRunAt = await linkAndAdvanceInTx(tx, { householdId, recurring, entry: { id: entry.id, day: entryDay, competenceMonth: entry.competenceMonth }, due, reference, full });
    return { transaction: { id: entry.id, recurringTransactionId: recurring.id }, nextRunAt };
  });
}

type ActiveRecurrence = Awaited<ReturnType<typeof loadActive>>;

/** What may be the occurrence of a recurrence: the same kind, a plain entry (no refund, installment or invoice payment), the same payer. */
function assertCanBeOccurrence(
  entry: { type: string; isRefund: boolean; installmentId: string | null; totalInstallments: number | null; attachmentUrl: string | null; invoicePaymentAccountId?: string | null; paidByPersonId: string | null },
  recurring: Pick<ActiveRecurrence, 'paidByPersonId'>,
  isIncome: boolean,
): void {
  if (entry.type !== (isIncome ? 'INCOME' : 'EXPENSE')) throw new CodedError('RECURRING_LINK_KIND_MISMATCH', 'The transaction is not the same kind as the recurrence');
  if (entry.isRefund || entry.installmentId || (entry.totalInstallments ?? 0) > 1 || isInvoicePayment(entry)) {
    throw new CodedError('RECURRING_LINK_NOT_ALLOWED', 'A refund, an installment or an invoice payment cannot be an occurrence of a recurrence');
  }
  // P44 L4: an entry paid by a person is only the occurrence of a recurrence with that same payer, and the other way round
  if ((entry.paidByPersonId ?? null) !== (recurring.paidByPersonId ?? null)) {
    throw new CodedError('RECURRING_LINK_PAYER_MISMATCH', 'The payer of this entry is not the payer of the recurrence: they cannot be linked');
  }
}

/**
 * Links the entry as the occurrence of `due` (linkRowToOccurrence: planned amount, competence month, mark, default split)
 * and moves the recurrence on, remembering where from so the undo puts it back. Inside the transaction holding the lock.
 * @returns 'YYYY-MM-DD' the recurrence moved on to
 */
async function linkAndAdvanceInTx(
  tx: Prisma.TransactionClient,
  params: { householdId: string; recurring: ActiveRecurrence; entry: { id: string; day: string; competenceMonth: string | null }; due: string; reference: string; full: number },
): Promise<string> {
  const { householdId, recurring, entry, due, reference, full } = params;
  const nextRunAt = calculateNextRunDate(localDate(due), recurring.frequency, anchorDayOf(recurring.startDate));
  const linked = await linkRowToOccurrence(tx, {
    householdId,
    recurringId: recurring.id,
    entry,
    due,
    reference,
    plannedAmount: full,
    advance: { from: due, to: dayString(nextRunAt) },
  });
  if (!linked) throw linkTaken();
  await tx.recurringTransaction.update({ where: { id: recurring.id }, data: { lastRunDate: localDate(due), nextRunAt } });
  return dayString(nextRunAt);
}

/**
 * P48 07: "Lançar a partir deste" in the cash flow. The entry typed in the form IS the next occurrence of the recurrence,
 * whatever its date and amount (the user said so): it is created and linked in ONE database transaction (POST
 * /transactions with `occurrenceOf`), through the same link as "Já paguei" (linkAndAdvanceInTx). Three steps:
 *  1. `prepareOccurrenceLaunch`, before the transaction: the recurrence is active and still stands on `dueDate`;
 *  2. `lockOccurrenceLaunchInTx`, first thing inside it: the recurrence lock, then the same checks again (a second tap or
 *     the job may have moved it meanwhile) and the month not held by another entry;
 *  3. `linkLaunchedInTx`, after the row is written: the entry may be the occurrence, then link and advance.
 * Any refusal rolls the whole transaction back: no loose entry.
 */
export interface OccurrenceLaunch {
  recurring: ActiveRecurrence;
  due: string;
  reference: string;
  /** The full forecast of the occurrence: the planned amount of the entry. */
  full: number;
  isIncome: boolean;
}


export async function prepareOccurrenceLaunch(householdId: string, input: { recurringId: string; dueDate: string }): Promise<OccurrenceLaunch> {
  // Unknown or of another household: 404; inactive or ended: 400 (loadActive, the same answers as "Já paguei")
  const recurring = await loadActive(input.recurringId, householdId);
  const due = dayString(recurring.nextRunAt);
  if (input.dueDate !== due) throw occurrenceMoved();
  const batch = await forecastBatch(prisma, [recurring]);
  const reference = referenceMonthOf(localDate(due), recurring.competenceOffsetMonths);
  return { recurring, due, reference, full: batch.expected(recurring, reference).amount, isIncome: batch.isIncome(recurring) };
}

export async function lockOccurrenceLaunchInTx(tx: Prisma.TransactionClient, householdId: string, launch: OccurrenceLaunch): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(launch.recurring.id)}))`;
  const current = await tx.recurringTransaction.findFirst({ where: { id: launch.recurring.id, householdId }, select: { nextRunAt: true, isActive: true } });
  if (!current) throw new NotFoundError('Recurring transaction');
  if (!current.isActive || dayString(current.nextRunAt) !== launch.due) throw occurrenceMoved();
  // The month already has an entry linked to the recurrence (linked by hand or by similarity): it is not owed again
  if (await occurrenceHeld(tx, householdId, launch.recurring, launch.due)) {
    throw new CodedError('RECURRING_OCCURRENCE_HELD', 'This month already has an occurrence of the recurrence');
  }
}

/** @returns 'YYYY-MM-DD' the recurrence moved on to */
export async function linkLaunchedInTx(tx: Prisma.TransactionClient, householdId: string, launch: OccurrenceLaunch, transactionId: string): Promise<string> {
  const entry = await tx.transaction.findFirst({ where: { id: transactionId, householdId } });
  if (!entry) throw new NotFoundError('Transaction');
  // The same refusals as "Já paguei" (another kind, a refund or installment, another payer): the whole creation rolls back
  assertCanBeOccurrence(entry, launch.recurring, launch.isIncome);
  return linkAndAdvanceInTx(tx, {
    householdId,
    recurring: launch.recurring,
    entry: { id: entry.id, day: dayString(entry.date), competenceMonth: entry.competenceMonth },
    due: launch.due,
    reference: launch.reference,
    full: launch.full,
  });
}
