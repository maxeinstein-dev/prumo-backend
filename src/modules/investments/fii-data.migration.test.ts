import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Carteira L19: the numbers of the FIIs (informes of the CVM, liquidity of the B3) in two new tables, the optional rule
// of a question and the informe an answer of the user was given against. One hand-written, additive migration.

const migrationsDir = new URL('../../../prisma/migrations/', import.meta.url);
const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');

function modelBlock(name: string): string {
  const match = new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`).exec(schema);
  if (!match?.[1]) throw new Error(`model ${name} not found in schema.prisma`);
  return match[1];
}

describe('add_fii_data migration (carteira L19)', () => {
  const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
  const folder = all.find((n) => n.endsWith('_add_fii_data'));

  it('exists and runs after the sector suggestions of L17b and L17c', () => {
    expect(folder).toBeDefined();
    const l17b = all.find((n) => n.endsWith('_add_sector_suggestions'));
    const l17c = all.find((n) => n.endsWith('_add_sector_suggestion_runs'));
    if (l17c) expect(folder! > l17c).toBe(true);
    expect(folder! > l17b!).toBe(true);
  });

  it('is additive: two tables and three optional columns, nothing dropped or rewritten', () => {
    const sql = readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE)\b|\b(DROP|RENAME) (COLUMN|TABLE|CONSTRAINT)\b|SET NOT NULL/im);
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(2);
    expect(sql).toMatch(/CREATE TABLE "fii_funds"[\s\S]*PRIMARY KEY \("ticker"\)/);
    expect(sql).toMatch(/CREATE TABLE "fii_monthly"[\s\S]*PRIMARY KEY \("ticker", "month"\)/);
    expect(sql).toMatch(/ALTER TABLE "rating_questions" ADD COLUMN "rule_indicator" VARCHAR\(32\),\s*ADD COLUMN "rule_op" VARCHAR\(2\),\s*ADD COLUMN "rule_limit" DECIMAL\(20,6\);/);
    expect(sql).toMatch(/ALTER TABLE "rating_answers" ADD COLUMN "auto_ref" VARCHAR\(10\);/);
  });

  it('the schema matches', () => {
    expect(modelBlock('RatingQuestion')).toMatch(/ruleIndicator\s+String\?\s+@map\("rule_indicator"\)/);
    expect(modelBlock('RatingAnswer')).toMatch(/autoRef\s+String\?\s+@map\("auto_ref"\)/);
    expect(modelBlock('FiiFund')).toMatch(/@@map\("fii_funds"\)/);
    expect(modelBlock('FiiMonthly')).toMatch(/@@id\(\[ticker, month\]\)/);
  });
});

// Carteira L19b: the administration fee of each month and the largest asset of the latest informe trimestral (funds without properties).
describe('add_fii_asset_and_fee migration (carteira L19b)', () => {
  const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
  const folder = all.find((n) => n.endsWith('_add_fii_asset_and_fee'));

  it('exists, runs after the one of L19 and only adds optional columns', () => {
    expect(folder).toBeDefined();
    expect(folder! > all.find((n) => n.endsWith('_add_fii_data'))!).toBe(true);
    const sql = readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE)\b|\b(DROP|RENAME) (COLUMN|TABLE|CONSTRAINT)\b|SET NOT NULL|CREATE TABLE/im);
    expect(sql).toMatch(/ALTER TABLE "fii_monthly" ADD COLUMN "admin_fee" DECIMAL\(14,10\);/);
    expect(sql).toMatch(/ALTER TABLE "fii_funds" ADD COLUMN "asset_quarter_end" DATE,\s*ADD COLUMN "top_asset_pct" DECIMAL\(9,4\);/);
  });

  it('the schema matches', () => {
    expect(modelBlock('FiiMonthly')).toMatch(/adminFee\s+Decimal\?\s+@map\("admin_fee"\)/);
    expect(modelBlock('FiiFund')).toMatch(/topAssetPct\s+Decimal\?\s+@map\("top_asset_pct"\)/);
    expect(modelBlock('FiiFund')).toMatch(/assetQuarterEnd\s+DateTime\?\s+@map\("asset_quarter_end"\)/);
  });
});

// Graham e Gordon 07: the vacancy of the properties, with why there is none and the almost empty ones.
describe('add_fii_vacancy migration', () => {
  const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
  const folder = all.find((n) => n.endsWith('_add_fii_vacancy'));

  it('exists and only adds optional columns', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE)\b|\b(DROP|RENAME) (COLUMN|TABLE|CONSTRAINT)\b|NOT NULL|CREATE TABLE/im);
    for (const [column, field] of [['vacancy_quarter_end', 'vacancyQuarterEnd'], ['vacancy_pct', 'vacancyPct'], ['vacancy_missing', 'vacancyMissing'], ['vacancy_empty_count', 'vacancyEmptyCount'], ['vacancy_empty_points', 'vacancyEmptyPoints']]) {
      expect(sql).toContain(`ADD COLUMN "${column}"`);
      expect(modelBlock('FiiFund')).toMatch(new RegExp(`${field}\\s+\\w+\\?\\s+@map\\("${column}"\\)`));
    }
  });
});
