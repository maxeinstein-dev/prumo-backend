import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P39 L4 against a real PostgreSQL (invented data): November with an unpaid invoice past its due date and a conferred
 * statement that is R$ 270 off now has pending items, where the close used to say there was nothing.
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 *   TZ=America/Sao_Paulo node ../tools/with-smoke-pg.mjs npx vitest run src/modules/dashboard/month-close.pending.db.test.ts
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('month close: overdue invoice and statement difference, on a real database', () => {
  const scratch = `prumo_test_closepending_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let close: typeof import('./month-close.js');
  let tx: typeof import('../transactions/transactions.service.js');

  const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d);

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
    close = await import('./month-close.js');
    tx = await import('../transactions/transactions.service.js');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('November: the unpaid invoice due Dec 5 is overdue on Dec 10, and the R$ 270 statement gap is pending', async () => {
    const householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    const bank = (await prisma.account.create({ data: { householdId, name: 'Banco Teste', type: 'CHECKING' } })).id;
    await tx.createTransaction({ householdId, accountId: bank, type: 'INCOME', categoryName: 'SALARY', amount: 5000, description: 'salary', date: utc(2026, 11, 2), paid: true, isSplit: false } as never);
    const card = (await prisma.account.create({ data: { householdId, name: 'Cartao Sol', type: 'CREDIT', closingDay: 28, dueDay: 5, creditLimit: 9000, totalLimit: 9000, availableLimit: 9000 } as never })).id;
    await tx.createTransaction({ householdId, accountId: card, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 300, description: 'groceries', date: day(2026, 11, 10), paid: true, isSplit: false } as never);

    const system = (await close.loadMonthClose({ householdId, month: '2026-11', today: utc(2026, 12, 10) })).accounts[0]!.systemBalance;
    await close.saveMonthClosing({ householdId, month: '2026-11', accountId: bank, informedBalance: system + 270, userId: null });

    const data = await close.loadMonthClose({ householdId, month: '2026-11', today: utc(2026, 12, 10) });
    expect(data.ok).toBe(false);
    expect(data.cards[0]!.blockers).toEqual([{ code: 'invoice_overdue', count: 1, amount: 300, dueDate: '2026-12-05' }]);
    expect(data.accounts[0]!.blockers).toEqual([{ code: 'statement_difference', count: 1, amount: 270 }]);
  });
});
