import { effectiveAssetClass, type AssetClass } from './investments.asset-class.js';
import { buildIncome, type IncomePeriod, type IncomePosition, type PortfolioIncome } from './portfolio-income.js';
import { readPortfolioRows, type PortfolioScope } from './portfolio.loader.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Database side of the income month by month (carteira L13). Reads the same rows as the portfolio (readPortfolioRows):
 * every position of the scope, closed ones included, and every movement, those outside the cash included, so the 12
 * bars add up to "Proventos em 12 meses" of the portfolio. Reads only; income needs no quote.
 */

const todayDay = (): string => saoPauloToday();

export async function loadPortfolioIncome(
  opts: PortfolioScope & { assetClass?: AssetClass; period: IncomePeriod; today?: string },
): Promise<PortfolioIncome & { assetClass: AssetClass | null }> {
  const today = opts.today ?? todayDay();
  const { positions, byPosition } = await readPortfolioRows(opts);
  const chosen: IncomePosition[] = positions
    .map((p) => ({ id: p.id, label: p.ticker ?? p.name, assetClass: effectiveAssetClass(p.kind, p.assetClass), movements: byPosition.get(p.id) ?? [] }))
    .filter((p) => !opts.assetClass || p.assetClass === opts.assetClass);
  return { ...buildIncome({ positions: chosen, today, period: opts.period }), assetClass: opts.assetClass ?? null };
}
