import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Carteira L16b: the rating of an asset, the user's yes/no questions and their answers, and the history of the calculated
// contributions come in one hand-written, additive migration: pin it against the schema.

const migrationsDir = new URL('../../../prisma/migrations/', import.meta.url);
const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');

function migration(): { folder: string; sql: string } {
  const folder = readdirSync(migrationsDir).find((name) => name.endsWith('_add_asset_ratings'));
  if (!folder) throw new Error('migration add_asset_ratings not found');
  return { folder, sql: readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8') };
}

function modelBlock(name: string): string {
  const match = new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`).exec(schema);
  if (!match?.[1]) throw new Error(`model ${name} not found in schema.prisma`);
  return match[1];
}

describe('add_asset_ratings migration', () => {
  const { folder, sql } = migration();

  it('runs after the L15 migration (migrations go in sequence: L15, then L16, then L17)', () => {
    const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
    const l15 = all.find((n) => n.endsWith('_add_investment_tax_rates'));
    expect(l15).toBeDefined();
    expect(folder > l15!).toBe(true);
    // The L17 sector column comes after this one (portfolio-sector.test.ts checks it from its side).
    const l17 = all.find((n) => n.endsWith('_add_position_sector'));
    if (l17) expect(l17 > folder).toBe(true);
  });

  it('is additive: one optional column and three new tables, nothing dropped, updated or deleted', () => {
    // No statement drops, rewrites or removes anything (ON DELETE/UPDATE CASCADE of the new keys are not statements).
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE)\b|\b(DROP|RENAME) (COLUMN|TABLE|CONSTRAINT)\b/im);
    expect(sql).toMatch(/ALTER TABLE "investment_positions" ADD COLUMN "rating" SMALLINT;/);
    expect(sql.match(/CREATE TABLE/g)).toHaveLength(3);
    expect(sql).toMatch(/CREATE TABLE "rating_questions"/);
    expect(sql).toMatch(/CREATE TABLE "rating_answers"/);
    expect(sql).toMatch(/CREATE TABLE "investment_contributions"/);
  });

  it('the database enforces a rating from 0 to 10, and a contribution above zero', () => {
    expect(sql).toMatch(/CHECK \("rating" IS NULL OR "rating" BETWEEN 0 AND 10\)/);
    expect(sql).toMatch(/CHECK \("amount_cents" > 0\)/);
  });

  it('an answer is one per question and asset, and goes away with its question or its asset', () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX "rating_answers_question_id_position_id_key" ON "rating_answers"\("question_id", "position_id"\)/);
    expect(sql).toMatch(/"rating_answers_question_id_fkey" FOREIGN KEY \("question_id"\) REFERENCES "rating_questions"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"rating_answers_position_id_fkey" FOREIGN KEY \("position_id"\) REFERENCES "investment_positions"\("id"\) ON DELETE CASCADE/);
  });

  it('the schema matches: the rating on the position, the three models', () => {
    expect(modelBlock('InvestmentPosition')).toMatch(/rating\s+Int\?\s+@db\.SmallInt/);
    expect(modelBlock('RatingQuestion')).toMatch(/@@map\("rating_questions"\)/);
    expect(modelBlock('RatingAnswer')).toMatch(/@@unique\(\[questionId, positionId\]\)/);
    expect(modelBlock('InvestmentContribution')).toMatch(/split\s+Json/);
  });
});
