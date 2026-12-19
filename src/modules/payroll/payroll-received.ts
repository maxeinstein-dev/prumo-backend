/**
 * P48 09: forecast × received. An event of an employment (13th installment, vacation, FGTS birthday withdrawal) covered
 * by an entry (`payroll_employment_id` + `payroll_event_key`, written by "Lançar a partir deste" or "Já recebi"):
 * - the events of the employment carry `received: { transactionId, date, amount } | null` (receivedOfEvents);
 * - the expected income of the month (expectedIncomeByMonth) counts the RECEIVED amount instead of the forecast, in the
 *   reference month of the entry (`competenceMonth`) or, without one, in the month of its date (linesWithReceived).
 *   The money itself counts in the month it came in (balance, Fluxo): that is the entry, not this file.
 * The calculation of the employment never changes: the forecast lines are only left out where an entry covers them.
 */
import { prisma } from '../../shared/db/prisma.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { payrollEventKey, type BirthdayForecast, type PayrollEvents, type ThirteenthEvent, type VacationEvent } from './payroll-events.js';
import type { MonthIncomeKind, MonthIncomeLine } from './payroll-month-income.js';

export interface CoveredEntry {
  transactionId: string;
  employmentId: string;
  key: string;
  /** 'YYYY-MM-DD' */
  date: string;
  amountCents: number;
  /** 'YYYY-MM' or null. */
  competenceMonth: string | null;
}

export interface ReceivedOfEvent {
  transactionId: string;
  date: string;
  /** Reais. */
  amount: number;
}

/** The month the received amount is planned in: the reference month of the entry, or the month of its date. */
export function referenceMonthOf(entry: Pick<CoveredEntry, 'date' | 'competenceMonth'>): string {
  return entry.competenceMonth ?? entry.date.slice(0, 7);
}

function kindOfKey(key: string): MonthIncomeKind | null {
  if (key.startsWith('vacation:')) return 'vacation';
  if (key.startsWith('fgts_birthday:')) return 'fgts_birthday';
  const t = /^thirteenth:\d{4}:([12])$/.exec(key);
  if (t) return t[1] === '1' ? 'thirteenth_first' : 'thirteenth_second';
  return null;
}

/**
 * The lines of one month of an employment with what was received: a forecast line whose event an entry covers leaves
 * (whatever month the entry is in), and each covered entry whose reference month is `month` comes in as a line of the
 * same kind with the received amount.
 */
export function linesWithReceived(lines: readonly MonthIncomeLine[], month: string, covered: readonly CoveredEntry[]): MonthIncomeLine[] {
  if (covered.length === 0) return [...lines];
  const keys = new Set(covered.map((c) => c.key));
  const out = lines.filter((l) => !(l.key && keys.has(l.key)));
  for (const c of covered) {
    const kind = kindOfKey(c.key);
    if (!kind || referenceMonthOf(c) !== month || c.amountCents === 0) continue;
    out.push({ kind, date: c.date, cents: c.amountCents, estimated: false, availableCash: true, itemId: null, key: c.key });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

type WithReceived<T> = T & { received: ReceivedOfEvent | null };

/** The events with `received` on each 13th installment, vacation and birthday withdrawal (null when not covered). */
export function receivedOfEvents<T extends Pick<PayrollEvents, 'thirteenth' | 'vacations' | 'birthdayWithdrawals'>>(
  events: T,
  covered: readonly CoveredEntry[],
): Omit<T, 'thirteenth' | 'vacations' | 'birthdayWithdrawals'> & {
  thirteenth: Array<WithReceived<ThirteenthEvent>>;
  vacations: Array<WithReceived<VacationEvent>>;
  birthdayWithdrawals: Array<WithReceived<BirthdayForecast>>;
} {
  const byKey = new Map(covered.map((c) => [c.key, c]));
  const of = (key: string): ReceivedOfEvent | null => {
    const c = byKey.get(key);
    return c ? { transactionId: c.transactionId, date: c.date, amount: c.amountCents / 100 } : null;
  };
  return {
    ...events,
    thirteenth: events.thirteenth.map((t) => ({ ...t, received: of(payrollEventKey({ kind: 'thirteenth', year: t.year, installment: t.installment })) })),
    vacations: events.vacations.map((v) => ({ ...v, received: of(payrollEventKey({ kind: 'vacation', vacationId: v.id })) })),
    birthdayWithdrawals: events.birthdayWithdrawals.map((b) => ({ ...b, received: of(payrollEventKey({ kind: 'fgts_birthday', year: b.year })) })),
  };
}

/** The entries of the household that cover an event of these employments, by employment id. */
export async function loadCoveredEntries(householdId: string, employmentIds: readonly string[]): Promise<Map<string, CoveredEntry[]>> {
  const out = new Map<string, CoveredEntry[]>();
  if (employmentIds.length === 0) return out;
  const rows = await prisma.transaction.findMany({
    where: { householdId, payrollEmploymentId: { in: [...employmentIds] }, payrollEventKey: { not: null } },
    select: { id: true, date: true, amount: true, competenceMonth: true, payrollEmploymentId: true, payrollEventKey: true },
  });
  for (const r of rows) {
    if (!r.payrollEmploymentId || !r.payrollEventKey) continue;
    const list = out.get(r.payrollEmploymentId) ?? [];
    list.push({
      transactionId: r.id,
      employmentId: r.payrollEmploymentId,
      key: r.payrollEventKey,
      date: dayString(r.date),
      amountCents: Math.round(r.amount.toNumber() * 100),
      competenceMonth: r.competenceMonth ?? null,
    });
    out.set(r.payrollEmploymentId, list);
  }
  return out;
}
