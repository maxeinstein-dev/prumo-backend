import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors/index.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { adoptWindowStart, matchAdoptable } from './recurring-adopt-match.js';
import { recurrenceNameKeys } from './recurring-aliases.js';
import { amountOnDay, earlyDiscountOf } from './early-discount.js';
import { applyDefaultSharesInTx } from './recurring-default-shares.js';
import { anchorDayOf, dayString, localDate } from './recurring-dates.js';
import { loadAdoptCandidates, loadForeignNames } from './recurring-equivalent.js';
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
const utcDay = (day: string) => new Date(`${day}T00:00:00.000Z`);

async function loadActive(recurringId: string, householdId: string) {
  const recurring = await prisma.recurringTransaction.findFirst({ where: { id: recurringId, householdId } });
  if (!recurring) throw new NotFoundError('Recurring transaction');
  if (!recurring.isActive) throw new BadRequestError('The recurring transaction is inactive');
  if (recurring.endDate && dayString(recurring.endDate) < dayString(recurring.nextRunAt)) {
    throw new BadRequestError('The recurring transaction has ended: there is no occurrence left');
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
    if (input.dueDate && input.dueDate !== due) throw new ConflictError('This occurrence was already generated, paid or skipped');
    const nextRunAt = calculateNextRunDate(localDate(due), recurring.frequency, anchorDayOf(recurring.startDate));
    await tx.recurringSkip.create({ data: { householdId, recurringTransactionId: recurringId, dueDate: utcDay(due) } });
    await tx.recurringTransaction.update({ where: { id: recurringId }, data: { nextRunAt } });
    return { skippedDate: due, nextRunAt: dayString(nextRunAt) };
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
  if (await monthOccupied(prisma, householdId, recurring.id, due, reference)) return none;

  const rows = await loadAdoptCandidates(prisma, { householdId, from: adoptWindowStart(due), toInclusive: due, type: isIncome ? 'INCOME' : 'EXPENSE' });
  if (rows.length === 0) return none;
  const others = await loadForeignNames(prisma, householdId, recurring.id);
  const foreignNames = new Set<string>();
  for (const other of others) for (const key of other.keys) if (!names.has(key)) foreignNames.add(key);

  const full = batch.expected(recurring, reference).amount;
  const ranked = matchAdoptable(
    rows.map((r) => ({ id: r.id, description: r.description, amount: r.amount.toNumber(), date: dayString(r.date), accountId: r.accountId })),
    { names, expectedAmounts: [recurring.amount.toNumber(), full, amountOnDay(full, earlyDiscountOf(recurring), due, localTodayString())], dueDay: due, foreignNames, accountId: recurring.accountId },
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
  if (entry.recurringTransactionId) throw new ConflictError('This transaction already belongs to a recurrence');
  const batch = await forecastBatch(prisma, [recurring]);
  const isIncome = batch.isIncome(recurring);
  if (entry.type !== (isIncome ? 'INCOME' : 'EXPENSE')) throw new BadRequestError('The transaction is not the same kind as the recurrence');
  if (entry.isRefund || entry.installmentId || (entry.totalInstallments ?? 0) > 1 || isInvoicePayment(entry)) {
    throw new BadRequestError('A refund, an installment or an invoice payment cannot be an occurrence of a recurrence');
  }

  const due = dayString(recurring.nextRunAt);
  const reference = referenceMonthOf(localDate(due), recurring.competenceOffsetMonths);
  const full = batch.expected(recurring, reference).amount;
  const entryDay = dayString(entry.date);

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(recurring.id)}))`;
    const current = await tx.recurringTransaction.findFirst({ where: { id: recurringId, householdId }, select: { nextRunAt: true } });
    if (!current || dayString(current.nextRunAt) !== due) throw new ConflictError('This occurrence was already generated, paid or skipped');
    if (await monthOccupied(tx, householdId, recurring.id, due, reference)) throw new ConflictError('This month already has an occurrence of the recurrence');
    const updated = await tx.transaction.updateMany({
      where: { id: entry.id, householdId, recurringTransactionId: null },
      data: {
        recurringTransactionId: recurring.id,
        plannedAmount: new Prisma.Decimal(full),
        // Dated outside the occurrence's month (paid early): the job's guard finds it by the month it refers to
        ...(entryDay.slice(0, 7) !== due.slice(0, 7) && entry.competenceMonth == null && { competenceMonth: reference }),
      },
    });
    if (updated.count !== 1) throw new ConflictError('This transaction already belongs to a recurrence');
    const row = await tx.transaction.findFirst({ where: { id: entry.id, householdId } });
    if (row) await applyDefaultSharesInTx(tx, householdId, recurring.id, row);
    const nextRunAt = calculateNextRunDate(localDate(due), recurring.frequency, anchorDayOf(recurring.startDate));
    await tx.recurringTransaction.update({ where: { id: recurringId }, data: { lastRunDate: localDate(due), nextRunAt } });
    return { transaction: { id: entry.id, recurringTransactionId: recurring.id }, nextRunAt: dayString(nextRunAt) };
  });
}
