/**
 * Crypto positions (P43 L2): kind CRYPTO, the coin code (BTC, ETH...) in `ticker`, the quantity with up to 8 decimals, the
 * quote in reais. The quote lives in asset_quotes like any close, but under its own key ("BTC-BRL"), so a coin never
 * meets a ticker of the exchange with the same letters.
 */
export const CRYPTO_QUOTE_SUFFIX = '-BRL';
/** The coin code: letters and digits, as the quote service takes it. */
export const COIN_CODE = /^[A-Z0-9]{2,10}$/;

export const quoteKeyForCoin = (coin: string): string => `${coin}${CRYPTO_QUOTE_SUFFIX}`;

/** The asset_quotes key of a position's quote: the ticker on the exchange, "<COIN>-BRL" for crypto, none for fixed income. */
export function quoteKeyOf(p: { kind: string; ticker: string | null }): string | null {
  if (!p.ticker) return null;
  if (p.kind === 'STOCK_EXCHANGE') return p.ticker;
  if (p.kind === 'CRYPTO') return quoteKeyForCoin(p.ticker);
  return null;
}
