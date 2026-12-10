import { BadRequestError } from '../../shared/errors/index.js';
import type { PositionKind } from './investments.calc.js';

/**
 * Asset class of a position (carteira L1): what the portfolio groups by. It is apart from `kind`, which keeps deciding
 * how the position is valued (quantity x close, or an estimate by the indexer). The class never changes a value.
 *
 * STOCK and REAL_ESTATE_FUND are traded on the exchange; TREASURY and FIXED_INCOME (CDB, LCA, LCI) are valued as fixed
 * income; OTHER fits both. A position created before the class existed has none stored.
 *
 * P43 L1: ETF and BDR are traded on the exchange too (B3 ticker, brapi quote), so they are valued like stocks. CRYPTO is
 * in the list but has no way of valuing yet (P43 L2): no position takes it for now.
 */
export const ASSET_CLASSES = ['STOCK', 'REAL_ESTATE_FUND', 'TREASURY', 'FIXED_INCOME', 'OTHER', 'ETF', 'BDR', 'CRYPTO'] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

const KIND_OF: Record<AssetClass, PositionKind | null> = {
  STOCK: 'STOCK_EXCHANGE',
  REAL_ESTATE_FUND: 'STOCK_EXCHANGE',
  TREASURY: 'FIXED_INCOME',
  FIXED_INCOME: 'FIXED_INCOME',
  OTHER: null,
  ETF: 'STOCK_EXCHANGE',
  BDR: 'STOCK_EXCHANGE',
  CRYPTO: null,
};

/** The class the portfolio groups by: the stored one, or, with none, fixed income for fixed income and "other" for the exchange. */
export function effectiveAssetClass(kind: PositionKind, stored: AssetClass | null | undefined): AssetClass {
  if (stored) return stored;
  return kind === 'FIXED_INCOME' ? 'FIXED_INCOME' : 'OTHER';
}

export function assertAssetClassFitsKind(kind: PositionKind, assetClass: AssetClass | null | undefined): void {
  if (!assetClass) return;
  if (assetClass === 'CRYPTO') throw new BadRequestError('The asset class CRYPTO is not valued yet: crypto positions arrive with its own way of valuing');
  const needed = KIND_OF[assetClass];
  if (needed !== null && needed !== kind) {
    throw new BadRequestError(`The asset class ${assetClass} does not fit a ${kind} position`);
  }
}
