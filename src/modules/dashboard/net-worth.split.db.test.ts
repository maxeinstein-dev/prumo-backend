import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * The parent of an expense split between members sits on an account but never moved its balance (each member pays from
 * their own), so the net worth of past months, rebuilt from the balance and the later entries, must ignore it. Real
 * PostgreSQL, invented data. Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 *
 * Today is 2026-12-10. The account holds 1000 now; an ordinary expense of 100 (15 Nov) and a split parent of 300 (10 Nov).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('net worth of past months with an expense split between members', () => {
  const scratch = `prumo_test_split_nw_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let loadNetWorth: typeof import('./net-worth.loader.js').loadNetWorth;
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    ({ loadNetWorth } = await import('./net-worth.loader.js'));
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('the split parent does not move the account: October ends at 1100, November at 1000', async () => {
    const household = await prisma.household.create({ data: { name: 'Test household' } });
    const [ana, bia] = await Promise.all(
      ['ana', 'bia'].map((n) => prisma.user.create({ data: { email: `${n}@example.com`, displayName: `Membro ${n}` } })),
    );
    for (const u of [ana!, bia!]) await prisma.householdMember.create({ data: { householdId: household.id, userId: u.id, role: 'EDITOR' } });
    const acc = await prisma.account.create({
      data: { householdId: household.id, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: day('2026-01-01') } as never,
    });
    const parent = await prisma.transaction.create({
      data: { householdId: household.id, accountId: acc.id, type: 'EXPENSE', amount: 300, date: day('2026-11-10'), paid: true, isSplit: true, description: 'Mercado dividido Teste', categoryName: 'GROCERIES' } as never,
    });
    for (const u of [ana!, bia!]) await prisma.transactionSplit.create({ data: { transactionId: parent.id, userId: u.id, amount: 150 } });
    await prisma.transaction.create({
      data: { householdId: household.id, accountId: acc.id, type: 'EXPENSE', amount: 100, date: day('2026-11-15'), paid: true, description: 'Padaria Teste', categoryName: 'GROCERIES' } as never,
    });

    const nw = await loadNetWorth({ householdId: household.id, months: 4, today: day('2026-12-10') });
    const m = Object.fromEntries(nw.months.map((x) => [x.month, x]));
    expect(m['2026-10']!.cash).toBe(1100);
    expect(m['2026-11']!.cash).toBe(1000);
    expect(m['2026-12']!.cash).toBe(1000);
  });
});
