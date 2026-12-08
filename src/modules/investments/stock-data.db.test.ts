import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Carteira L21 on a real PostgreSQL: a question of stocks linked to a rule of stocks is answered from stock_companies
 * and stock_years; a rule of FIIs on a question of stocks is refused. Invented companies only.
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

describe.skipIf(!adminUrl)('automatic answers of stocks (carteira L21), on a real database', () => {
  const scratch = `prumo_test_stock_data_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  const A = '11.111.111/0001-11';

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let ratings: typeof import('./ratings.service.js');
  let service: typeof import('./investments.service.js');
  let householdId: string;
  let userId: string;
  let stock: string;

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
    ratings = await import('./ratings.service.js');
    service = await import('./investments.service.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.teste@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    const broker = await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0 } });
    stock = (await prisma.investmentPosition.create({ data: { householdId, accountId: broker.id, kind: 'STOCK_EXCHANGE', assetClass: 'STOCK', ticker: 'TEST3', name: 'Empresa Teste' } })).id;
    await prisma.investmentMovement.create({ data: { householdId, positionId: stock, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 10, unitPrice: 20, amount: 200 } });
    await prisma.stockCompany.create({
      data: { ticker: 'TEST3', cnpj: A, shareClass: 'ON', segment: 'Novo Mercado', listingStart: new Date('2010-01-04T00:00:00Z'), fcaRef: new Date('2026-01-01T00:00:00Z') },
    });
    await prisma.stockYear.createMany({
      data: [2021, 2022, 2023, 2024, 2025].map((year) => ({ cnpj: A, year, revenue: 1000, ebit: 200, netIncome: year === 2023 ? -10 : 150, equity: 1200, dividends: -50, epsOn: 1.5 })),
    });
    // L21b: the last twelve months up to the latest quarter (loans and cash not in the statements read).
    await prisma.stockTtm.create({ data: { cnpj: A, periodEnd: new Date('2026-09-30T00:00:00Z'), revenue: 1000, ebit: 200, netIncome: 150, equity: 1200, epsOn: 1.5 } });
    await prisma.assetQuote.create({ data: { ticker: 'TEST3', date: new Date('2026-12-04T00:00:00Z'), close: 18 } });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a rule of FIIs on a question of stocks is refused', async () => {
    await expect(ratings.replaceRatingQuestions(householdId, userId, 'STOCK', [{ text: 'Patrimônio?', rule: { indicator: 'NET_WORTH', op: '>', limit: 1 } }])).rejects.toThrow(/indicator/);
  });

  it('the questions of stocks are answered from the statements and the registration form', async () => {
    await ratings.replaceRatingQuestions(householdId, userId, 'STOCK', [
      { text: 'Lucro em cada um dos últimos 5 anos?', rule: { indicator: 'PROFIT_YEARS_5Y', op: '>=', limit: 5 } },
      { text: 'Novo Mercado?', rule: { indicator: 'NOVO_MERCADO', op: '>=', limit: 1 } },
      { text: 'P/L com lucro abaixo de 15?', rule: { indicator: 'PE_12M_WITH_PROFIT', op: '<', limit: 15 } },
      { text: 'Dívida líquida menor que 2× o EBIT?', rule: { indicator: 'NET_DEBT_TO_EBIT_12M', op: '<', limit: 2 } },
    ]);
    const r = await ratings.getPositionRating(await service.loadPosition(stock), userId);
    expect(r.questions.map((q) => [q.yes, q.origin])).toEqual([
      [false, 'AUTO'],
      [true, 'AUTO'],
      [true, 'AUTO'],
      [null, null], // loans and cash not in the statements read: pending
    ]);
    expect(r.questions[0]!.auto).toMatchObject({ value: 4, ref: '2025' });
    expect(r.questions[2]!.auto).toMatchObject({ value: 12, ref: '2026-09-30' });
    expect(r).toMatchObject({ rating: 5, pending: 1 });
    const map = await ratings.ratingsOf(householdId, userId, [{ id: stock, assetClass: 'STOCK' }]);
    expect(map.get(stock)).toEqual({ rating: 5, pending: 1 });
  });
});
