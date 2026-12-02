import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P27 L6 on a real PostgreSQL: the percentage column and the income base table round-trip, the base follows the month
 * (history), and a fixed amount typed over a percentage takes the percentage off. Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (any database of it). The test creates its own scratch
 * database, applies the migrations, runs the scenarios and drops it. Never point it at a server that holds real data.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('income base and percentage ceilings (P27 L6), on a real database', () => {
  const scratch = `recta_test_income_share_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let budgets: typeof import('./budgets.service.js');
  let base: typeof import('./income-base.service.js');
  let householdId: string;

  const limitOf = async (month: string, name: string) => (await budgets.getBudgetSummary({ householdId, month } as never)).budgets.find((b) => b.categoryName === name)!;

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const scratchUrl = new URL(adminUrl!);
    scratchUrl.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: scratchUrl.toString() } });
    process.env.DATABASE_URL = scratchUrl.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    budgets = await import('./budgets.service.js');
    base = await import('./income-base.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a percentage budget with no base has no ceiling; then follows the value typed for each month, and back to none when it is removed', async () => {
    const created = await budgets.createBudget({ householdId, categoryName: 'GROCERIES', incomeSharePercent: 12.5, month: new Date(2026, 0, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    expect(created).toMatchObject({ limitForm: 'share', incomeSharePercent: 12.5, monthlyLimit: null });

    expect(await limitOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: null, limitForm: 'share', isOverBudget: false });

    await base.setIncomeBase(householdId, { amount: 4000, month: '2026-11' });
    const view = await base.setIncomeBase(householdId, { amount: 5000, month: '2026-12' });
    expect(view.current).toEqual({ amount: 5000, since: '2026-12' });
    expect(view.history.map((h) => h.month)).toEqual(['2026-12', '2026-11']);
    expect(await limitOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: 625 });
    expect(await limitOf('2026-11', 'GROCERIES')).toMatchObject({ monthlyLimit: 500 });

    // Confirming again for the same month replaces its amount instead of adding a row
    await base.setIncomeBase(householdId, { amount: 5200, month: '2026-12' });
    expect(await prisma.householdIncomeBase.count({ where: { householdId } })).toBe(2);
    expect(await limitOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: 650 });
    expect(await limitOf('2026-11', 'GROCERIES')).toMatchObject({ monthlyLimit: 500 });
    // A value holds for its own month only: October has none (no salary in this scenario, so no automatic base either)
    expect(await limitOf('2026-10', 'GROCERIES')).toMatchObject({ monthlyLimit: null });

    // Removing the value of December brings the automatic base back (none here): the ceiling is not calculable again
    const removed = await base.deleteIncomeBase(householdId, '2026-12');
    expect(removed).toMatchObject({ source: null, manual: null, effective: null });
    expect(await prisma.householdIncomeBase.count({ where: { householdId } })).toBe(1);
    expect(await limitOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: null });
    await base.setIncomeBase(householdId, { amount: 5200, month: '2026-12' });
  });

  it('typing a fixed amount takes the percentage off the row', async () => {
    const row = await prisma.budget.findFirstOrThrow({ where: { householdId, categoryName: 'GROCERIES' } });
    const updated = await budgets.updateBudget(row.id, { monthlyLimit: 300 });
    expect(updated).toMatchObject({ limitForm: 'fixed', incomeSharePercent: null, monthlyLimit: 300 });
    const stored = await prisma.budget.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.incomeSharePercent).toBeNull();
    expect(await limitOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: 300, limitForm: 'fixed' });
  });
});
