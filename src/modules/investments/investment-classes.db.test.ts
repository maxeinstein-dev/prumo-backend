import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P43 L1 on a real PostgreSQL: an ETF of the exchange in the ETF class shows its slice in the portfolio and gets none of
 * the questions of stocks; the plan saves crypto at 0; a class at 0 with money is above the plan and out of "Quanto
 * comprar". Invented data only.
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

describe.skipIf(!adminUrl)('ETF, BDR and crypto classes (P43 L1), on a real database', () => {
  const scratch = `prumo_test_classes_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./investments.service.js');
  let allocation: typeof import('./allocation.js');
  let ratings: typeof import('./ratings.service.js');
  let loader: typeof import('./portfolio.loader.js');
  let contribution: typeof import('./contribution.loader.js');
  let householdId: string;
  let userId: string;
  let accountId: string;
  let etfId: string;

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
    service = await import('./investments.service.js');
    allocation = await import('./allocation.js');
    ratings = await import('./ratings.service.js');
    loader = await import('./portfolio.loader.js');
    contribution = await import('./contribution.loader.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.classes@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    accountId = (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0 } })).id;
    const cdb = await prisma.investmentPosition.create({ data: { householdId, accountId, kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', name: 'CDB Banco Azul' } });
    await prisma.investmentMovement.create({ data: { householdId, positionId: cdb.id, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', amount: 7000 } });
    const etf = await prisma.investmentPosition.create({ data: { householdId, accountId, kind: 'STOCK_EXCHANGE', assetClass: 'ETF', ticker: 'BOVA11', name: 'ETF Exemplo' } });
    etfId = etf.id;
    await prisma.investmentMovement.create({ data: { householdId, positionId: etfId, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 30, unitPrice: 100, amount: 3000 } });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const classesOf = async () => (await loader.loadPortfolio({ householdId, ownerUserId: userId, asOf: '2026-12-07' })).groups.flatMap((g) => g.classes);

  it('the enum takes the new classes and an ETF of the exchange shows its slice in the portfolio', async () => {
    const etf = (await classesOf()).find((c) => c.assetClass === 'ETF')!;
    expect(etf.positionsCount).toBe(1);
    expect(etf.sharePct).toBeGreaterThan(0);
    expect(etf.positions[0]).toMatchObject({ ticker: 'BOVA11', assetClass: 'ETF' });
  });

  it('the stock questions do not apply: no question for the class, and a rating answer is refused', async () => {
    const position = await service.loadPosition(etfId);
    const view = await ratings.getPositionRating(position, userId);
    expect(view).toMatchObject({ assetClass: 'ETF', questionsCount: 0 });
    await expect(ratings.savePositionRating(position, userId, { rating: 5 })).rejects.toThrow(/FIIs and stocks/i);
    await expect(ratings.replaceRatingQuestions(householdId, userId, 'ETF' as never, [{ text: 'Taxa baixa?' }])).rejects.toThrow();
  });

  it('the position can change from stock to ETF and the exchange kind is kept; crypto is refused on the exchange kind', async () => {
    const stock = await prisma.investmentPosition.create({ data: { householdId, accountId, kind: 'STOCK_EXCHANGE', assetClass: 'STOCK', ticker: 'IVVB11', name: 'ETF cadastrado como acao' } });
    const updated = await service.updatePosition(await service.loadPosition(stock.id), { assetClass: 'ETF' });
    expect(updated.assetClass).toBe('ETF');
    await expect(service.updatePosition(await service.loadPosition(stock.id), { assetClass: 'CRYPTO' })).rejects.toThrow(/CRYPTO/);
    await prisma.investmentPosition.delete({ where: { id: stock.id } });
  });

  it('the plan saves crypto at 0, without a "below" for it; the ETF with money at 0% is above, and gets no purchase', async () => {
    const targets = [
      { assetClass: 'TREASURY' as const, percent: 0 },
      { assetClass: 'FIXED_INCOME' as const, percent: 100 },
      { assetClass: 'REAL_ESTATE_FUND' as const, percent: 0 },
      { assetClass: 'STOCK' as const, percent: 0 },
      { assetClass: 'ETF' as const, percent: 0 },
      { assetClass: 'BDR' as const, percent: 0 },
      { assetClass: 'CRYPTO' as const, percent: 0 },
    ];
    await allocation.replaceAllocation(householdId, userId, targets);
    expect((await allocation.getAllocation(householdId, userId)).targets.find((t) => t.assetClass === 'CRYPTO')).toEqual({ assetClass: 'CRYPTO', percent: 0 });
    const by = Object.fromEntries((await classesOf()).map((c) => [c.assetClass, c]));
    expect(by.CRYPTO).toBeUndefined();
    expect(by.ETF).toMatchObject({ plannedPct: 0, status: 'ABOVE', missingCents: 0 });
    expect(by.ETF!.aboveCents).toBe(300_000);
    const buy = await contribution.loadContribution({ householdId, ownerUserId: userId, amountCents: 100_000, today: '2026-12-07' });
    expect(buy.classes.map((c) => c.assetClass)).not.toContain('ETF');
    expect(buy.classes.reduce((s, c) => s + c.buyCents, 0)).toBe(100_000);
  });
});
