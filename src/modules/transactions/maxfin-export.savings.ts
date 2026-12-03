/**
 * "Economia Prevista" of the spreadsheet mirror: the same number as the "Saldo previsto" card of Início
 * (frontend utils/homeMobile.ts, projectedLeftover). What is posted in the month (the dashboard summary) plus what the
 * cash flow still projects inside it and the summary does not hold yet: recurrence occurrences not generated, payroll
 * and card invoices. A past month, or one past 90 days, is what was posted only.
 *
 * The user wants the sheet to hold everything the app has: when this number and the tab's own totals disagree,
 * something of the app is missing from the tab.
 */
import { getDashboardOverview } from '../dashboard/dashboard.service.js';
import { loadCashFlow } from '../dashboard/cash-flow.loader.js';
import type { CashFlowEvent } from '../dashboard/cash-flow.js';
import { toCents } from './credit-card-invoice-forecast.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { utcToday } from '../../shared/utils/utc-today.js';

/** The periods the cash flow accepts, in days (the screen asks the shortest one that reaches the month's end). */
const FLOW_PERIODS = [30, 60, 90] as const;
/** Sources the month summary does not hold yet (a pending entry is already in it; reserves are not spending). */
const FORECAST_SOURCES: ReadonlySet<string> = new Set(['recurrence', 'payroll', 'invoice']);

const DAY_MS = 86_400_000;
const dayMs = (day: string): number => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
const lastDayMs = (month: string): number => Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1) - DAY_MS;

/** Days of cash flow that forecast `month` from `today`, or null when there is no forecast (past, or beyond 90 days). */
export function forecastDays(today: string, month: string): number | null {
  const todayMonth = today.slice(0, 7);
  if (month < todayMonth) return null;
  if (month === todayMonth) return FLOW_PERIODS[0];
  const needed = Math.round((lastDayMs(month) - dayMs(today)) / DAY_MS);
  return FLOW_PERIODS.find((p) => p >= needed) ?? null;
}

/** Income minus expense of the month, plus the projected events of the month still to come, in cents. */
export function projectedSavingsCents(input: {
  income: number;
  expense: number;
  events: readonly CashFlowEvent[];
  today: string;
  month: string;
}): number {
  let cents = toCents(input.income) - Math.abs(toCents(input.expense));
  if (forecastDays(input.today, input.month) === null) return cents;
  for (const event of input.events) {
    if (FORECAST_SOURCES.has(event.source) && event.date.slice(0, 7) === input.month) cents += toCents(event.amount);
  }
  return cents;
}

/** The forecast for a household and month, from the same reads as Início (dashboard summary and cash flow). */
export async function loadProjectedSavings({ householdId, month }: { householdId: string; month: string }): Promise<number> {
  const { summary } = await getDashboardOverview({ householdId, month });
  const today = dayString(utcToday());
  const days = forecastDays(today, month);
  let events: CashFlowEvent[] = [];
  let from = today;
  if (days !== null) {
    try {
      const flow = await loadCashFlow({ householdId, days });
      events = flow.days.flatMap((d) => d.events);
      from = flow.period.from;
    } catch {
      // Like Início when the projection fails: only what was posted
      events = [];
    }
  }
  return projectedSavingsCents({ income: summary.totalIncome, expense: summary.totalExpense, events, today: from, month });
}
