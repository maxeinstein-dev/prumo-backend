import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * "Acumulado" of the savings goals (P36 fix): the goals that are kept in an investment account or linked to an open
 * investment position are NOT in the value (their money is already in Investimentos) and are NOT in `count` either;
 * they are counted apart in `inInvestmentsCount`. Against a real PostgreSQL, invented data. Opt-in like the other
 * *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 *
 * Scenario: three goals of the household:
 *  - one on a checking account (250.00): counted, and it is in the value;
 *  - one on an investment account (400.00): left out of the value, counted in inInvestmentsCount;
 *  - one linked to an open investment position (900.00): left out of the value, counted in inInvestmentsCount.
 * Expected: count 1, inInvestmentsCount 2, cents 25000.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('savings goals in investments: count and inInvestmentsCount, on a real database', () => {
  const scratch = `prumo_test_goalscount_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a goal in an investment account and a goal with an open position are not counted; the checking one is', async () => {
    const { loadGoalsHeld } = await import('./money-definitions.loader.js');
    const householdId = (await prisma.household.create({ data: { name: 'Casa Teste Metas' } })).id;
    const account = (name: string, type: string) =>
      prisma.account.create({ data: { householdId, name, type: type as never, balance: 0, totalBalance: 0, availableBalance: 0 } });
    const checking = await account('Conta Corrente Teste', 'CHECKING');
    const broker = await account('Corretora Teste', 'INVESTMENT');

    await prisma.savingsGoal.create({ data: { householdId, accountId: checking.id, name: 'Meta em Corrente Teste', targetAmount: 900, currentAmount: 250 } });
    await prisma.savingsGoal.create({ data: { householdId, accountId: broker.id, name: 'Meta na Corretora Teste', targetAmount: 900, currentAmount: 400 } });
    const withPosition = await prisma.savingsGoal.create({ data: { householdId, name: 'Meta com Posicao Teste', targetAmount: 1200, currentAmount: 900 } });
    await prisma.investmentPosition.create({
      data: { householdId, accountId: broker.id, kind: 'FIXED_INCOME', name: 'CDB Teste', savingsGoalId: withPosition.id },
    });

    expect(await loadGoalsHeld(householdId)).toEqual({ cents: 25000, count: 1, inInvestmentsCount: 2 });
  });
});
