import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Carteira L19 on a real PostgreSQL: a question linked to a rule is answered from fii_funds/fii_monthly, the rating
 * follows, the user may change an automatic answer until the next informe, and a question without data stays pending
 * with the user's answer kept. Invented funds only.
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

describe.skipIf(!adminUrl)('automatic answers of the rating (carteira L19), on a real database', () => {
  const scratch = `recta_test_fii_data_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let ratings: typeof import('./ratings.service.js');
  let service: typeof import('./investments.service.js');
  let householdId: string;
  let userId: string;
  let fund: string;
  let other: string;

  const months = (ticker: string, last: string, o: { netWorth?: number } = {}) =>
    Array.from({ length: 12 }, (_, i) => {
      const end = new Date(`${last}-01T00:00:00Z`);
      const month = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11 + i, 1)).toISOString().slice(0, 7);
      return { ticker, month, netWorth: o.netWorth ?? 1_300_000_000, holders: 12000, navPerShare: 100, dividendYield: 0.008, equityReturn: 0.01 };
    });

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
    const create = (ticker: string) =>
      prisma.investmentPosition.create({ data: { householdId, accountId: broker.id, kind: 'STOCK_EXCHANGE', assetClass: 'REAL_ESTATE_FUND', ticker, name: `Fundo ${ticker}` } });
    fund = (await create('TEST11')).id;
    other = (await create('NONE11')).id; // no public data
    for (const positionId of [fund, other]) {
      await prisma.investmentMovement.create({ data: { householdId, positionId, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 10, unitPrice: 100, amount: 1000 } });
    }
    await prisma.fiiFund.create({ data: { ticker: 'TEST11', cnpj: '11.111.111/0001-11', isin: 'BRTESTCTF000', startDate: new Date('2015-01-01T00:00:00Z') } });
    await prisma.fiiMonthly.createMany({ data: months('TEST11', '2026-10') });
    await prisma.assetQuote.create({ data: { ticker: 'TEST11', date: new Date('2026-12-04T00:00:00Z'), close: 95 } });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a rule is saved with its question and read back; a rule of FIIs on stocks is refused', async () => {
    const saved = await ratings.replaceRatingQuestions(householdId, userId, 'REAL_ESTATE_FUND', [
      { text: 'Patrimônio acima de R$ 1 bilhão?', rule: { indicator: 'NET_WORTH', op: '>', limit: 1_000_000_000 } },
      { text: 'P/VP até 1,05?', rule: { indicator: 'PRICE_TO_BOOK', op: '<=', limit: 1.05 } },
      { text: 'Taxa até 1% ao ano?' },
      { text: 'Mais de 20 mil cotistas?', rule: { indicator: 'HOLDERS', op: '>', limit: 20000 } },
    ]);
    expect(saved.questions.map((q) => q.rule)).toEqual([
      { indicator: 'NET_WORTH', op: '>', limit: 1_000_000_000 },
      { indicator: 'PRICE_TO_BOOK', op: '<=', limit: 1.05 },
      null,
      { indicator: 'HOLDERS', op: '>', limit: 20000 },
    ]);
    expect((await ratings.getRatingQuestions(householdId, userId)).classes[0]!.questions[0]!.rule).toEqual({ indicator: 'NET_WORTH', op: '>', limit: 1_000_000_000 });
    await expect(ratings.replaceRatingQuestions(householdId, userId, 'STOCK', [{ text: 'Lucro?', rule: { indicator: 'NET_WORTH', op: '>', limit: 1 } }])).rejects.toThrow(/indicator for this type/); // L21: stocks take only their own indicators
  });

  it('the rating comes from the data without the user answering; the manual question is still pending', async () => {
    const position = await service.loadPosition(fund);
    const r = await ratings.getPositionRating(position, userId);
    expect(r.questions.map((q) => [q.yes, q.origin])).toEqual([
      [true, 'AUTO'],
      [true, 'AUTO'],
      [null, null],
      [false, 'AUTO'],
    ]);
    expect(r.questions[0]!.auto).toEqual({ yes: true, value: 1_300_000_000, ref: '2026-10', missing: null });
    expect(r).toMatchObject({ rating: 5, yesCount: 2, pending: 1 });
    // Nothing was written: the answers are read from the data.
    expect(await prisma.ratingAnswer.count({ where: { positionId: fund } })).toBe(0);
  });

  it('a change by the user wins until the next informe, then the data answers again', async () => {
    const position = await service.loadPosition(fund);
    const before = await ratings.getPositionRating(position, userId);
    const holders = before.questions[3]!;
    const changed = await ratings.savePositionRating(position, userId, { answers: [{ questionId: holders.id, yes: true }] });
    expect(changed.questions[3]).toMatchObject({ yes: true, origin: 'MANUAL' });
    expect((await prisma.ratingAnswer.findFirst({ where: { positionId: fund, questionId: holders.id } }))!.autoRef).toBe('2026-10');

    // The informe of November arrives.
    await prisma.fiiMonthly.create({ data: { ticker: 'TEST11', month: '2026-11', netWorth: 1_400_000_000, holders: 12500, navPerShare: 100, dividendYield: 0.008, equityReturn: 0.01 } });
    const after = await ratings.getPositionRating(position, userId);
    expect(after.questions[3]).toMatchObject({ yes: false, origin: 'AUTO' });
    expect(after.questions[0]!.auto).toMatchObject({ value: 1_400_000_000, ref: '2026-11' });
  });

  it('an asset without public data keeps the user answers and shows the rules as pending', async () => {
    const position = await service.loadPosition(other);
    const qs = (await ratings.getPositionRating(position, userId)).questions;
    const r = await ratings.savePositionRating(position, userId, { answers: [{ questionId: qs[0]!.id, yes: true }] });
    expect(r.questions[0]).toMatchObject({ yes: true, origin: 'MANUAL', auto: { yes: null, missing: 'no_data' } });
    expect(r.questions[1]).toMatchObject({ yes: null, origin: null, auto: { missing: 'no_data' } });
    expect(r).toMatchObject({ yesCount: 1, pending: 3 });
  });

  it('the ratings the contribution reads use the automatic answers too', async () => {
    const map = await ratings.ratingsOf(householdId, userId, [
      { id: fund, assetClass: 'REAL_ESTATE_FUND' },
      { id: other, assetClass: 'REAL_ESTATE_FUND' },
    ]);
    expect(map.get(fund)).toEqual({ rating: 5, pending: 1 });
    expect(map.get(other)).toEqual({ rating: 3, pending: 3 });
  });
});
