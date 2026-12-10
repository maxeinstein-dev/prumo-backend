import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ASSET_CLASSES, assertAssetClassFitsKind, effectiveAssetClass } from './investments.asset-class.js';
import { createMovementSchema, createPositionSchema, updatePositionSchema } from './investments.schema.js';

describe('asset class of a position (carteira L1)', () => {
  it('the classes are the five the user chose (stock, real-estate fund, treasury, fixed income and other) and, from P43 L1, ETF, BDR and crypto', () => {
    expect([...ASSET_CLASSES].sort()).toEqual(['BDR', 'CRYPTO', 'ETF', 'FIXED_INCOME', 'OTHER', 'REAL_ESTATE_FUND', 'STOCK', 'TREASURY']);
  });

  it('a stored class wins', () => {
    expect(effectiveAssetClass('STOCK_EXCHANGE', 'REAL_ESTATE_FUND')).toBe('REAL_ESTATE_FUND');
    expect(effectiveAssetClass('FIXED_INCOME', 'TREASURY')).toBe('TREASURY');
  });

  it('a position with no class yet: fixed income falls in fixed income, the exchange in "other"', () => {
    expect(effectiveAssetClass('FIXED_INCOME', null)).toBe('FIXED_INCOME');
    expect(effectiveAssetClass('STOCK_EXCHANGE', null)).toBe('OTHER');
  });

  it('the class must fit how the position is valued: exchange classes on the exchange, treasury and fixed income on fixed income', () => {
    expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', 'STOCK')).not.toThrow();
    expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', 'REAL_ESTATE_FUND')).not.toThrow();
    expect(() => assertAssetClassFitsKind('FIXED_INCOME', 'TREASURY')).not.toThrow();
    expect(() => assertAssetClassFitsKind('FIXED_INCOME', 'FIXED_INCOME')).not.toThrow();
    expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', 'TREASURY')).toThrow(/asset class/i);
    expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', 'FIXED_INCOME')).toThrow(/asset class/i);
    expect(() => assertAssetClassFitsKind('FIXED_INCOME', 'STOCK')).toThrow(/asset class/i);
    expect(() => assertAssetClassFitsKind('FIXED_INCOME', 'REAL_ESTATE_FUND')).toThrow(/asset class/i);
  });

  it('"other" and "no class" fit both kinds', () => {
    for (const kind of ['STOCK_EXCHANGE', 'FIXED_INCOME'] as const) {
      expect(() => assertAssetClassFitsKind(kind, 'OTHER')).not.toThrow();
      expect(() => assertAssetClassFitsKind(kind, null)).not.toThrow();
      expect(() => assertAssetClassFitsKind(kind, undefined)).not.toThrow();
    }
  });
});

describe('asset class in the request schemas', () => {
  const base = { kind: 'STOCK_EXCHANGE', ticker: 'TEST11', name: 'Fundo Exemplo' };

  it('create accepts a known class and leaves it out when not sent', () => {
    expect(createPositionSchema.parse({ ...base, assetClass: 'REAL_ESTATE_FUND' }).assetClass).toBe('REAL_ESTATE_FUND');
    expect(createPositionSchema.parse(base).assetClass).toBeUndefined();
  });

  it('create and update refuse an unknown class', () => {
    expect(() => createPositionSchema.parse({ ...base, assetClass: 'GOLD' })).toThrow();
    expect(() => updatePositionSchema.parse({ assetClass: 'fii' })).toThrow();
  });

  it('update accepts a class alone, and null to clear it', () => {
    expect(updatePositionSchema.parse({ assetClass: 'STOCK' })).toEqual({ assetClass: 'STOCK' });
    expect(updatePositionSchema.parse({ assetClass: null })).toEqual({ assetClass: null });
  });
});

describe('the outside-cash mark (carteira L10)', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'prisma');
  const folder = readdirSync(join(root, 'migrations')).find((d) => d.endsWith('_add_movement_outside_cash'));
  it('is one column, false for every movement that already exists', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(join(root, 'migrations', folder!, 'migration.sql'), 'utf8');
    expect(sql).toMatch(/ALTER TABLE "investment_movements" ADD COLUMN\s+"outside_cash" BOOLEAN NOT NULL DEFAULT false;/);
    const statements = sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--')).join(' ');
    expect(statements).not.toMatch(/DROP |UPDATE "|DELETE FROM|ALTER COLUMN/i);
  });
  it('the create schema takes it as a boolean, nothing else', () => {
    expect(createMovementSchema.parse({ type: 'INCOME', date: '2026-01-10', amount: 1, outsideCash: true }).outsideCash).toBe(true);
    expect(() => createMovementSchema.parse({ type: 'INCOME', date: '2026-01-10', amount: 1, outsideCash: 'sim' })).toThrow();
  });
});

describe('the migration is additive', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'prisma');
  const folder = readdirSync(join(root, 'migrations')).find((d) => d.endsWith('_add_investment_asset_class'));

  it('exists and only creates the enum and adds a nullable column', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(join(root, 'migrations', folder!, 'migration.sql'), 'utf8');
    expect(sql).toMatch(/CREATE TYPE "InvestmentAssetClass" AS ENUM \('STOCK', 'REAL_ESTATE_FUND', 'TREASURY', 'FIXED_INCOME', 'OTHER'\)/);
    expect(sql).toMatch(/ALTER TABLE "investment_positions" ADD COLUMN\s+"asset_class" "InvestmentAssetClass";/);
    const statements = sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--')).join(' ');
    expect(statements).not.toMatch(/DROP |NOT NULL|UPDATE |DELETE |ALTER COLUMN/i);
  });

  it('the Prisma model maps the same nullable column', () => {
    const schema = readFileSync(join(root, 'schema.prisma'), 'utf8');
    expect(schema).toMatch(/assetClass\s+InvestmentAssetClass\?\s+@map\("asset_class"\)/);
  });
});

describe('the new classes ETF, BDR and crypto (P43 L1)', () => {
  it('are in the list next to the five others', () => {
    expect([...ASSET_CLASSES].sort()).toEqual(['BDR', 'CRYPTO', 'ETF', 'FIXED_INCOME', 'OTHER', 'REAL_ESTATE_FUND', 'STOCK', 'TREASURY']);
  });
  it('ETF and BDR are valued on the exchange: they fit STOCK_EXCHANGE and not FIXED_INCOME', () => {
    for (const c of ['ETF', 'BDR'] as const) {
      expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', c)).not.toThrow();
      expect(() => assertAssetClassFitsKind('FIXED_INCOME', c)).toThrow(/does not fit/);
    }
  });
  it('crypto is refused with a clear message until it has its own way of valuing (L2)', () => {
    expect(() => assertAssetClassFitsKind('STOCK_EXCHANGE', 'CRYPTO')).toThrow(/CRYPTO.*not.*yet|not.*valued.*yet/i);
    expect(() => assertAssetClassFitsKind('FIXED_INCOME', 'CRYPTO')).toThrow(/CRYPTO/);
  });
  it('the create schema takes the new classes', () => {
    const base = { kind: 'STOCK_EXCHANGE', ticker: 'BOVA11', name: 'ETF Exemplo' };
    expect(createPositionSchema.parse({ ...base, assetClass: 'ETF' }).assetClass).toBe('ETF');
    expect(updatePositionSchema.parse({ assetClass: 'BDR' }).assetClass).toBe('BDR');
  });
  it('the migration only adds values to the enum', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'prisma');
    const folder = readdirSync(join(root, 'migrations')).find((d) => d.endsWith('_add_investment_classes_etf_bdr_crypto'));
    expect(folder).toBeDefined();
    const sql = readFileSync(join(root, 'migrations', folder!, 'migration.sql'), 'utf8');
    for (const v of ['ETF', 'BDR', 'CRYPTO']) expect(sql).toMatch(new RegExp(`ALTER TYPE "InvestmentAssetClass" ADD VALUE IF NOT EXISTS '${v}';`));
    const statements = sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--')).join(' ');
    expect(statements).not.toMatch(/DROP |UPDATE |DELETE |ALTER COLUMN|NOT NULL/i);
  });
});
