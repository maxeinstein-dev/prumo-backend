import type { AssetClass } from './investments.asset-class.js';
import { firstOf12Months, type CalcMovement } from './investments.calc.js';

/**
 * Income month by month and the map of income (carteira L13, specs/investimentos-carteira-fase2.md section 4). Pure:
 * "today" comes from outside. Money in integer cents.
 *
 * The month of an income is the month of its date (the day it was paid); income dated after today is left out. Fixed
 * income interest counts as income (first phase, 4.3). The 12 months are the current month and the 11 before it, the
 * same window as "Proventos em 12 meses" of the portfolio (incomeLast12MonthsCents), so the 12 bars add up to it.
 *
 * Bars: one per month of the period, oldest first, zero where nothing was paid. The periods are those of the Evolution
 * by month (30 days has no months): from the month of the first movement ('start'), or the last N months, cut at the
 * month of the first movement (then `short`).
 * Map: always the last 12 months, one row per asset that paid in them, largest total first; null where it did not pay.
 */

export const INCOME_PERIODS = ['start', '12m', '24m', '60m', '120m'] as const;
export type IncomePeriod = (typeof INCOME_PERIODS)[number];

const MONTHS: Record<Exclude<IncomePeriod, 'start'>, number> = { '12m': 12, '24m': 24, '60m': 60, '120m': 120 };

export interface IncomePosition {
  id: string;
  /** What the screen calls it: the ticker, or the name. */
  label: string;
  assetClass: AssetClass;
  movements: ReadonlyArray<Pick<CalcMovement, 'type' | 'date' | 'amountCents'>>;
}

export interface IncomePayer {
  positionId: string;
  label: string;
  amountCents: number;
}

export interface IncomeMonth {
  /** YYYY-MM */
  month: string;
  totalCents: number;
  /** Who paid in the month, largest first. */
  payers: IncomePayer[];
}

/** Months from `from` (YYYY-MM) through `to` (YYYY-MM), in order. */
function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export function buildIncome(input: { positions: readonly IncomePosition[]; today: string; period: IncomePeriod }) {
  const { positions, today, period } = input;
  const current = today.slice(0, 7);

  // cents paid by each position in each month, up to today
  const paid = new Map<string, Map<string, number>>(); // month -> position id -> cents
  let first: string | null = null;
  let since: string | null = null;
  for (const p of positions) {
    for (const m of p.movements) {
      if (m.date > today) continue;
      if (first === null || m.date < first) first = m.date;
      if (m.type !== 'INCOME') continue;
      if (since === null || m.date < since) since = m.date;
      const month = m.date.slice(0, 7);
      const of = paid.get(month) ?? new Map<string, number>();
      of.set(p.id, (of.get(p.id) ?? 0) + m.amountCents);
      paid.set(month, of);
    }
  }

  const labelOf = new Map(positions.map((p) => [p.id, p.label]));
  const monthOf = (month: string): IncomeMonth => {
    const of = paid.get(month) ?? new Map<string, number>();
    const payers = [...of.entries()]
      .map(([positionId, amountCents]) => ({ positionId, label: labelOf.get(positionId)!, amountCents }))
      .sort((a, b) => b.amountCents - a.amountCents || a.label.localeCompare(b.label));
    return { month, totalCents: payers.reduce((s, x) => s + x.amountCents, 0), payers };
  };

  let months: IncomeMonth[] = [];
  let short = false;
  if (first !== null) {
    const all = monthsBetween(first.slice(0, 7), current);
    const want = period === 'start' ? all.length : MONTHS[period];
    months = all.slice(-want).map(monthOf);
    short = want > all.length;
  }

  const window = monthsBetween(firstOf12Months(today).slice(0, 7), current);
  const windowMonths = window.map(monthOf);
  const totalCents = windowMonths.reduce((s, m) => s + m.totalCents, 0);
  let best: { month: string; totalCents: number } | null = null;
  for (const m of windowMonths) if (m.totalCents > 0 && (best === null || m.totalCents >= best.totalCents)) best = { month: m.month, totalCents: m.totalCents };

  const rows = positions
    .map((p) => {
      const cells = window.map((month) => paid.get(month)?.get(p.id) ?? null);
      return { positionId: p.id, label: p.label, assetClass: p.assetClass, cells, totalCents: cells.reduce<number>((s, c) => s + (c ?? 0), 0) };
    })
    .filter((r) => r.cells.some((c) => c !== null))
    .sort((a, b) => b.totalCents - a.totalCents || a.label.localeCompare(b.label));

  return {
    period,
    /** The period asked goes back further than the history. */
    short,
    /** Day of the first income of the scope. */
    since,
    months,
    last12m: { totalCents, averageCents: Math.round(totalCents / 12), best },
    map: { months: window, rows },
  };
}

export type PortfolioIncome = ReturnType<typeof buildIncome>;
