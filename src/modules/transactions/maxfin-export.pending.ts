/**
 * The occurrences the recurrences have not generated yet, as rows of the spreadsheet mirror. The job generates a bill
 * only on its due date, so without these a bill due later in the month (the condo fee on the 10th) would be missing from
 * the mirror, while the user's tab already lists it as forecast. The projection is the cash flow's own
 * (`recurrenceEvents`): same dates, same expected amounts, and a month that already holds an occurrence of the
 * recurrence (generated or adopted) is not counted again.
 */
import { prisma } from '../../shared/db/prisma.js';
import { addMonths } from '../../shared/utils/competence.js';
import type { CashFlowEventInput } from '../dashboard/cash-flow.js';
import { recurrenceEvents } from '../dashboard/cash-flow.loader.js';
import { localTodayString } from '../recurring-transactions/recurring-forecast.js';
import type { MaxFinExportDb } from './maxfin-export.loader.js';
import { loadProjectedSavings } from './maxfin-export.savings.js';
import type { MaxFinExportTransaction } from './maxfin-export.js';

export interface PendingRecurrence {
  id: string;
  categoryName: string;
  competenceOffsetMonths: number | null;
}

/** Open forecast rows from the projected recurrence events (other events and zero amounts are left out). */
export function pendingRowsFromEvents(events: readonly CashFlowEventInput[], recurrences: readonly PendingRecurrence[]): MaxFinExportTransaction[] {
  const byId = new Map(recurrences.map((r) => [r.id, r]));
  const rows: MaxFinExportTransaction[] = [];
  for (const event of events) {
    const recurrence = event.source === 'recurrence' ? byId.get(event.sourceId) : undefined;
    if (!recurrence || event.amountCents === 0) continue;
    // The projection carries the discounted amount while an early-payment discount can still be had; the sheet's
    // "previsto" is the full one (the discount shows later, as the difference once paid)
    const amount = event.earlyDiscount ? Math.abs(event.earlyDiscount.fullAmount) : Math.abs(event.amountCents) / 100;
    const month = event.date.slice(0, 7);
    rows.push({
      id: `pending:${recurrence.id}:${event.date}`,
      type: event.amountCents > 0 ? 'INCOME' : 'EXPENSE',
      accountId: event.accountId,
      categoryName: recurrence.categoryName,
      description: event.description,
      amount,
      plannedAmount: amount,
      date: event.date,
      notes: null,
      paid: false,
      // The month the occurrence counts for, like the job will store it
      competenceMonth: recurrence.competenceOffsetMonths != null ? addMonths(month, recurrence.competenceOffsetMonths) : month,
      isRefund: false,
      installmentNumber: null,
      totalInstallments: null,
      recurringTransactionId: recurrence.id,
      sourceRef: null,
      isInvoicePayment: false,
      shares: [],
    });
  }
  return rows;
}

/** Last day of the month after `month`: far enough for an occurrence paid next month that refers to this one. */
function endOfNextMonth(month: string): string {
  const next = addMonths(month, 1);
  const last = new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5, 7)), 0));
  return last.toISOString().slice(0, 10);
}

async function loadPendingOccurrences({ householdId, month }: { householdId: string; month: string }): Promise<MaxFinExportTransaction[]> {
  const accounts = await prisma.account.findMany({ where: { householdId }, select: { id: true } });
  if (accounts.length === 0) return [];
  const events = await recurrenceEvents(householdId, accounts.map((a) => a.id), localTodayString(), endOfNextMonth(month));
  const ids = [...new Set(events.filter((e) => e.source === 'recurrence').map((e) => e.sourceId))];
  if (ids.length === 0) return [];
  const recurrences = await prisma.recurringTransaction.findMany({
    where: { householdId, id: { in: ids } },
    select: { id: true, categoryName: true, competenceOffsetMonths: true },
  });
  return pendingRowsFromEvents(events, recurrences);
}

/** The database the export reads in production: the stored rows, the occurrences still to be generated and the month forecast. */
export function prismaMaxFinExportDb(): MaxFinExportDb {
  return {
    account: prisma.account,
    category: prisma.category,
    transaction: prisma.transaction,
    pendingOccurrences: loadPendingOccurrences,
    projectedSavings: loadProjectedSavings,
  } as unknown as MaxFinExportDb;
}
