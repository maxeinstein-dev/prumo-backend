import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P43 L3 on a real PostgreSQL: ETF, BDR and crypto in the portfolio, the evolution and the income by class, the view by
 * sector, the comparison with the indexes and "Quanto comprar". Invented data only.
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

describe.skipIf(!adminUrl)('ETF, BDR and crypto in the figures (P43 L3), on a real database', () => {
  const scratch = `prumo_test_l3_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let loader: typeof import('./portfolio.loader.js');
  let evolution: typeof import('./portfolio-evolution.loader.js');
  let income: typeof import('./portfolio-income.loader.js');
  let benchmarks: typeof import('./portfolio-benchmarks.loader.js');
  let contribution: typeof import('./contribution.loader.js');
  let allocation: typeof import('./allocation.js');
  let householdId: string;
  let userId: string;
  const TODAY = '2026-12-07';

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
    loader = await import('./portfolio.loader.js');
    evolution = await import('./portfolio-evolution.loader.js');
    income = await import('./portfolio-income.loader.js');
    benchmarks = await import('./portfolio-benchmarks.loader.js');
    contribution = await import('./contribution.loader.js');
    allocation = await import('./allocation.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.l3@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    const accountId = (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0 } })).id;
    const open = async (data: Record<string, unknown>, amount: number, quantity: number | null, extra: Array<Record<string, unknown>> = []) => {
      const position = await prisma.investmentPosition.create({ data: { householdId, accountId, ...data } as never });
      await prisma.investmentMovement.create({ data: { householdId, positionId: position.id, date: new Date('2026-01-05T00:00:00Z'), type: 'OPENING', amount, ...(quantity === null ? {} : { quantity, unitPrice: amount / quantity }) } });
      for (const m of extra) await prisma.investmentMovement.create({ data: { householdId, positionId: position.id, ...m } as never });
    };
    await open({ kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', name: 'CDB Banco Azul' }, 5000, null);
    await open({ kind: 'STOCK_EXCHANGE', assetClass: 'STOCK', ticker: 'TEST3', name: 'Acao Teste', sector: 'Bancos' }, 1000, 10);
    await open({ kind: 'STOCK_EXCHANGE', assetClass: 'ETF', ticker: 'BOVA11', name: 'ETF Exemplo', sector: 'Indice' }, 1000, 10, [
      { type: 'INCOME', date: new Date('2026-06-10T00:00:00Z'), amount: 20 },
    ]);
    await open({ kind: 'STOCK_EXCHANGE', assetClass: 'BDR', ticker: 'TEST34', name: 'BDR Exemplo', sector: 'Tecnologia' }, 500, 5);
    await open({ kind: 'CRYPTO', assetClass: 'CRYPTO', ticker: 'BTC', name: 'Bitcoin' }, 500, 0.001);
    const quote = (ticker: string, close: number) => prisma.assetQuote.create({ data: { ticker, date: new Date('2026-12-04T00:00:00Z'), close, source: 'test' } });
    await quote('TEST3', 150);
    await quote('BOVA11', 120);
    await quote('TEST34', 120);
    await quote('CRYPTO:BTC', 700000);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const scope = () => ({ householdId, ownerUserId: userId, today: TODAY });

  it('the portfolio has the three classes with their own value and return', async () => {
    const classes = (await loader.loadPortfolio({ householdId, ownerUserId: userId, asOf: TODAY })).groups.flatMap((g) => g.classes);
    const by = Object.fromEntries(classes.map((c) => [c.assetClass, c]));
    expect(by.ETF).toMatchObject({ valueCents: 120000, positionsCount: 1, incomeCents: 2000 });
    expect(by.BDR).toMatchObject({ valueCents: 60000, positionsCount: 1 });
    expect(by.CRYPTO).toMatchObject({ valueCents: 70000, positionsCount: 1, incomeCents: 0 });
    expect(by.ETF!.returnPct).toBe(22);
    expect(by.CRYPTO!.returnPct).toBe(40);
  });

  it('the view by sector keeps stocks and fixed income, and leaves the three classes out', async () => {
    const p = await loader.loadPortfolio({ householdId, ownerUserId: userId, asOf: TODAY });
    expect(p.bySector.map((s) => s.sector)).toEqual(['Renda fixa', 'Bancos']);
    expect(p.bySector.reduce((s, x) => s + x.sharePct, 0)).toBeCloseTo(100, 9);
  });

  it('the evolution by class answers for each of the three, and the whole one holds them all', async () => {
    for (const [cls, value] of [['ETF', 120000], ['BDR', 60000], ['CRYPTO', 70000]] as const) {
      const e = await evolution.loadPortfolioEvolution({ ...scope(), assetClass: cls, period: 'start' });
      expect(e.assetClass).toBe(cls);
      expect(e.points.at(-1)!.valueCents).toBe(value);
    }
    const all = await evolution.loadPortfolioEvolution({ ...scope(), period: 'start' });
    expect(all.points.at(-1)!.valueCents).toBe(500000 + 150000 + 120000 + 60000 + 70000);
  });

  it('the income by class: an ETF paid, a coin did not', async () => {
    const etf = await income.loadPortfolioIncome({ ...scope(), assetClass: 'ETF', period: '12m' });
    expect(etf.last12m.totalCents).toBe(2000);
    const coin = await income.loadPortfolioIncome({ ...scope(), assetClass: 'CRYPTO', period: '12m' });
    expect(coin.last12m.totalCents).toBe(0);
    expect(coin.map.rows).toEqual([]);
  });

  it('the comparison with the indexes is of the whole portfolio, and the new classes have no index of their own', async () => {
    const b = await benchmarks.loadPortfolioBenchmarks(scope());
    expect(b.total.sinceStart).toMatchObject({ benchmark: 'CDI' });
    expect(b.byClass.map((c) => c.assetClass)).toEqual(['FIXED_INCOME', 'STOCK']);
  });

  it('"Quanto comprar" leaves the three classes out, even with money in them', async () => {
    await allocation.replaceAllocation(householdId, userId, [
      { assetClass: 'TREASURY', percent: 0 },
      { assetClass: 'FIXED_INCOME', percent: 70 },
      { assetClass: 'REAL_ESTATE_FUND', percent: 0 },
      { assetClass: 'STOCK', percent: 30 },
      { assetClass: 'ETF', percent: 0 },
      { assetClass: 'BDR', percent: 0 },
      { assetClass: 'CRYPTO', percent: 0 },
    ]);
    const buy = await contribution.loadContribution({ householdId, ownerUserId: userId, amountCents: 100_000, today: TODAY });
    expect(buy.classes.map((c) => c.assetClass)).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
    expect(buy.classes.reduce((s, c) => s + c.buyCents, 0)).toBe(100_000);
  });
});
