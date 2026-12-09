import { effectiveAssetClass, type AssetClass } from './investments.asset-class.js';
import { loadMarketHistory, valuePosition } from './investments.valuation.js';
import { buildEvolution, type Evolution, type EvolutionPeriod, type EvolutionPosition, type ValueAt } from './portfolio-evolution.js';
import { readPortfolioRows, type PortfolioScope, type PositionRow } from './portfolio.loader.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Database side of the evolution (carteira L3). Reads the same rows as the portfolio (readPortfolioRows) and values each
 * position on each day with valuePosition, the function of the account screen, so the last bar is the portfolio of
 * today. Reads only.
 */

const todayDay = (): string => saoPauloToday();
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * The positions of the scope (optionally of one class) as the evolution reads them, and the function that values one on
 * a day: valuePosition over the whole history of the closes and rates. Shared with the comparison with the indexes (L14).
 */
export async function evolutionInputs(opts: PortfolioScope & { assetClass?: AssetClass; today: string }) {
  const { positions, byPosition } = await readPortfolioRows(opts);
  const chosen = positions.filter((p) => !opts.assetClass || effectiveAssetClass(p.kind, p.assetClass) === opts.assetClass);
  const market = await loadMarketHistory(chosen, opts.today);

  const rowOf = new Map<string, PositionRow>(chosen.map((p) => [p.id, p]));
  const valueAt: ValueAt = (position, day) => {
    const row = rowOf.get(position.id)!;
    // A closed position is worth nothing from the day it closed on; before it, as any other.
    const closed = row.closedAt !== null && dayOf(row.closedAt) <= day;
    const v = valuePosition({ ...row, closedAt: closed ? row.closedAt : null }, position.movements, market, day);
    return { valueCents: v.valueCents, costCents: v.costCents, noQuote: v.noQuote, estimated: v.estimated };
  };
  const evolutionPositions: EvolutionPosition[] = chosen.map((p) => ({ id: p.id, movements: byPosition.get(p.id) ?? [] }));
  const classOf = (id: string): AssetClass => {
    const row = rowOf.get(id)!;
    return effectiveAssetClass(row.kind, row.assetClass);
  };
  return { positions: evolutionPositions, valueAt, classOf };
}

export async function loadPortfolioEvolution(
  opts: PortfolioScope & { assetClass?: AssetClass; period: EvolutionPeriod; today?: string },
): Promise<Evolution & { assetClass: AssetClass | null; period: EvolutionPeriod }> {
  const today = opts.today ?? todayDay();
  const { positions, valueAt } = await evolutionInputs({ ...opts, today });
  return {
    ...buildEvolution({ positions, valueAt, today, period: opts.period }),
    assetClass: opts.assetClass ?? null,
    period: opts.period,
  };
}
