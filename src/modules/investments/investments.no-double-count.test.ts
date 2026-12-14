import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Structural guard (P21, risk "contar duas vezes"): the investments module may never create a lançamento (Transaction).
 * The aporte is a transfer (already in the balance) and a buy consumes it; a Transaction for the same buy would take the
 * money out twice, and an income is not the month's revenue.
 *
 * Since 14/12/2026 the stored balance of an investment account IS the cash at the broker, and a movement moves it. That is
 * allowed in ONE file only, investments.cash.ts, which may use the balance service and the account lock and nothing
 * else; every other file of the module still may not touch the balance. A second place moving it would count twice.
 */
const dir = dirname(fileURLToPath(import.meta.url));
const CASH_FILE = 'investments.cash.ts';
const all = readdirSync(dir)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(dir, f), 'utf8') }));
const sources = all.filter((s) => s.file !== CASH_FILE);
const cash = all.find((s) => s.file === CASH_FILE);

const forbidden: Array<[string, RegExp]> = [
  ['a Transaction model access', /\b(prisma|tx|db)\s*\.\s*transaction\s*\./],
  ['a write to the stored balance of an account', /\.\s*account\s*\.\s*(update|updateMany|upsert|create)\b/],
  ['the balance service', /balance\.service/],
  ['the account row lock helper', /lock-accounts/],
  ['a raw write to transactions or accounts', /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?(transactions|accounts)\b/i],
];

describe('investments module never touches transactions or account balances', () => {
  it('found the module sources', () => {
    expect(sources.length).toBeGreaterThan(2);
  });
  it.each(forbidden)('has no %s', (label, pattern) => {
    const hits = sources.filter((s) => pattern.test(s.text)).map((s) => s.file);
    expect(hits, `${label} in ${hits.join(', ')}`).toEqual([]);
  });
});

describe('the one file that moves the balance (investments.cash.ts)', () => {
  it('exists and uses only the incremental balance update, under the account lock', () => {
    expect(cash, 'investments.cash.ts').toBeDefined();
    expect(cash!.text).toMatch(/updateBalanceForNormalTransaction/);
    expect(cash!.text).toMatch(/lockAccountsInOrder/);
  });
  it.each([forbidden[0]!, forbidden[1]!, forbidden[4]!])('has no %s', (label, pattern) => {
    expect(pattern.test(cash!.text), label).toBe(false);
  });
  it('is the only file of the module that imports the balance service', () => {
    const importers = all.filter((s) => /balance\.service/.test(s.text.replace(/\/\*[\s\S]*?\*\//g, ''))).map((s) => s.file);
    expect(importers).toEqual([CASH_FILE]);
  });
});
