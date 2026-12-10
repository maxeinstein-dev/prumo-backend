import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P36 L3: an account only counts in the net worth from the day it exists (its creation, or its first entry or value
 * when the history was imported before it), on a real PostgreSQL with invented data. Opt-in like the other
 * *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 *
 * Today is 2026-12-10; the window is 2026-09 .. 2026-12.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('P36 L3: the net worth of past months ignores accounts that did not exist yet', () => {
  const scratch = `prumo_test_p36l3_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let loadNetWorth: typeof import('./net-worth.loader.js').loadNetWorth;
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

  const newHousehold = async () => (await prisma.household.create({ data: { name: 'Test household' } })).id;
  const account = (householdId: string, name: string, type: string, balance: number, createdAt: string, extra: Record<string, unknown> = {}) =>
    prisma.account.create({
      data: { householdId, name, type: type as never, balance, totalBalance: balance, availableBalance: balance, createdAt: new Date(createdAt.length === 10 ? `${createdAt}T00:00:00.000Z` : createdAt), ...extra } as never,
    });
  const byMonth = async (householdId: string) => {
    const nw = await loadNetWorth({ householdId, months: 4, today: day('2026-12-10') });
    return Object.fromEntries(nw.months.map((m) => [m.month, m]));
  };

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
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    await admin.end();
  });

  it('an investment account created in December with 5000 does not raise September, October or November', async () => {
    const hh = await newHousehold();
    await account(hh, 'Conta Teste', 'CHECKING', 1000, '2026-01-01');
    await account(hh, 'Corretora Teste', 'INVESTMENT', 5000, '2026-12-05');
    const m = await byMonth(hh);
    expect(m['2026-09']!.investments).toBe(0);
    expect(m['2026-10']!.investments).toBe(0);
    expect(m['2026-11']!.investments).toBe(0);
    expect(m['2026-11']!.total).toBe(1000);
    expect(m['2026-12']!.investments).toBe(5000);
    expect(m['2026-12']!.total).toBe(6000);
  });

  it('a cash account created in December does not raise the earlier months either', async () => {
    const hh = await newHousehold();
    await account(hh, 'Conta Nova Teste', 'CHECKING', 800, '2026-12-02');
    const m = await byMonth(hh);
    expect(m['2026-10']!.cash).toBe(0);
    expect(m['2026-12']!.cash).toBe(800);
  });

  it('an account created in December with entries imported from September keeps showing from September', async () => {
    const hh = await newHousehold();
    const acc = await account(hh, 'Conta Importada Teste', 'CHECKING', 1500, '2026-12-05');
    // history imported after the account was created: salary on 15 Sep (paid), spending on 20 Oct (paid)
    await prisma.transaction.create({ data: { householdId: hh, accountId: acc.id, type: 'INCOME', amount: 2000, date: day('2026-09-15'), paid: true, description: 'Salario Teste' } as never });
    await prisma.transaction.create({ data: { householdId: hh, accountId: acc.id, type: 'EXPENSE', amount: 500, date: day('2026-10-20'), paid: true, description: 'Mercado Teste' } as never });
    const m = await byMonth(hh);
    expect(m['2026-09']!.cash).toBe(2000); // 1500 today, minus the -500 of October that came after
    expect(m['2026-10']!.cash).toBe(1500);
    expect(m['2026-11']!.cash).toBe(1500);
  });

  it('a position bought in December is not in the months before', async () => {
    const hh = await newHousehold();
    const acc = await account(hh, 'Corretora Posicao Teste', 'INVESTMENT', 3000, '2026-12-03');
    const position = await prisma.investmentPosition.create({
      data: { householdId: hh, accountId: acc.id, kind: 'FIXED_INCOME', name: 'CDB Teste', indexer: 'CDI', rate: 100 },
    });
    await prisma.investmentMovement.create({
      data: { householdId: hh, positionId: position.id, date: day('2026-12-08'), type: 'BUY', amount: 3000 },
    });
    const m = await byMonth(hh);
    expect(m['2026-10']!.investments).toBe(0);
    expect(m['2026-11']!.investments).toBe(0);
    expect(m['2026-12']!.investments).toBeGreaterThan(0);
  });

  it('a card with a debt of 2000 and no purchase, registered in December, does not make October and November negative', async () => {
    const hh = await newHousehold();
    await account(hh, 'Conta Teste', 'CHECKING', 1000, '2026-12-02');
    await account(hh, 'Cartao Teste', 'CREDIT', 2000, '2026-12-02', { closingDay: 5, dueDay: 12 });
    const m = await byMonth(hh);
    expect(m['2026-10']!.total).toBe(0);
    expect(m['2026-11']!.total).toBe(0);
    expect(m['2026-10']!.cardDebt).toBe(0);
    expect(m['2026-12']!.cardDebt).toBe(2000);
    expect(m['2026-12']!.total).toBe(-1000);
  });

  it('a savings account registered on 01/12 with 10000 and an opening balance date in 2024 shows in the past months', async () => {
    const hh = await newHousehold();
    await account(hh, 'Poupanca Teste', 'SAVINGS', 10000, '2026-12-01', { openingBalanceDate: day('2024-06-01') });
    const m = await byMonth(hh);
    expect(m['2026-09']!.cash).toBe(10000);
    expect(m['2026-10']!.cash).toBe(10000);
    expect(m['2026-12']!.cash).toBe(10000);
  });

  it('an opening balance date inside the window starts the account on that day', async () => {
    const hh = await newHousehold();
    await account(hh, 'Poupanca Teste', 'SAVINGS', 10000, '2026-12-01', { openingBalanceDate: day('2026-10-15') });
    const m = await byMonth(hh);
    expect(m['2026-09']!.cash).toBe(0);
    expect(m['2026-10']!.cash).toBe(10000);
  });

  it('an account created at night in Sao Paulo counts from that Sao Paulo day, not from the UTC day', async () => {
    const hh = await newHousehold();
    // 2026-12-01T02:00Z is 30 Nov 23:00 in Sao Paulo: the account already existed at the end of November
    await account(hh, 'Conta Noite Teste', 'CHECKING', 800, '2026-12-01T02:00:00.000Z');
    const m = await byMonth(hh);
    expect(m['2026-10']!.cash).toBe(0);
    expect(m['2026-11']!.cash).toBe(800);
  });
});
