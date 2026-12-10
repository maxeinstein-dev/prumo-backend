import type { AssetClass } from './investments.asset-class.js';
import type { QuoteRow, RateRow } from './investments.value.js';
import { returnWindows, type DayValue, type EvolutionPosition, type ReturnWindow, type ValueAt } from './portfolio-evolution.js';

/**
 * The portfolio against the indexes (carteira L14, specs/investimentos-carteira-fase2.md section 5). Pure: the return of
 * a window is the time-weighted one of the evolution (returnWindows), and the index is accumulated over the same days.
 *
 *   - CDI: the product of the daily factors (1 + rate/100) of the days d with from <= d < to (the rate of a day pays from
 *     that day to the next, as the money of the portfolio earns from the day it arrives).
 *   - IBOV: the last close up to `to` divided by the last close up to `from`, minus 1.
 *   - "% do CDI" = portfolio return / CDI accumulated, as a whole percent. Against the IBOV: the difference in points.
 *   - Annualized: (1 + total)^(365 / days) - 1, only with more than 365 days of history.
 *
 * Fixed income, Tesouro and FIIs compare with the CDI (no free and reliable IFIX source: decision of 07/12/2026); stocks
 * with the IBOV. "Other" has no index. Percentages with one decimal.
 *
 * P43 L3: the total is of the whole portfolio, whatever the classes: a coin, an ETF or a BDR counts in it like any other
 * position, against the CDI. ETF, BDR and crypto have no row by class: none has an index that is free and reliable
 * (an ETF can follow the IBOV or the S&P, a BDR a single foreign company, a coin nothing here), so a comparison by class
 * would mislead. Their own return is in the portfolio by class (groups[].classes[].returnPct).
 */

export type Benchmark = 'CDI' | 'IBOV';

export interface BenchmarkWindow {
  from: string;
  to: string;
  /** Return of the portfolio in the window, one decimal. */
  pct: number;
  benchmark: Benchmark;
  /** The index accumulated over the same days, one decimal; null without its history stored. */
  benchmarkPct: number | null;
  /** CDI only: the return as a percentage of the CDI, whole. Null when the CDI is missing or not positive. */
  pctOfCdi: number | null;
  /** Return minus the index, in percentage points, one decimal. */
  diffPoints: number | null;
}

const DAY_MS = 86_400_000;
const toMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, n: number): string => new Date(toMs(day) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((toMs(to) - toMs(from)) / DAY_MS);
const round1 = (n: number): number => {
  const r = Math.round(n * 1000) / 10;
  return r === 0 ? 0 : r;
};
const roundTo1 = (points: number): number => {
  const r = Math.round(points * 10) / 10;
  return r === 0 ? 0 : r;
};

/** Days a stored series may start after the window does, or a close may be older than it (holidays, carnival). */
const CDI_GRACE_DAYS = 7;
const CLOSE_GRACE_DAYS = 10;

export function cdiAccumulated(rates: readonly RateRow[], from: string, to: string): number | null {
  const first = rates.find((r) => r.date >= from);
  if (!first || first.date > addDays(from, CDI_GRACE_DAYS) || first.date >= to) return null;
  let factor = 1;
  for (const r of rates) if (r.date >= from && r.date < to) factor *= 1 + r.value / 100;
  return factor - 1;
}

function lastCloseUpTo(closes: readonly QuoteRow[], day: string): QuoteRow | null {
  let found: QuoteRow | null = null;
  for (const c of closes) if (c.date <= day && (found === null || c.date > found.date)) found = c;
  return found;
}

export function closeVariation(closes: readonly QuoteRow[], from: string, to: string): number | null {
  const start = lastCloseUpTo(closes, from);
  const end = lastCloseUpTo(closes, to);
  if (!start || !end || start.date < addDays(from, -CLOSE_GRACE_DAYS) || start.close <= 0) return null;
  return end.close / start.close - 1;
}

export function annualized(total: number, days: number): number | null {
  if (days <= 365 || total <= -1) return null;
  return Math.pow(1 + total, 365 / days) - 1;
}

function compare(w: ReturnWindow, benchmark: Benchmark, cdi: readonly RateRow[], ibov: readonly QuoteRow[]): BenchmarkWindow {
  const index = benchmark === 'CDI' ? cdiAccumulated(cdi, w.from, w.to) : closeVariation(ibov, w.from, w.to);
  const pct = round1(w.rate);
  const benchmarkPct = index === null ? null : round1(index);
  return {
    from: w.from,
    to: w.to,
    pct,
    benchmark,
    benchmarkPct,
    pctOfCdi: benchmark === 'CDI' && index !== null && index > 0 ? Math.round((w.rate / index) * 100) || 0 : null,
    diffPoints: benchmarkPct === null ? null : roundTo1(pct - benchmarkPct),
  };
}

const COMPARED: ReadonlyArray<{ assetClass: AssetClass; benchmark: Benchmark }> = [
  { assetClass: 'FIXED_INCOME', benchmark: 'CDI' },
  { assetClass: 'TREASURY', benchmark: 'CDI' },
  { assetClass: 'REAL_ESTATE_FUND', benchmark: 'CDI' },
  { assetClass: 'STOCK', benchmark: 'IBOV' },
];

export function buildBenchmarks(input: {
  positions: readonly EvolutionPosition[];
  valueAt: ValueAt;
  today: string;
  classOf: (positionId: string) => AssetClass;
  /** CDI, percent per day, by date ascending. */
  cdi: readonly RateRow[];
  /** IBOV closes. */
  ibov: readonly QuoteRow[];
}) {
  const { positions, valueAt, today, classOf, cdi, ibov } = input;
  const cache = new Map<string, DayValue>();
  const w = returnWindows(positions, valueAt, today, cache);
  const since = w.total?.from ?? (positions.flatMap((p) => p.movements.map((m) => m.date)).sort()[0] ?? null);
  const days = since !== null && since <= today ? daysBetween(since, today) : 0;
  const annual = w.total ? annualized(w.total.rate, days) : null;

  const byClass = COMPARED.flatMap(({ assetClass, benchmark }) => {
    const mine = positions.filter((p) => classOf(p.id) === assetClass && p.movements.length > 0);
    if (mine.length === 0) return [];
    const cw = returnWindows(mine, valueAt, today);
    return [{
      assetClass,
      benchmark,
      last12m: cw.last12m ? compare(cw.last12m, benchmark, cdi, ibov) : null,
      last12mAvailableFrom: cw.last12mAvailableFrom,
      sinceStart: cw.total ? compare(cw.total, benchmark, cdi, ibov) : null,
    }];
  });

  return {
    since: since !== null && since <= today ? since : null,
    days,
    total: {
      last12m: w.last12m ? compare(w.last12m, 'CDI', cdi, ibov) : null,
      last12mAvailableFrom: w.last12mAvailableFrom,
      sinceStart: w.total ? compare(w.total, 'CDI', cdi, ibov) : null,
      annualizedPct: annual === null ? null : round1(annual),
    },
    byClass,
    /** No free and reliable IFIX source: FIIs compare with the CDI. */
    ifixAvailable: false as const,
  };
}

export type Benchmarks = ReturnType<typeof buildBenchmarks>;
