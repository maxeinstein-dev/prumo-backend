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
import { payrollEvents, recurrenceEvents } from '../dashboard/cash-flow.loader.js';
import { loadCoveredEntries } from '../payroll/payroll-received.js';
import { loadPayrollLinks } from '../payroll/payroll.links.js';
import { CategoryName } from '../../shared/enums/index.js';
import { localTodayString } from '../recurring-transactions/recurring-forecast.js';
import type { MaxFinExportDb } from './maxfin-export.loader.js';
import type { MaxFinExportTransaction } from './maxfin-export.js';

export interface PendingRecurrence {
  id: string;
  categoryName: string;
  competenceOffsetMonths: number | null;
}

/** A payroll income still to come (13th, vacation, FGTS birthday withdrawal, a benefit) as an open row of its month. */
function payrollRow(event: CashFlowEventInput): MaxFinExportTransaction {
  const amount = Math.abs(event.amountCents) / 100;
  return {
    id: `payroll:${event.sourceId}:${event.date}:${event.description}`,
    type: event.amountCents > 0 ? 'INCOME' : 'EXPENSE',
    accountId: event.accountId,
    categoryName: CategoryName.SALARY,
    description: event.description,
    amount,
    plannedAmount: amount,
    date: event.date,
    notes: null,
    paid: false,
    competenceMonth: event.date.slice(0, 7),
    isRefund: false,
    installmentNumber: null,
    totalInstallments: null,
    recurringTransactionId: null,
    sourceRef: null,
    isInvoicePayment: false,
    shares: [],
  };
}

/**
 * Open forecast rows from the projected events: recurrence occurrences not generated yet and payroll incomes still to
 * come. Other events (pending entries are already stored rows; invoices are the card rows) and zero amounts are left out.
 */
export function pendingRowsFromEvents(events: readonly CashFlowEventInput[], recurrences: readonly PendingRecurrence[]): MaxFinExportTransaction[] {
  const byId = new Map(recurrences.map((r) => [r.id, r]));
  const rows: MaxFinExportTransaction[] = [];
  for (const event of events) {
    if (event.source === 'payroll') {
      if (event.amountCents !== 0) rows.push(payrollRow(event));
      continue;
    }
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
  const accountIds = accounts.map((a) => a.id);
  const today = localTodayString();
  const end = endOfNextMonth(month);
  // The employments set the value of the salary occurrences and add the 13th, vacation and FGTS, like the cash flow
  const payroll = await loadPayrollLinks(householdId);
  // P48 09: an event of a job covered by an entry is that entry in the sheet, never a pending forecast too
  const covered = await loadCoveredEntries(householdId, payroll.map((link) => link.data.employmentId));
  const isCovered = (e: CashFlowEventInput): boolean =>
    e.launch?.kind === 'payroll' && (covered.get(e.launch.employmentId) ?? []).some((c) => c.key === (e.launch as { eventKey: string }).eventKey);
  const events = [
    ...(await recurrenceEvents(householdId, accountIds, today, end, payroll, { monthCoverage: true })),
    ...payrollEvents(payroll, new Set(accountIds), today, end).filter((e) => !isCovered(e)),
  ];
  const ids = [...new Set(events.filter((e) => e.source === 'recurrence').map((e) => e.sourceId))];
  const recurrences = ids.length === 0 ? [] : await prisma.recurringTransaction.findMany({
    where: { householdId, id: { in: ids } },
    select: { id: true, categoryName: true, competenceOffsetMonths: true },
  });
  return pendingRowsFromEvents(events, recurrences);
}

/** The database the export reads in production: the stored rows plus what the app still forecasts for the month. */
export function prismaMaxFinExportDb(): MaxFinExportDb {
  return {
    account: prisma.account,
    category: prisma.category,
    transaction: prisma.transaction,
    pendingOccurrences: loadPendingOccurrences,
  } as unknown as MaxFinExportDb;
}
