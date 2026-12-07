import type { CalcMovement } from './investments.calc.js';

/**
 * The evolution of a set of positions and its time-weighted return (carteira L3, specs/investimentos-carteira.md 4.6
 * and 4.8). Pure: the value of a position on a day comes from `valueAt` (the loader passes valuePosition), and "today"
 * comes from outside. Money in integer cents; percentages with one decimal.
 *
 * Bars: one point per month end from the month of the first movement to the current month, the last one today (or one
 * point per day for the last 30 days). Applied = the cost held on the day; gain = value - cost (negative allowed).
 *
 * Return (Modified Dietz, month by month): for each period (start, end],
 *   r = (V_end - V_start - F) / (V_start + sum(w_i x F_i))
 * where F_i are the flows of the period (OPENING and BUY in, SELL and INCOME out) and w_i = days from the flow to the
 * end / days of the period: money stays in the period from the day after it arrives, as the valuation counts it. The
 * first period starts the day before the first movement. Periods are chained: (1 + r1)(1 + r2)... - 1.
 *   - total: every period, today's included; only once one month is closed.
 *   - 12 months: from the same day a year ago up to today, the current month included (decided by the user on
 *     07/12/2026), split at the month ends in between. Only when the portfolio already existed on that day; otherwise
 *     null, with the day it becomes available.
 */

export interface EvolutionPosition {
  id: string;
  /** Every movement of the position. */
  movements: CalcMovement[];
}

export interface DayValue {
  valueCents: number;
  costCents: number;
  noQuote: boolean;
  estimated: boolean;
}

export type ValueAt = (position: EvolutionPosition, day: string) => DayValue;

export const EVOLUTION_PERIODS = ['start', '30d', '12m', '24m', '60m', '120m'] as const;
export type EvolutionPeriod = (typeof EVOLUTION_PERIODS)[number];

// ------------------------------------------------------------------------------------------------------------ dates

const DAY_MS = 86_400_000;
const toMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const toDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => toDay(toMs(day) + n * DAY_MS);
const daysBetween = (from: string, to: string): number => Math.round((toMs(to) - toMs(from)) / DAY_MS);
const monthEnd = (day: string): string => {
  const d = new Date(toMs(day));
  return toDay(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
};
const firstOfMonth = (day: string): string => `${day.slice(0, 7)}-01`;
/** Month ends from the month of `from` up to the month before `today`'s, then `today`. */
function monthBoundaries(from: string, today: string): string[] {
  const out: string[] = [];
  for (let end = monthEnd(from); end < firstOfMonth(today); end = monthEnd(addDays(end, 1))) out.push(end);
  out.push(today);
  return out;
}

/** Same month and day one year before; 29 February falls on 28 February. */
const oneYearBefore = (day: string): string => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return m === 2 && d === 29 ? `${y - 1}-02-28` : `${y - 1}${day.slice(4)}`;
};
/** The first day whose year-before is on or after `day`: a year later; 29 February gives 1 March. */
const oneYearAfter = (day: string): string => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return m === 2 && d === 29 ? `${y + 1}-03-01` : `${y + 1}${day.slice(4)}`;
};

const round1 = (n: number): number => {
  const r = Math.round(n * 1000) / 10;
  return r === 0 ? 0 : r; // never -0
};

// ----------------------------------------------------------------------------------------------------- the values

function firstDate(positions: readonly EvolutionPosition[]): string | null {
  let first: string | null = null;
  for (const p of positions) for (const m of p.movements) if (first === null || m.date < first) first = m.date;
  return first;
}

function totalsOn(positions: readonly EvolutionPosition[], valueAt: ValueAt, day: string, cache: Map<string, DayValue>): DayValue {
  const hit = cache.get(day);
  if (hit) return hit;
  const t: DayValue = { valueCents: 0, costCents: 0, noQuote: false, estimated: false };
  for (const p of positions) {
    const v = valueAt(p, day);
    t.valueCents += v.valueCents;
    t.costCents += v.costCents;
    if (v.valueCents !== 0 || v.costCents !== 0) {
      t.noQuote ||= v.noQuote;
      t.estimated ||= v.estimated;
    }
  }
  cache.set(day, t);
  return t;
}

/** Signed flow into the portfolio: money in is positive, money out (sale, income) negative. */
const flowOf = (m: CalcMovement): number => (m.type === 'SELL' || m.type === 'INCOME' ? -m.amountCents : m.amountCents);

export interface PeriodReturn {
  /** Last day of the period: a month end, or today. */
  end: string;
  /** Ends before the current month. */
  closed: boolean;
  rate: number;
}

export function periodReturns(
  positions: readonly EvolutionPosition[],
  valueAt: ValueAt,
  today: string,
  cache = new Map<string, DayValue>(),
): PeriodReturn[] {
  const first = firstDate(positions);
  if (first === null || first > today) return [];
  return periodsBetween(positions, valueAt, addDays(first, -1), 0, monthBoundaries(first, today), today, cache);
}

/** Modified Dietz of each period from `start` (worth `startValue`) through each of `ends`, in order. */
function periodsBetween(
  positions: readonly EvolutionPosition[],
  valueAt: ValueAt,
  from: string,
  fromValue: number,
  ends: readonly string[],
  today: string,
  cache: Map<string, DayValue>,
): PeriodReturn[] {
  const movements = positions.flatMap((p) => p.movements);
  const out: PeriodReturn[] = [];
  let start = from;
  let startValue = fromValue;
  for (const end of ends) {
    const endValue = totalsOn(positions, valueAt, end, cache).valueCents;
    const length = daysBetween(start, end);
    let net = 0;
    let weighted = 0;
    for (const m of movements) {
      if (m.date <= start || m.date > end) continue;
      const f = flowOf(m);
      net += f;
      weighted += (f * daysBetween(m.date, end)) / length;
    }
    const base = startValue + weighted;
    const rate = base > 0 ? (endValue - startValue - net) / base : 0;
    out.push({ end, closed: end < firstOfMonth(today), rate });
    start = end;
    startValue = endValue;
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------- the screen

export interface EvolutionPoint {
  date: string;
  appliedCents: number;
  gainCents: number;
  valueCents: number;
  /** Nothing held on the day. */
  empty: boolean;
  noQuote: boolean;
  estimated: boolean;
}

const MONTHS: Record<Exclude<EvolutionPeriod, 'start' | '30d'>, number> = { '12m': 12, '24m': 24, '60m': 60, '120m': 120 };

export function buildEvolution(input: { positions: readonly EvolutionPosition[]; valueAt: ValueAt; today: string; period: EvolutionPeriod }) {
  const { positions, valueAt, today, period } = input;
  const cache = new Map<string, DayValue>();
  const first = firstDate(positions);
  const point = (date: string): EvolutionPoint => {
    const t = totalsOn(positions, valueAt, date, cache);
    return {
      date,
      appliedCents: t.costCents,
      gainCents: t.valueCents - t.costCents,
      valueCents: t.valueCents,
      empty: t.valueCents === 0 && t.costCents === 0,
      noQuote: t.noQuote,
      estimated: t.estimated,
    };
  };

  let points: EvolutionPoint[] = [];
  let short = false;
  let granularity: 'month' | 'day' = 'month';
  if (first !== null && first <= today) {
    if (period === '30d') {
      granularity = 'day';
      points = Array.from({ length: 30 }, (_, i) => point(addDays(today, i - 29)));
      short = first > addDays(today, -29);
    } else {
      const all = monthBoundaries(first, today).map(point);
      const want = period === 'start' ? all.length : MONTHS[period];
      points = all.slice(-want);
      short = want > all.length;
    }
  }

  const w = returnWindows(positions, valueAt, today, cache);
  return {
    granularity,
    /** The period asked goes back further than the history. */
    short,
    points,
    returns: {
      last12mPct: w.last12m ? round1(w.last12m.rate) : null,
      last12mAvailableFrom: w.last12mAvailableFrom,
      totalPct: w.total ? round1(w.total.rate) : null,
      since: first !== null && first <= today ? first : null,
    },
  };
}

export type Evolution = ReturnType<typeof buildEvolution>;

export interface ReturnWindow {
  /** The day the window is valued from: the day a year before today, or the day of the first movement. */
  from: string;
  /** Last day of the window: today. */
  to: string;
  /** Time-weighted return of the window, not rounded. */
  rate: number;
}

/**
 * The two windows of the return, not rounded (carteira L14 compares them with the indexes over the same days):
 *   - last12m: from the same day a year ago to today; null while the portfolio is younger (last12mAvailableFrom says when);
 *   - total: from the first movement to today; only once one month is closed.
 */
export function returnWindows(
  positions: readonly EvolutionPosition[],
  valueAt: ValueAt,
  today: string,
  cache = new Map<string, DayValue>(),
): { last12m: ReturnWindow | null; last12mAvailableFrom: string | null; total: ReturnWindow | null } {
  const first = firstDate(positions);
  if (first === null || first > today) return { last12m: null, last12mAvailableFrom: null, total: null };
  const chain = (list: readonly PeriodReturn[]): number => list.reduce((acc, r) => acc * (1 + r.rate), 1) - 1;
  const periods = periodReturns(positions, valueAt, today, cache);
  const total = periods.some((r) => r.closed) ? { from: first, to: today, rate: chain(periods) } : null;
  const windowStart = oneYearBefore(today);
  if (first > windowStart) return { last12m: null, last12mAvailableFrom: oneYearAfter(first), total };
  const startValue = totalsOn(positions, valueAt, windowStart, cache).valueCents;
  const window = periodsBetween(positions, valueAt, windowStart, startValue, monthBoundaries(addDays(windowStart, 1), today), today, cache);
  return { last12m: { from: windowStart, to: today, rate: chain(window) }, last12mAvailableFrom: null, total };
}
