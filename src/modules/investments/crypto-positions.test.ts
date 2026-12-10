import { describe, expect, it } from 'vitest';

import { assertAssetClassFitsKind, effectiveAssetClass } from './investments.asset-class.js';
import { computePosition, deriveAmounts, type CalcMovement } from './investments.calc.js';
import { createMovementSchema, createPositionSchema, manualQuoteSchema } from './investments.schema.js';
import { quoteKeyOf } from './crypto.js';
import { valueStockPosition } from './investments.value.js';

// P43 L2: the crypto way of valuing (kind CRYPTO), with a quantity of up to 8 decimals. Invented data only.
const mv = (type: CalcMovement['type'], date: string, quantity: number, amountCents: number, n = 0): CalcMovement => ({
  type, date, createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, n)), quantity, amountCents,
});

describe('crypto: the kind and the class', () => {
  it('the class CRYPTO is accepted with the kind CRYPTO and only with it', () => {
    expect(() => assertAssetClassFitsKind('CRYPTO', 'CRYPTO')).not.toThrow();
    expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', 'CRYPTO')).toThrow(/asset class/i);
    expect(() => assertAssetClassFitsKind('FIXED_INCOME', 'CRYPTO')).toThrow(/asset class/i);
  });

  it('a crypto position takes no other class, and with no class stored it falls in crypto', () => {
    expect(() => assertAssetClassFitsKind('CRYPTO', 'STOCK')).toThrow(/asset class/i);
    expect(() => assertAssetClassFitsKind('CRYPTO', 'ETF')).toThrow(/asset class/i);
    expect(() => assertAssetClassFitsKind('CRYPTO', null)).not.toThrow();
    expect(effectiveAssetClass('CRYPTO', null)).toBe('CRYPTO');
  });

  it('the request schemas know the kind CRYPTO', () => {
    expect(createPositionSchema.parse({ kind: 'CRYPTO', assetClass: 'CRYPTO', ticker: 'btc', name: 'Bitcoin' })).toMatchObject({ kind: 'CRYPTO', ticker: 'BTC' });
  });
});

describe('crypto: the quantity has up to 8 decimals', () => {
  it('a movement takes 0.00012345 and refuses a 9th decimal', () => {
    expect(createMovementSchema.parse({ type: 'BUY', date: '2026-12-01', quantity: 0.00012345, amount: 60 }).quantity).toBe(0.00012345);
    expect(createMovementSchema.parse({ type: 'BUY', date: '2026-12-01', quantity: '0.00012345', amount: 60 }).quantity).toBe(0.00012345);
    expect(createMovementSchema.safeParse({ type: 'BUY', date: '2026-12-01', quantity: 0.000123456, amount: 60 }).success).toBe(false);
  });

  it('the opening of a position takes 8 decimals too', () => {
    const r = createPositionSchema.safeParse({ kind: 'CRYPTO', ticker: 'BTC', name: 'Bitcoin', opening: { date: '2026-12-01', quantity: 0.00000001, amount: 1 } });
    expect(r.success).toBe(true);
  });

  it('the position holds exactly 0.00012345 after a buy, and a sale of part of it leaves the exact rest', () => {
    const bought = computePosition('CRYPTO', [mv('BUY', '2026-12-01', 0.00012345, 6000)]);
    expect(bought.quantity).toBe(0.00012345);
    const after = computePosition('CRYPTO', [mv('BUY', '2026-12-01', 0.00012345, 6000, 1), mv('SELL', '2026-12-02', 0.00000345, 1700, 2)]);
    expect(after.quantity).toBe(0.000120);
  });

  it('selling more than the position holds by one unit of 1e-8 is refused', () => {
    expect(() => computePosition('CRYPTO', [mv('BUY', '2026-12-01', 0.00012345, 6000, 1), mv('SELL', '2026-12-02', 0.00012346, 6000, 2)])).toThrow(/Cannot sell more/);
  });

  it('the unit price and the total are derived with the 8 decimals', () => {
    // 0.00012345 BTC at R$ 500.000,00 each = R$ 61,725 -> R$ 61,73
    expect(deriveAmounts({ quantity: 0.00012345, unitPrice: 500000 })).toEqual({ amountCents: 6173, unitPrice: 500000 });
    // R$ 61,73 for 0.00012345 BTC: unit price 500040.502228
    expect(deriveAmounts({ quantity: 0.00012345, amountCents: 6173 }).unitPrice).toBeCloseTo(500040.502228, 6);
  });
});

describe('crypto: the value of the position', () => {
  it('0.00012345 BTC with a quote of R$ 500.000 is worth R$ 61,73', () => {
    const v = valueStockPosition({ movements: [mv('BUY', '2026-12-01', 0.00012345, 6000)], quotes: [{ date: '2026-12-09', close: 500000 }], asOf: '2026-12-10' });
    expect(v.valueCents).toBe(6173);
    expect(v.mark).toBe('MARKET');
  });

  it('the quote of a coin is stored under its own key, apart from the tickers of the exchange', () => {
    expect(quoteKeyOf({ kind: 'CRYPTO', ticker: 'BTC' })).toBe('BTC-BRL');
    expect(quoteKeyOf({ kind: 'STOCK_EXCHANGE', ticker: 'BTC' })).toBe('BTC');
    expect(quoteKeyOf({ kind: 'FIXED_INCOME', ticker: null })).toBeNull();
    expect(quoteKeyOf({ kind: 'CRYPTO', ticker: null })).toBeNull();
  });

  it('the manual quote of a coin takes the same decimals as the others', () => {
    expect(manualQuoteSchema.parse({ date: '2026-12-09', close: 498765.4321 }).close).toBe(498765.4321);
  });
});
