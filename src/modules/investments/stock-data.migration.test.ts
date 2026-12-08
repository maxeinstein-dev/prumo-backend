import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Carteira L21: the public data of the companies (FCA, DFP, COTAHIST) in two new tables. One additive migration.

const migrationsDir = new URL('../../../prisma/migrations/', import.meta.url);
const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');

function modelBlock(name: string): string {
  const match = new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`).exec(schema);
  if (!match?.[1]) throw new Error(`model ${name} not found in schema.prisma`);
  return match[1];
}

describe('add_stock_data migration (carteira L21)', () => {
  const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
  const folder = all.find((n) => n.endsWith('_add_stock_data'));

  it('exists, runs after the last one of L19 and only creates two tables', () => {
    expect(folder).toBeDefined();
    expect(folder! > all.find((n) => n.endsWith('_add_fii_asset_and_fee'))!).toBe(true);
    const sql = readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE|ALTER)\b/im);
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(2);
    expect(sql).toMatch(/CREATE TABLE "stock_companies"[\s\S]*PRIMARY KEY \("ticker"\)/);
    expect(sql).toMatch(/CREATE TABLE "stock_years"[\s\S]*PRIMARY KEY \("cnpj", "year"\)/);
  });

  it('the schema matches', () => {
    expect(modelBlock('StockCompany')).toMatch(/@@map\("stock_companies"\)/);
    expect(modelBlock('StockYear')).toMatch(/@@id\(\[cnpj, year\]\)/);
    expect(modelBlock('StockYear')).toMatch(/netIncome\s+Decimal\?\s+@map\("net_income"\)/);
  });
});

// Carteira L21b: the last twelve months of each company (DFP and ITR), one row per company.
describe('add_stock_ttm migration (carteira L21b)', () => {
  const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
  const folder = all.find((n) => n.endsWith('_add_stock_ttm'));

  it('exists, runs after the one of L21 and only creates one table', () => {
    expect(folder).toBeDefined();
    expect(folder! > all.find((n) => n.endsWith('_add_stock_data'))!).toBe(true);
    const sql = readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE|ALTER)/im);
    expect(sql).toMatch(/CREATE TABLE "stock_ttm"[\s\S]*PRIMARY KEY \("cnpj"\)/);
  });

  it('the schema matches', () => {
    expect(modelBlock('StockTtm')).toMatch(/periodEnd\s+DateTime\s+@map\("period_end"\)/);
  });
});
