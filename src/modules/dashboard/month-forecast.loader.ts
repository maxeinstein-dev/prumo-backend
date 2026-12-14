import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import type { AppLocale } from '../../shared/i18n/locale.js';
import { collectCashFlowEvents } from './cash-flow.loader.js';
import { loadCashMonthData } from './dashboard.service.js';
import { addMonthKey, buildMonthForecast, monthsFrom, type MonthForecast } from './month-forecast.js';

export const MAX_FORECAST_MONTHS = 12;

export interface MonthForecastParams {
  householdId: string;
  /** 'YYYY-MM' of the first month; the current month (Sao Paulo) when absent. */
  from?: string;
  /** 1 to 12. */
  months: number;
  today?: Date;
  locale?: AppLocale;
}

/** 'YYYY-MM-DD' of the last day of 'YYYY-MM'. */
const lastDayOf = (month: string): string => {
  const next = addMonthKey(month, 1);
  return dayString(new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5, 7)) - 1, 0)));
};

/**
 * P45 L3: month by month, what is expected to come in and go out of the cash accounts of the whole household. The events
 * are the ones of the cash flow (one collection: `collectCashFlowEvents`, up to the end of the last month), so a month here
 * and the days of the cash flow in that month give the same figure. Read-only: nothing is written.
 */
export async function loadMonthForecast(params: MonthForecastParams): Promise<{ currency: string | null; from: string; months: MonthForecast[] }> {
  const today = params.today ? dayString(params.today) : saoPauloToday();
  const from = params.from ?? today.slice(0, 7);
  const keys = monthsFrom(from, params.months);
  const collected = await collectCashFlowEvents({
    householdId: params.householdId,
    today,
    end: lastDayOf(keys[keys.length - 1]!),
    locale: params.locale,
    include: { outsideCash: true, paidByOthers: true },
  });
  const { summary: posted, settlements } = await loadCashMonthData(params.householdId, keys);
  const { months } = buildMonthForecast({
    from,
    months: params.months,
    today,
    events: collected.events,
    posted,
    settlements,
    outsideCash: collected.outsideCashEvents,
    paidByOthers: collected.paidByOthersEvents,
    unassignedInvoices: collected.unassignedInvoices,
  });
  return { currency: collected.currency, from, months };
}
