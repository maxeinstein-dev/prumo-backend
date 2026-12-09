import { compareOffers, type Offer } from './fixed-income-rates.js';
import { readMarketLevels, readTaxRates } from './portfolio.loader.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Database side of the comparison of fixed-income offers (carteira L18): today's levels (readMarketLevels) and the
 * dated tax table. Reads only.
 */

/** The offers side by side, at today's levels; `available` false when a level an offer needs is not stored. */
export async function loadOfferComparison(offers: readonly Offer[], asOf: string = saoPauloToday()) {
  const [levels, taxRates] = await Promise.all([readMarketLevels(asOf), readTaxRates()]);
  const result = compareOffers(offers, levels, taxRates, asOf);
  return { ...(result ?? { offers: [], bestIndex: null }), available: result !== null, cdiDate: levels.cdiDate, ipca12mPct: levels.ipca12mPct };
}
