import { prisma } from '../../shared/db/prisma.js';
import type { QuoteRow, RateRow } from './investments.value.js';
import { buildBenchmarks, type Benchmarks } from './portfolio-benchmarks.js';
import { evolutionInputs } from './portfolio-evolution.loader.js';
import type { PortfolioScope } from './portfolio.loader.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Database side of the comparison with the indexes (carteira L14). The positions and their values come from the
 * evolution (evolutionInputs); the CDI from index_rates and the IBOV from asset_quotes (ticker IBOV_TICKER, one close a
 * day, stored by the daily job). Reads only.
 */

/** The ticker the IBOV closes are stored under in asset_quotes, as brapi names the index. */
export const IBOV_TICKER = '^BVSP';

interface DecimalLike {
  toNumber(): number;
}
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const asDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

export async function loadPortfolioBenchmarks(opts: PortfolioScope & { today?: string }): Promise<Benchmarks & { asOf: string }> {
  const today = opts.today ?? saoPauloToday();
  const { positions, valueAt, classOf } = await evolutionInputs({ ...opts, today });
  let cdi: RateRow[] = [];
  let ibov: QuoteRow[] = [];
  if (positions.length > 0) {
    const [rates, closes] = await Promise.all([
      prisma.indexRate.findMany({ where: { index: 'CDI', date: { lte: asDate(today) } }, orderBy: { date: 'asc' } }) as unknown as Promise<Array<{ date: Date; value: DecimalLike }>>,
      prisma.assetQuote.findMany({ where: { ticker: IBOV_TICKER, date: { lte: asDate(today) } }, orderBy: { date: 'asc' } }) as unknown as Promise<Array<{ date: Date; close: DecimalLike }>>,
    ]);
    cdi = rates.map((r) => ({ date: dayOf(r.date), value: r.value.toNumber() }));
    ibov = closes.map((r) => ({ date: dayOf(r.date), close: r.close.toNumber() }));
  }
  return { asOf: today, ...buildBenchmarks({ positions, valueAt, today, classOf, cdi, ibov }) };
}
