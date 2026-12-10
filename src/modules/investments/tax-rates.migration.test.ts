import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { TaxRate } from './portfolio-tax.js';
import { SEEDED_TAX_RATES } from './tax-rates.fixture.js';

// Carteira L15: the dated tax-rate table is created and seeded by a hand-written, additive migration. Pin it against the
// schema and against the rates the tests of the calculation use, so the two can never drift apart.

const migrationsDir = new URL('../../../prisma/migrations/', import.meta.url);
const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');

function migration(): string {
  const folder = readdirSync(migrationsDir).find((name) => name.endsWith('_add_investment_tax_rates'));
  if (!folder) throw new Error('migration add_investment_tax_rates not found');
  return readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
}

/** P43 L4: the sale rules of ETF, BDR and crypto come in two migrations (an enum value cannot be used where it is added). */
function migrationOf(suffix: string): string {
  const folder = readdirSync(migrationsDir).find((name) => name.endsWith(suffix));
  if (!folder) throw new Error(`migration ${suffix} not found`);
  return readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
}

const num = (s: string): number | null => (s === 'NULL' ? null : Number(s));
const str = (s: string): string | null => (s === 'NULL' ? null : s.slice(1, -1));

/** The seeded rows, read back from the INSERT of the migration. */
function seeded(sql: string): TaxRate[] {
  const row = /\(gen_random_uuid\(\), '(\w+)', (NULL|'\w+'), (NULL|\d+), (NULL|\d+), ([\d.]+), (NULL|[\d.]+), ('[\d-]+'), (NULL|'[\d-]+'), '[^']*'\)/g;
  return [...sql.matchAll(row)].map((m) => ({
    rule: m[1] as TaxRate['rule'],
    product: str(m[2]!),
    minDays: num(m[3]!),
    maxDays: num(m[4]!),
    ratePct: Number(m[5]),
    monthlyExemptionCents: m[6] === 'NULL' ? null : Math.round(Number(m[6]) * 100),
    validFrom: str(m[7]!)!,
    validTo: str(m[8]!),
  }));
}

describe('add_investment_tax_rates migration', () => {
  const sql = migration();

  it('is additive: one enum and one table, nothing dropped, updated or deleted', () => {
    expect(sql).toMatch(/CREATE TYPE "InvestmentTaxRule" AS ENUM \('IR_FIXED_INCOME', 'IOF', 'FII_SALE', 'STOCK_SALE'\);/);
    expect(sql).toMatch(/CREATE TABLE "investment_tax_rates"/);
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME)\b/i);
    expect(sql).not.toMatch(/ALTER TABLE "(?!investment_tax_rates")/);
  });

  it('the model of schema.prisma maps the same table and columns', () => {
    const model = /model InvestmentTaxRate \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? '';
    expect(model).toMatch(/@@map\("investment_tax_rates"\)/);
    for (const column of ['rule', 'product', 'min_days', 'max_days', 'rate_pct', 'monthly_exemption', 'valid_from', 'valid_to', 'note']) {
      expect(sql).toContain(`"${column}"`);
      if (column.includes('_')) expect(model).toContain(`@map("${column}")`);
    }
  });

  it('seeds exactly the rates the calculation is tested with (spec section 6)', () => {
    const key = (r: TaxRate) => JSON.stringify([r.rule, r.product, r.minDays, r.maxDays, r.ratePct, r.monthlyExemptionCents, r.validFrom, r.validTo]);
    expect([...seeded(sql), ...seeded(migrationOf('_seed_tax_rates_etf_bdr_crypto'))].map(key).sort()).toEqual(SEEDED_TAX_RATES.map(key).sort());
  });

  it('P43 L4: the new rules are an additive enum change and one insert, nothing dropped, updated or deleted', () => {
    const enumSql = migrationOf('_add_tax_rules_etf_bdr_crypto');
    for (const value of ['ETF_SALE', 'BDR_SALE', 'CRYPTO_SALE']) {
      expect(enumSql).toContain(`ALTER TYPE "InvestmentTaxRule" ADD VALUE IF NOT EXISTS '${value}';`);
      expect(/enum InvestmentTaxRule \{([\s\S]*?)\}/.exec(schema)?.[1]).toContain(value);
    }
    const seedSql = migrationOf('_seed_tax_rates_etf_bdr_crypto');
    expect(seedSql).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME|ALTER)\b/i);
    expect(seeded(seedSql).map((r) => r.rule).sort()).toEqual(['BDR_SALE', 'CRYPTO_SALE', 'ETF_SALE']);
  });
});
