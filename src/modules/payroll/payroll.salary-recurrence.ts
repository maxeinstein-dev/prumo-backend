/**
 * The income recurrence of the net salary an employment feeds (P40 L1, decision 1): created together with the employment
 * (or linked to one that exists) and kept in step with it. The recurrence holds the pay day, the receiving account and the
 * salary category; its amount is the regular net salary (the forecast of each month still comes from the calculation, this
 * amount is what the recurrence shows and posts when nothing else says otherwise). Everything runs inside the caller's
 * transaction.
 */
import { Prisma } from '../../generated/prisma/client.js';
import type { AppLocale } from '../../shared/i18n/locale.js';
import { BadRequestError, ConflictError } from '../../shared/errors/app-error.js';
import { fromCents } from '../people/money.js';
import { dayString, localDate, startDayFor } from '../recurring-transactions/recurring-dates.js';
import { addMonths, formatDay } from './payroll-dates.js';
import { computeCompetence, paymentDateOfCompetence, type EmploymentData } from './payroll-events.js';
import { employmentInclude, toEmploymentData, type EmploymentRow } from './payroll.links.js';

type Tx = Prisma.TransactionClient;

/**
 * Net salary of a regular month (no vacation, no end of the job), in cents: the month before `today` (the salary of a
 * month is paid in the next one), or the first month the employment can have a salary when that one has none yet.
 * Null when there is no salary entry.
 */
export function regularNetCents(data: EmploymentData, today: string): number | null {
  const firstSalary = data.salaries.map((s) => s.startDate).sort()[0];
  if (!firstSalary) return null;
  const admission = data.admissionDate.slice(0, 7);
  const competence = [addMonths(today.slice(0, 7), -1), admission, firstSalary.slice(0, 7)].sort().at(-1)!;
  const regular: EmploymentData = { ...data, vacations: [], endDate: null, admissionDate: admission < competence ? data.admissionDate : `${competence}-01` };
  return computeCompetence(regular, competence)?.netCents ?? null;
}

/** First day the recurrence runs: the pay day strictly after today (nothing is posted on the spot), not before the first salary is paid. */
export function firstRunDay(data: EmploymentData, payDay: number, today: string): string {
  const firstSalary = data.salaries.map((s) => s.startDate).sort()[0] ?? data.admissionDate;
  const firstCompetence = [data.admissionDate.slice(0, 7), firstSalary.slice(0, 7)].sort().at(-1)!;
  const earliest = paymentDateOfCompetence(firstCompetence, payDay);
  return [nextPayDay(today, payDay), earliest].sort().at(-1)!;
}

/** The pay day of the current month when it is still ahead, else of the next one. */
export function nextPayDay(today: string, payDay: number): string {
  const month = today.slice(0, 7);
  const thisMonth = formatDay(Number(month.slice(0, 4)), Number(month.slice(5, 7)), payDay);
  if (thisMonth > today) return thisMonth;
  const next = addMonths(month, 1);
  return formatDay(Number(next.slice(0, 4)), Number(next.slice(5, 7)), payDay);
}

const description = (employer: string, locale: AppLocale): string => `${locale === 'en-US' ? 'Salary' : 'Salário'} ${employer}`.slice(0, 200);

/** Makes the recurrence of the employment (already written, with its salary) and links it. Returns the recurrence id. */
export async function createSalaryRecurrence(tx: Tx, row: EmploymentRow, accountId: string | null, today: string, locale: AppLocale): Promise<string> {
  if (row.recurringTransactionId) throw new ConflictError('The employment already has a salary recurrence');
  if (!accountId) throw new BadRequestError('Inform the account that receives the salary to create its recurrence');
  const data = toEmploymentData(row);
  const net = regularNetCents(data, today);
  if (net === null || net <= 0) throw new BadRequestError('Inform the gross salary to create the salary recurrence');
  const first = firstRunDay(data, row.payDay, today);
  const recurrence = await tx.recurringTransaction.create({
    data: {
      householdId: row.householdId,
      accountId,
      categoryName: 'SALARY',
      amount: new Prisma.Decimal(fromCents(net)),
      description: description(row.employer, locale),
      frequency: 'MONTHLY',
      startDate: localDate(startDayFor(first, row.payDay)),
      nextRunAt: localDate(first),
      endDate: row.endDate ? localDate(dayString(row.endDate)) : null,
      isActive: !row.endDate || dayString(row.endDate) >= first,
    },
    select: { id: true },
  });
  await tx.employment.update({ where: { id: row.id }, data: { recurringTransactionId: recurrence.id } });
  return recurrence.id;
}

export interface SyncOptions {
  today: string;
  /** The end date of the employment changed: the recurrence takes it (or loses it). */
  endDateChanged?: boolean;
  /** The pay day of the employment changed: the recurrence moves to it. */
  payDayChanged?: boolean;
}

/** Carries the net salary, and optionally the pay day and the end date, of an employment to the recurrence it feeds. No-op without one. */
export async function syncSalaryRecurrence(tx: Tx, row: EmploymentRow, options: SyncOptions): Promise<void> {
  if (!row.recurringTransactionId) return;
  const rec = await tx.recurringTransaction.findUnique({
    where: { id: row.recurringTransactionId },
    select: { id: true, amount: true, startDate: true, nextRunAt: true, endDate: true, isActive: true },
  });
  if (!rec) return;
  const patch: Prisma.RecurringTransactionUpdateInput = {};

  const net = regularNetCents(toEmploymentData(row), options.today);
  if (net !== null && net > 0 && Math.round(rec.amount.toNumber() * 100) !== net) patch.amount = new Prisma.Decimal(fromCents(net));

  let nextRun = dayString(rec.nextRunAt);
  if (options.payDayChanged) {
    nextRun = nextPayDay(options.today, row.payDay);
    patch.nextRunAt = localDate(nextRun);
    patch.startDate = localDate(startDayFor(nextRun, row.payDay));
  }
  if (options.endDateChanged) {
    const end = row.endDate ? dayString(row.endDate) : null;
    patch.endDate = end ? localDate(end) : null;
    // Same rule as editing the recurrence by hand: one that ends before its next run is turned off; taking the end back
    // turns a recurrence that the end had turned off back on
    if (end && end < nextRun) patch.isActive = false;
    else if (!end && rec.endDate && !rec.isActive) patch.isActive = true;
  }
  if (Object.keys(patch).length > 0) await tx.recurringTransaction.update({ where: { id: rec.id }, data: patch });
}

/** Same as `syncSalaryRecurrence`, loading the employment first (for the callers that only know its id). */
export async function syncSalaryRecurrenceOf(tx: Tx, employmentId: string, options: SyncOptions): Promise<void> {
  const row = await tx.employment.findUnique({ where: { id: employmentId }, include: employmentInclude });
  if (row) await syncSalaryRecurrence(tx, row, options);
}
