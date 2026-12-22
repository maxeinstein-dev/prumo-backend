import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Balance of a person up to a month, on real PostgreSQL (the relation filter and the date columns): a purchase in 3
 * installments on the card, a split expense of the account, an expense the person paid and a settlement. Invented data.
 * Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('balance of a person up to a month', () => {
  const scratch = `prumo_test_balmonth_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let people: typeof import('./people.service.js');
  let settlements: typeof import('./settlements.service.js');
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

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
    people = await import('./people.service.js');
    settlements = await import('./settlements.service.js');
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    await admin.end();
  });

  it('leaves the later installments out, and the two parts add up to the balance', async () => {
    const { id: householdId } = await prisma.household.create({ data: { name: 'Casa Teste' } });
    // Closes on the 25th, due on the 5th of the next month
    const card = await prisma.account.create({ data: { householdId, name: 'Cartão Teste', type: 'CREDIT', closingDay: 25, dueDay: 5 } });
    const checking = await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING' } });
    const bia = await prisma.person.create({ data: { householdId, name: 'Bia Teste' } });
    const expense = async (data: { accountId?: string; date: string; competenceMonth?: string }, amount: number, direction: 'THEY_OWE_ME' | 'I_OWE_THEM' = 'THEY_OWE_ME') => {
      const created = await prisma.transaction.create({
        data: { householdId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: amount * 2, accountId: data.accountId ?? null, date: day(data.date), competenceMonth: data.competenceMonth ?? null },
      });
      await prisma.transactionShare.create({ data: { householdId, transactionId: created.id, personId: bia.id, amount, direction } });
    };
    // Due in November, December and January
    for (const date of ['2026-10-24', '2026-11-24', '2026-12-24']) await expense({ accountId: card.id, date }, 50);
    await expense({ accountId: checking.id, date: '2026-10-31', competenceMonth: '2026-11' }, 20);
    await expense({ date: '2026-11-30' }, 12, 'I_OWE_THEM');
    await prisma.settlement.create({ data: { householdId, personId: bia.id, direction: 'RECEIVED', amount: 30, date: day('2026-11-30') } });

    const at = async (month: string) => (await people.listBalances(householdId, undefined, month))[0]!;
    expect(await at('2026-10')).toMatchObject({ balance: 128, upToMonth: { balance: 0 }, futureBalance: 128 });
    expect(await at('2026-11')).toMatchObject({
      balance: 128,
      upToMonth: { month: '2026-11', owedToMe: 70, iOwe: 12, received: 30, paid: 0, balance: 28 },
      futureBalance: 100,
    });
    expect(await at('2026-12')).toMatchObject({ upToMonth: { balance: 78 }, futureBalance: 50 });
    expect(await at('2027-01')).toMatchObject({ upToMonth: { balance: 128 }, futureBalance: 0 });

    // The settlement of November paid in December, a refund split like the purchase, and the rows of each month
    const { id: late } = await prisma.settlement.create({
      data: { householdId, personId: bia.id, direction: 'RECEIVED', amount: 28, date: day('2026-12-03'), competenceMonth: '2026-11' },
    });
    const refund = await prisma.transaction.create({
      data: { householdId, type: 'INCOME', isRefund: true, categoryName: 'OTHER_INCOME', amount: 20, accountId: card.id, date: day('2026-11-26') },
    });
    await prisma.transactionShare.create({ data: { householdId, transactionId: refund.id, personId: bia.id, amount: 10, direction: 'THEY_OWE_ME' } });
    expect(await at('2026-11')).toMatchObject({ balance: 90, inMonth: { balance: 0 }, previousBalance: 0, futureBalance: 90 });
    const months = await people.listMonths(householdId, bia.id);
    expect(months.map((m) => [m.month, m.balance])).toEqual([['2027-01', 40], ['2026-12', 50], ['2026-11', 0]]);
    for (const m of months) expect(m.entries.reduce((sum, e) => sum + e.signed, 0)).toBe(m.balance);

    await settlements.updateSettlement(householdId, late, { competenceMonth: null });
    expect(await at('2026-11')).toMatchObject({ inMonth: { balance: 28 } });
    expect(await at('2026-12')).toMatchObject({ inMonth: { balance: 22 }, previousBalance: 28 });
    // The database refuses what is not a month
    await expect(prisma.settlement.update({ where: { id: late }, data: { competenceMonth: '2026-99' } })).rejects.toThrow();
  });
});
