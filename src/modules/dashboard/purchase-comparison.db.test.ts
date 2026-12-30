import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * "Simular compra", at once or in installments, against a real PostgreSQL: the CDI and the tax table as the migrations
 * leave them, the free balance of the cash flow without the money of a goal, and the everyday average read from past
 * purchases. Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server. The test creates its own scratch database and drops it.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('purchase at once or in installments, on a real database', () => {
  const scratch = `prumo_test_compra_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const TODAY = day(2026, 12, 10);

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let load: typeof import('./purchase-simulation.loader.js').loadPurchaseSimulation;
  let householdId: string;
  let bank: string;
  let card: string;
  const offer = (over: object = {}) => load({ householdId, totalAmount: 1000, installments: 10, cashPrice: 900, accountId: card, categoryName: 'LEISURE', today: TODAY, ...over });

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
    load = (await import('./purchase-simulation.loader.js')).loadPurchaseSimulation;

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    bank = (await prisma.account.create({ data: { householdId, name: 'Banco Teste', type: 'CHECKING', balance: 5000, totalBalance: 5000, availableBalance: 5000 } })).id;
    card = (await prisma.account.create({ data: { householdId, name: 'Cartao Teste', type: 'CREDIT', closingDay: 5, dueDay: 12, linkedAccountId: bank } })).id;
    await prisma.indexRate.create({ data: { index: 'CDI', date: day(2026, 12, 8), value: 0.05 } });
    await prisma.budget.create({ data: { householdId, categoryName: 'LEISURE', monthlyLimit: 1000, month: day(2026, 12, 1), type: 'EXPENSE', measure: 'OWN_SHARE' } });
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
    const spend = (amount: number, date: Date, accountId: string) => prisma.transaction.create({ data: { householdId, accountId, type: 'EXPENSE', categoryName: 'LEISURE', amount: -amount, date, paid: true } });
    const split = async (amount: number, theirs: number, date: Date, accountId: string) => {
      const t = await spend(amount, date, accountId);
      await prisma.transactionShare.create({ data: { householdId, transactionId: t.id, personId: person.id, direction: 'THEY_OWE_ME', amount: theirs } });
    };
    await split(200, 100, day(2026, 11, 10), bank); // everyday average: 100 mine, 1 month
    await split(80, 40, day(2026, 12, 2), bank); // Pix of this month: 40 mine
    await split(120, 60, day(2026, 12, 3), card); // card of this month: 60 mine
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('compares with the CDI and the tax table of the database, and the ceiling counts Pix and card with my part only', async () => {
    const r = await offer({ ownSharePercent: 50 });
    expect(r.comparison).toMatchObject({
      recommended: 'CASH',
      cash: { fits: true },
      installments: { fits: true, firstDueDate: '2027-01-12' },
      yield: { cdiPercent: 100, cdiDate: '2026-12-08' },
      everyday: { monthly: 100, months: 1 },
    });
    expect(r.comparison!.yield.monthlyPct).toBeGreaterThan(0.8);
    expect(r.comparison!.yield.monthlyPct).toBeLessThan(0.95);
    expect(r.ceilings).toEqual([{
      scope: 'CATEGORY',
      categoryName: 'LEISURE',
      cash: { month: '2026-12', limit: 1000, projected: 550, left: 450 }, // 40 + 60 + half of 900
      installments: { month: '2027-01', limit: 1000, projected: 50, left: 950 },
    }]);
  });

  it('the money kept in a goal does not count to pay at once: the installments become what fits', async () => {
    await prisma.transaction.create({ data: { householdId, accountId: bank, type: 'INCOME', categoryName: 'SALARY', amount: 5000, date: day(2027, 2, 10), paid: false } });
    const before = await offer({ cashPrice: 2500, totalAmount: 2800 });
    expect(before.comparison).toMatchObject({ recommended: 'CASH', reason: 'COST', cash: { fits: true } });

    await prisma.savingsGoal.create({ data: { householdId, accountId: bank, name: 'Reserva Teste', targetAmount: 10000, currentAmount: 3000 } });
    const after = await offer({ cashPrice: 2500, totalAmount: 2800 });
    expect(after.comparison).toMatchObject({ recommended: 'INSTALLMENTS', reason: 'MONEY', cheaper: 'CASH', cash: { fits: false }, installments: { fits: true } });
    expect(after.comparison!.cash.shortfall).toBeGreaterThanOrEqual(500);
  });
});
