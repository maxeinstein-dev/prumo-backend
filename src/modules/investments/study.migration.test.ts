import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Carteira L20 (specs/investimentos-carteira-fase2.md section 8e): an asset the user is studying is a position with no
// movements marked `study`. One hand-written, additive migration: a boolean column, false for every position there is.

const migrationsDir = new URL('../../../prisma/migrations/', import.meta.url);
const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');

describe('add_study_positions migration (carteira L20)', () => {
  const all = readdirSync(migrationsDir).filter((n) => /^\d{14}_/.test(n));
  const folder = all.find((n) => n.endsWith('_add_study_positions'));

  it('exists and runs after the FII data of L19', () => {
    expect(folder).toBeDefined();
    const l19 = all.find((n) => n.endsWith('_add_fii_data'));
    expect(folder! > l19!).toBe(true);
  });

  it('is additive: one column with a default, nothing dropped or rewritten', () => {
    const sql = readFileSync(new URL(`${folder}/migration.sql`, migrationsDir), 'utf8');
    expect(sql).not.toMatch(/^\s*(DROP|UPDATE|DELETE|TRUNCATE)\b|\b(DROP|RENAME) (COLUMN|TABLE|CONSTRAINT)\b|SET NOT NULL/im);
    expect(sql).toMatch(/ALTER TABLE "investment_positions" ADD COLUMN "study" BOOLEAN NOT NULL DEFAULT false;/);
  });

  it('the schema matches', () => {
    const block = /model InvestmentPosition \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? '';
    expect(block).toMatch(/study\s+Boolean\s+@default\(false\)/);
  });
});
