/**
 * The income recurrence of the net salary an employment feeds (P40 L1, decision 1): created together with the employment
 * (or linked to one that exists) and kept in step with it. The recurrence holds the pay day, the receiving account and the
 * salary category; its amount is the net salary the next run pays (the forecast of each month still comes from the
 * calculation, this amount is what the recurrence shows and posts). Everything runs inside the caller's transaction.
 *
 * Who follows what:
 *  - the recurrence the employment created (`salaryRecurrenceOwned`) follows the job in everything: amount, pay day, end, on/off;
 *  - one the user linked by hand keeps its amount at the link, then follows the net only when the salary (or what changes it)
 *    changes AND it is a plain fixed value (not "follow the last amount", not another forecast strategy), the pay day, and the end.
 */
import { Prisma } from '../../generated/prisma/client.js';
import type { AppLocale } from '../../shared/i18n/locale.js';
import { CodedError } from '../../shared/errors/app-error.js';
import { fromCents } from '../people/money.js';
import { dayString, localDate, startDayFor } from '../recurring-transactions/recurring-dates.js';
import { isIncomeCategory } from '../recurring-transactions/recurring-forecast.js';
import { addMonths, formatDay } from './payroll-dates.js';
import { computeCompetence, paymentDateOfCompetence, type EmploymentData } from './payroll-events.js';
import { employmentInclude, toEmploymentData, type EmploymentRow } from './payroll.links.js';

type Tx = Prisma.TransactionClient;

/**
 * Net salary of a regular month (no vacation, no end of the job), in cents, of the competence the run of `paymentMonth`
 * ('YYYY-MM') pays: the month before it, or the first month the employment can have a salary when that one has none yet.
 * Null when there is no salary entry.
 */
export function regularNetCents(data: EmploymentData, paymentMonth: string): number | null {
  const firstSalary = data.salaries.map((s) => s.startDate).sort()[0];
  if (!firstSalary) return null;
  const admission = data.admissionDate.slice(0, 7);
  const competence = [addMonths(paymentMonth, -1), admission, firstSalary.slice(0, 7)].sort().at(-1)!;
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

const plain = (text: string): string => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * 409 that carries the recurrence that looks like the salary, so the screen can offer to link to it: in `params` (P49
 * ticket 16, the amount in reais) and in `details` as before, for an app that still reads `details.id[0]`.
 */
export class SimilarSalaryRecurrenceError extends CodedError {
  public readonly details: Record<string, string[]>;
  constructor(candidate: { id: string; description: string | null; amount: number }) {
    super('SIMILAR_SALARY_RECURRENCE', 'A similar salary recurrence already exists', { id: candidate.id, description: candidate.description ?? '', amount: candidate.amount });
    this.details = { id: [candidate.id], description: [candidate.description ?? ''], amount: [String(candidate.amount)] };
  }
}

/**
 * The single rule of "looks like the salary": an active income recurrence of the household that no job or benefit feeds yet,
 * with the salary category, or the employer's name in its description, or an amount within 5% of the net. First the salary
 * category, then the name, then the amount.
 */
export async function findSimilarSalaryRecurrence(
  tx: Tx,
  householdId: string,
  target: { employer: string; netCents: number },
): Promise<{ id: string; description: string | null; amount: number } | null> {
  const [jobs, benefits] = await Promise.all([
    tx.employment.findMany({ where: { householdId, recurringTransactionId: { not: null } }, select: { recurringTransactionId: true } }),
    tx.employmentItem.findMany({ where: { employment: { householdId }, recurringTransactionId: { not: null } }, select: { recurringTransactionId: true } }),
  ]);
  const used = new Set([...jobs, ...benefits].map((r) => r.recurringTransactionId!));
  const rows = (await tx.recurringTransaction.findMany({ where: { householdId, isActive: true }, orderBy: { createdAt: 'asc' }, select: { id: true, description: true, amount: true, categoryName: true } })).filter((r) => !used.has(r.id));
  const income = new Map<string, boolean>();
  const candidates: Array<{ id: string; description: string | null; amount: number; categoryName: string }> = [];
  for (const r of rows) {
    if (!income.has(r.categoryName)) income.set(r.categoryName, await isIncomeCategory(tx, householdId, r.categoryName));
    if (income.get(r.categoryName)) candidates.push({ id: r.id, description: r.description, amount: r.amount.toNumber(), categoryName: r.categoryName });
  }
  const employer = plain(target.employer);
  const net = target.netCents / 100;
  const hit =
    candidates.find((r) => r.categoryName === 'SALARY') ??
    (employer.length >= 3 ? candidates.find((r) => plain(r.description ?? '').includes(employer)) : undefined) ??
    (net > 0 ? candidates.find((r) => Math.abs(r.amount - net) <= net * 0.05) : undefined);
  return hit ? { id: hit.id, description: hit.description, amount: hit.amount } : null;
}

/**
 * Makes the recurrence of the employment (already written, with its salary) and links it, marking it as the employment's own.
 * A similar one that exists is a 409 with its id (`SimilarSalaryRecurrenceError`) unless `ignoreSimilar`. Returns the id.
 */
export async function createSalaryRecurrence(
  tx: Tx,
  row: EmploymentRow,
  opts: { accountId: string | null; today: string; locale: AppLocale; ignoreSimilar: boolean },
): Promise<string> {
  if (row.recurringTransactionId) throw new CodedError('PAYROLL_SALARY_RECURRENCE_EXISTS', 'The employment already has a salary recurrence');
  if (!opts.accountId) throw new CodedError('PAYROLL_RECURRENCE_NEEDS_ACCOUNT', 'Inform the account that receives the salary to create its recurrence');
  const data = toEmploymentData(row);
  const first = firstRunDay(data, row.payDay, opts.today);
  const net = regularNetCents(data, first.slice(0, 7));
  if (net === null || net <= 0) throw new CodedError('PAYROLL_RECURRENCE_NEEDS_GROSS', 'Inform the gross salary to create the salary recurrence');
  if (!opts.ignoreSimilar) {
    const similar = await findSimilarSalaryRecurrence(tx, row.householdId, { employer: row.employer, netCents: net });
    if (similar) throw new SimilarSalaryRecurrenceError(similar);
  }
  const recurrence = await tx.recurringTransaction.create({
    data: {
      householdId: row.householdId,
      accountId: opts.accountId,
      categoryName: 'SALARY',
      amount: new Prisma.Decimal(fromCents(net)),
      description: description(row.employer, opts.locale),
      frequency: 'MONTHLY',
      startDate: localDate(startDayFor(first, row.payDay)),
      nextRunAt: localDate(first),
      endDate: row.endDate ? localDate(dayString(row.endDate)) : null,
      isActive: row.isActive && (!row.endDate || dayString(row.endDate) >= first),
    },
    select: { id: true },
  });
  await tx.employment.update({ where: { id: row.id }, data: { recurringTransactionId: recurrence.id, salaryRecurrenceOwned: true } });
  return recurrence.id;
}

export interface SyncOptions {
  today: string;
  /** The salary, a fixed item, the dependents or the calculation method changed: the net may have changed. */
  amount?: boolean;
  /** The end date of the employment changed: the recurrence takes it (or loses it). */
  endDateChanged?: boolean;
  /** The pay day of the employment changed: the recurrence moves to it. */
  payDayChanged?: boolean;
  /** The employment was turned on or off. */
  activeChanged?: boolean;
}

/** A recurrence the user linked by hand follows the net only while it is a plain fixed value. */
function mayFollowNet(rec: { followLastAmount: boolean; forecastStrategy: string }): boolean {
  return !rec.followLastAmount && rec.forecastStrategy === 'LAST';
}

/** Carries what changed in an employment to the recurrence it feeds (see the header). No-op without one. */
export async function syncSalaryRecurrence(tx: Tx, row: EmploymentRow, options: SyncOptions): Promise<void> {
  if (!row.recurringTransactionId) return;
  const rec = await tx.recurringTransaction.findUnique({
    where: { id: row.recurringTransactionId },
    select: { id: true, amount: true, nextRunAt: true, endDate: true, isActive: true, followLastAmount: true, forecastStrategy: true },
  });
  if (!rec) return;
  const owned = row.salaryRecurrenceOwned;
  const patch: Prisma.RecurringTransactionUncheckedUpdateInput = {};
  let nextRun = dayString(rec.nextRunAt);

  if (options.payDayChanged) {
    nextRun = nextPayDay(options.today, row.payDay);
    patch.nextRunAt = localDate(nextRun);
    patch.startDate = localDate(startDayFor(nextRun, row.payDay));
  }

  const end = row.endDate ? dayString(row.endDate) : null;
  if (options.endDateChanged) patch.endDate = end ? localDate(end) : null;
  if (options.endDateChanged || options.activeChanged) {
    // On or off: the recurrence made by the job follows the employment being on and the end date; one linked by hand only the end date
    // (and only back on when an end date had turned it off)
    const manages = owned || (options.endDateChanged && !!rec.endDate);
    if (manages) {
      const employmentOn = owned ? row.isActive : true;
      if (!employmentOn) {
        if (rec.isActive) patch.isActive = false;
      } else {
        // A recurrence the job turned off keeps a stale next run: put it on the next pay day after today
        if (!rec.isActive && nextRun <= options.today) {
          nextRun = nextPayDay(options.today, row.payDay);
          patch.nextRunAt = localDate(nextRun);
        }
        const shouldRun = !end || end >= nextRun;
        if (shouldRun !== rec.isActive) patch.isActive = shouldRun;
        else if (shouldRun && !rec.isActive) patch.isActive = true;
      }
    }
  }

  if (options.amount && (owned || mayFollowNet(rec))) {
    const net = regularNetCents(toEmploymentData(row), nextRun.slice(0, 7));
    if (net !== null && net > 0 && Math.round(rec.amount.toNumber() * 100) !== net) patch.amount = new Prisma.Decimal(fromCents(net));
  }
  if (Object.keys(patch).length > 0) await tx.recurringTransaction.update({ where: { id: rec.id }, data: patch });
}

/** Same as `syncSalaryRecurrence`, loading the employment first (for the callers that only know its id). */
export async function syncSalaryRecurrenceOf(tx: Tx, employmentId: string, options: SyncOptions): Promise<void> {
  const row = await tx.employment.findUnique({ where: { id: employmentId }, include: employmentInclude });
  if (row) await syncSalaryRecurrence(tx, row, options);
}
