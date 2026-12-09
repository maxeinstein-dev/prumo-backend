import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P34 L2: the list of recurrences respects the `type` filter the Renda screen sends. A recurrence is income when its
 * category is an income one (built-in, or a custom category of type INCOME); the filter must return only that kind,
 * and no filter returns both. Against a real PostgreSQL, because the type comes from the category rows of the household.
 * Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server. The test creates its own scratch database, applies the
 * migrations, runs the scenarios and drops it. Never point it at a server that holds real data.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('listing recurrences by type (P34 L2), on a real database', () => {
  const scratch = `prumo_test_rec_type_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./recurring-transactions.service.js');

  let householdId: string;
  let account: string;
  const START = new Date(Date.UTC(2026, 0, 5));
  const NEXT = new Date(Date.UTC(2026, 11, 20));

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
    service = await import('./recurring-transactions.service.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    account = (await prisma.account.create({ data: { householdId, name: 'Conta Alfa', type: 'CHECKING', balance: 0, totalBalance: 0, availableBalance: 0 } })).id;
    const custom = await prisma.category.create({ data: { householdId, name: 'Bico Teste', type: 'INCOME' } });

    const recurrence = (categoryName: string, description: string, amount: number) =>
      prisma.recurringTransaction.create({
        data: { householdId, accountId: account, categoryName, description, amount, frequency: 'MONTHLY', startDate: START, nextRunAt: NEXT },
      });
    await recurrence('SALARY', 'Salario Teste', 3000); // built-in income
    await recurrence(`CUSTOM:${custom.id}`, 'Bico Teste', 400); // custom income
    await recurrence('HOUSING', 'Aluguel Teste', 1500); // built-in expense
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const names = (rows: Array<{ description: string | null }>) => rows.map((r) => r.description).sort();

  it('type=INCOME returns only the income recurrences (built-in and custom), no expense', async () => {
    const rows = await service.listRecurringTransactions({ householdId, type: 'INCOME' });
    expect(names(rows)).toEqual(['Bico Teste', 'Salario Teste']);
  });

  it('type=EXPENSE returns only the expense recurrences, no income', async () => {
    const rows = await service.listRecurringTransactions({ householdId, type: 'EXPENSE' });
    expect(names(rows)).toEqual(['Aluguel Teste']);
  });

  it('without the type filter the listing still returns all of them', async () => {
    const rows = await service.listRecurringTransactions({ householdId });
    expect(names(rows)).toEqual(['Aluguel Teste', 'Bico Teste', 'Salario Teste']);
  });
});
