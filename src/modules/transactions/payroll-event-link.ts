/**
 * P48 08: an income that covers a forecast event of an employment (13th installment, vacation, FGTS birthday withdrawal),
 * from "Lançar a partir deste" in the Fluxo. POST /transactions with `payrollEvent: { employmentId, key }`:
 *  1. `preparePayrollEventLaunch`, before the database transaction: the employment is of the household (404) and its
 *     calculation has an event with that key, past ones included (400 PAYROLL_EVENT_UNKNOWN). Its net is the forecast;
 *  2. `lockPayrollEventInTx`, first thing inside it: the employment lock, then no other entry covers the event (409
 *     PAYROLL_EVENT_COVERED; the unique index on the two columns backs it);
 *  3. `markPayrollEventInTx`, after the row is written: the two columns and the forecast in `plannedAmount`.
 * Any refusal rolls the whole transaction back: nothing is created. The calculation of the employment never changes.
 * Undo is PATCH /transactions/:id with `payrollEvent: null` (`payrollEventCleared`) or deleting the entry.
 * P48 09, "Já recebi": PATCH /transactions/:id with `payrollEvent: { employmentId, key }` links an income that already
 * exists by the same three steps (`assertPlainIncomeForPayrollEvent` first: 400 PAYROLL_EVENT_NOT_PLAIN_INCOME).
 */
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { payrollEventOfKey } from '../payroll/payroll-events.js';
import { employmentInclude, toEmploymentData } from '../payroll/payroll.links.js';

export interface PayrollEventRefInput {
  employmentId: string;
  key: string;
}

export interface PayrollEventLaunch {
  employmentId: string;
  key: string;
  /** The net the employment calculates for the event: the "previsto" of the entry. */
  plannedCents: number;
}

const covered = () => new CodedError('PAYROLL_EVENT_COVERED', 'Another entry already covers this event of the employment');

export async function preparePayrollEventLaunch(householdId: string, ref: PayrollEventRefInput): Promise<PayrollEventLaunch> {
  const row = await prisma.employment.findFirst({ where: { id: ref.employmentId, householdId }, include: employmentInclude });
  if (!row) throw new NotFoundError('Employment');
  const event = payrollEventOfKey(toEmploymentData(row), ref.key);
  if (!event) throw new CodedError('PAYROLL_EVENT_UNKNOWN', 'The employment has no such event (13th, vacation or FGTS birthday withdrawal)');
  return { employmentId: ref.employmentId, key: ref.key, plannedCents: event.netCents };
}

/** `exceptTransactionId` (P48 09, "Já recebi"): the entry being linked does not count as taking the event. */
export async function lockPayrollEventInTx(tx: Prisma.TransactionClient, householdId: string, launch: PayrollEventLaunch, exceptTransactionId?: string): Promise<void> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM employments WHERE id = ${launch.employmentId}::uuid AND household_id = ${householdId}::uuid FOR UPDATE`;
  if (locked.length === 0) throw new NotFoundError('Employment');
  const taken = await tx.transaction.findFirst({
    where: { payrollEmploymentId: launch.employmentId, payrollEventKey: launch.key, ...(exceptTransactionId ? { id: { not: exceptTransactionId } } : {}) },
    select: { id: true },
  });
  if (taken) throw covered();
}

export async function markPayrollEventInTx(tx: Prisma.TransactionClient, launch: PayrollEventLaunch, transactionId: string): Promise<void> {
  await tx.transaction.update({
    where: { id: transactionId },
    data: { payrollEmploymentId: launch.employmentId, payrollEventKey: launch.key, plannedAmount: new Prisma.Decimal(launch.plannedCents).div(100) },
  });
}

/** A unique violation on the two columns (two saves at once that both passed the check) is the same 409. */
export function asPayrollEventConflict(error: unknown): unknown {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' && JSON.stringify(error.meta ?? {}).includes('payroll')) {
    return covered();
  }
  return error;
}

/**
 * The columns PATCH /transactions/:id writes with `payrollEvent: null`: the entry stops covering the event, and its
 * forecast goes with it unless it is also the occurrence of a recurrence (whose forecast the column also keeps).
 */
export function payrollEventCleared(existing: { recurringTransactionId: string | null }) {
  return {
    payrollEmploymentId: null,
    payrollEventKey: null,
    ...(existing.recurringTransactionId ? {} : { plannedAmount: null }),
  };
}

/**
 * P48 09: only a plain income covers an event: an income that is not a refund and is not the occurrence of a recurrence
 * (whose forecast `plannedAmount` already keeps).
 */
export function assertPlainIncomeForPayrollEvent(row: { type: string; isRefund: boolean; recurringTransactionId: string | null }): void {
  if (row.type !== 'INCOME' || row.isRefund || row.recurringTransactionId) {
    throw new CodedError('PAYROLL_EVENT_NOT_PLAIN_INCOME', 'Only an income that is not a refund nor linked to a recurrence covers an event of the employment');
  }
}
