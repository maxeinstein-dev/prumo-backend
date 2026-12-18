import { CodedError } from '../../shared/errors/index.js';
import type { PositionKind } from './investments.calc.js';

/**
 * Asset class of a position (carteira L1): what the portfolio groups by. It is apart from `kind`, which keeps deciding
 * how the position is valued (quantity x close, or an estimate by the indexer). The class never changes a value.
 *
 * STOCK and REAL_ESTATE_FUND are traded on the exchange; TREASURY and FIXED_INCOME (CDB, LCA, LCI) are valued as fixed
 * income; OTHER fits both. A position created before the class existed has none stored.
 *
 * P43 L1: ETF and BDR are traded on the exchange too (B3 ticker, brapi quote), so they are valued like stocks.
 * P43 L2: CRYPTO has its own way of valuing (kind CRYPTO: coin code, quantity with 8 decimals, quote in reais); the class
 * CRYPTO goes with that kind and only with it, and that kind takes no other class.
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
  CRYPTO: 'CRYPTO',
};

/** The class the portfolio groups by: the stored one, or, with none, fixed income for fixed income and "other" for the exchange. */
export function effectiveAssetClass(kind: PositionKind, stored: AssetClass | null | undefined): AssetClass {
  if (stored) return stored;
  if (kind === 'CRYPTO') return 'CRYPTO';
  return kind === 'FIXED_INCOME' ? 'FIXED_INCOME' : 'OTHER';
}

export function assertAssetClassFitsKind(kind: PositionKind, assetClass: AssetClass | null | undefined): void {
  if (!assetClass) return;
  if (kind === 'CRYPTO' && assetClass !== 'CRYPTO') throw new CodedError('POSITION_CLASS_MISMATCH', `The asset class ${assetClass} does not fit a CRYPTO position`, { assetClass, kind });
  const needed = KIND_OF[assetClass];
  if (needed !== null && needed !== kind) {
    throw new CodedError('POSITION_CLASS_MISMATCH', `The asset class ${assetClass} does not fit a ${kind} position`, { assetClass, kind });
  }
}
