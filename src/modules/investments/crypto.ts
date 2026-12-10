/**
 * Crypto positions (P43 L2): kind CRYPTO, the coin code (BTC, ETH...) in `ticker`, the quantity with up to 8 decimals, the
 * quote in reais. The quote lives in asset_quotes like any close, but under its own key ("CRYPTO:BTC"): a ticker of
 * the exchange takes only letters, digits, dot and hyphen (investments.schema.ts), so it can never be that key, and a
 * ticker such as "BTC-BRL" never meets the coin BTC. The longest key (10-letter code) has 17 of the 20 characters.
 */
export const CRYPTO_QUOTE_PREFIX = 'CRYPTO:';
/** The coin code: letters and digits, as the quote service takes it. */
export const COIN_CODE = /^[A-Z0-9]{2,10}$/;

export const quoteKeyForCoin = (coin: string): string => `${CRYPTO_QUOTE_PREFIX}${coin}`;

/** The asset_quotes key of a position's quote: the ticker on the exchange, "CRYPTO:<COIN>" for crypto, none for fixed income. */
export function quoteKeyOf(p: { kind: string; ticker: string | null }): string | null {
  if (!p.ticker) return null;
  if (p.kind === 'STOCK_EXCHANGE') return p.ticker;
  if (p.kind === 'CRYPTO') return quoteKeyForCoin(p.ticker);
  return null;
}
