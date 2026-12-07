import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Carteira L16b on a real PostgreSQL: the rating of an asset (typed, or from the user's own yes/no questions, recalculated
 * when the questions change) and "Registrar compras" (the purchases as BUY movements, what the capture of the broker
 * already brought is not created again, and the contribution kept in the history). Invented data only.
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

describe.skipIf(!adminUrl)('ratings and registered contributions (carteira L16b), on a real database', () => {
  const scratch = `recta_test_ratings_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let ratings: typeof import('./ratings.service.js');
  let service: typeof import('./investments.service.js');
  let householdId: string;
  let userId: string;
  let fundA: string;
  let fundB: string;
  let cdb: string;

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
    const fund = (ticker: string) =>
      prisma.investmentPosition.create({ data: { householdId, accountId: broker.id, kind: 'STOCK_EXCHANGE', assetClass: 'REAL_ESTATE_FUND', ticker, name: `Fundo ${ticker}` } });
    fundA = (await fund('TEST11')).id;
    fundB = (await fund('MOCK11')).id;
    cdb = (await prisma.investmentPosition.create({ data: { householdId, accountId: broker.id, kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', name: 'CDB Banco Azul' } })).id;
    for (const positionId of [fundA, fundB]) {
      await prisma.investmentMovement.create({ data: { householdId, positionId, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 10, unitPrice: 100, amount: 1000 } });
    }
    await prisma.investmentMovement.create({ data: { householdId, positionId: cdb, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', amount: 5000 } });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a typed rating is kept and read back; null clears it; out of 0..10 is refused', async () => {
    const position = await service.loadPosition(fundB);
    expect((await ratings.savePositionRating(position, userId, { rating: 4 })).rating).toBe(4);
    expect((await ratings.getPositionRating(position, userId)).typed).toBe(4);
    await expect(ratings.savePositionRating(position, userId, { rating: 11 })).rejects.toThrow(/0 to 10/);
    expect((await ratings.savePositionRating(position, userId, { rating: null })).rating).toBeNull();
  });

  it('the questions of a type rate an asset by its answers (5 of 6 "yes" = 8); changing the questions recalculates', async () => {
    const texts = ['Mais de 10 imóveis?', 'Vacância abaixo de 10%?', 'Gestora com mais de 5 anos?', 'Liquidez alta?', 'Inquilinos diversos?', 'Pagou todo mês?'];
    const saved = await ratings.replaceRatingQuestions(householdId, userId, 'REAL_ESTATE_FUND', texts.map((text) => ({ text })));
    expect(saved.questions.map((q) => q.text)).toEqual(texts);

    const position = await service.loadPosition(fundA);
    await ratings.savePositionRating(position, userId, { rating: 2 });
    const answered = await ratings.savePositionRating(position, userId, {
      answers: saved.questions.map((q, i) => ({ questionId: q.id, yes: i < 5 })),
    });
    expect(answered).toMatchObject({ typed: 2, rating: 8, yesCount: 5, questionsCount: 6, pending: 0 });
    // One answer removed: the rating counts it as "no" and says one answer is missing.
    const missing = await ratings.savePositionRating(position, userId, { answers: [{ questionId: saved.questions[0]!.id, yes: null }] });
    expect(missing).toMatchObject({ rating: 7, pending: 1 });
    await ratings.savePositionRating(position, userId, { answers: [{ questionId: saved.questions[0]!.id, yes: true }] });

    // Remove the last question (the "no"): 5 of 5 = 10. Its answer goes away with it.
    const kept = saved.questions.slice(0, 5).map((q) => ({ id: q.id, text: q.text }));
    await ratings.replaceRatingQuestions(householdId, userId, 'REAL_ESTATE_FUND', kept);
    expect((await ratings.getPositionRating(position, userId)).rating).toBe(10);
    expect(await prisma.ratingAnswer.count({ where: { positionId: fundA } })).toBe(5);

    // The ratings the contribution reads: the answers for TEST11, nothing for MOCK11.
    const map = await ratings.ratingsOf(householdId, userId, [
      { id: fundA, assetClass: 'REAL_ESTATE_FUND' },
      { id: fundB, assetClass: 'REAL_ESTATE_FUND' },
    ]);
    expect(map.get(fundA)).toEqual({ rating: 10, pending: 0 });
    // MOCK11 has no rating and answered nothing: every question of the type is still to answer.
    expect(map.get(fundB)).toEqual({ rating: null, pending: 5 });

    // No question left: the typed rating is back.
    await ratings.replaceRatingQuestions(householdId, userId, 'REAL_ESTATE_FUND', []);
    expect((await ratings.getPositionRating(position, userId)).rating).toBe(2);
  });

  it('an answer to a question of another type is refused', async () => {
    const { questions } = await ratings.replaceRatingQuestions(householdId, userId, 'STOCK', [{ text: 'Lucro crescente?' }]);
    const position = await service.loadPosition(fundA);
    await expect(ratings.savePositionRating(position, userId, { answers: [{ questionId: questions[0]!.id, yes: true }] })).rejects.toThrow(/question/i);
  });

  it('"Registrar compras" creates the purchases on the day, skips what the capture already brought, and keeps the contribution', async () => {
    // The capture of the broker already brought 2 quotas of TEST11 today.
    await prisma.investmentMovement.create({ data: { householdId, positionId: fundA, date: new Date('2026-12-07T00:00:00Z'), type: 'BUY', quantity: 2, unitPrice: 91, amount: 182 } });
    const r = await ratings.registerContribution(householdId, userId, {
      date: '2026-12-07',
      amountCents: 100_000,
      split: [
        { assetClass: 'FIXED_INCOME', amountCents: 72_000 },
        { assetClass: 'REAL_ESTATE_FUND', amountCents: 28_000 },
      ],
      purchases: [
        { positionId: fundA, quantity: 2, amountCents: 18_200 },
        { positionId: fundB, quantity: 1, amountCents: 9_800 },
        { positionId: cdb, quantity: null, amountCents: 72_000 },
      ],
    });
    expect(r.created).toBe(2);
    expect(r.skipped).toBe(1);

    const buys = await prisma.investmentMovement.findMany({ where: { householdId, type: 'BUY' }, orderBy: { createdAt: 'asc' } });
    expect(buys).toHaveLength(3);
    expect(buys.filter((b) => b.positionId === fundA)).toHaveLength(1);
    const mock = buys.find((b) => b.positionId === fundB)!;
    expect([Number(mock.quantity), Number(mock.amount), mock.date.toISOString().slice(0, 10)]).toEqual([1, 98, '2026-12-07']);
    expect(Number(buys.find((b) => b.positionId === cdb)!.amount)).toBe(720);

    const history = await ratings.listContributions(householdId, userId);
    expect(history).toEqual([
      { id: expect.any(String), date: '2026-12-07', amountCents: 100_000, split: [{ assetClass: 'FIXED_INCOME', amountCents: 72_000 }, { assetClass: 'REAL_ESTATE_FUND', amountCents: 28_000 }] },
    ]);
  });

  it('a purchase registered first and captured from the XP afterwards stays one purchase: the capture takes it over', async () => {
    // Registered today from "Quanto comprar": 1 quota of MOCK11 (the previous test). It carries the mark of the contribution.
    const registered = await prisma.investmentMovement.findMany({ where: { positionId: fundB, type: 'BUY' } });
    expect(registered).toHaveLength(1);
    expect(registered[0]!.sourceRef).toMatch(/^contribution:/);

    // Then the notification of the same purchase arrives and is confirmed, at the price the broker really executed.
    const { confirmInvestmentCapture } = await import('../captures/captures.xp.js');
    const capture = await prisma.capturedNotification.create({
      data: {
        householdId, userId, package: 'br.com.xp.carteira', title: 'XP', text: 'Reinvestimento MOCK11', postedAt: new Date('2026-12-07T15:00:00Z'), dedupKey: 'dedup-l16b-1',
        status: 'PENDING', parserVersion: 6,
        parsed: { kind: 'XP_REINVEST_DONE', type: null, amountCents: 9_750, amount: 97.5, description: 'Reinvestimento MOCK11', ticker: 'MOCK11' },
      },
    });
    const result = await confirmInvestmentCapture({ householdId, userId }, capture.id, { positionId: fundB, date: '2026-12-07', amount: 97.5, quantity: 1 });

    const buys = await prisma.investmentMovement.findMany({ where: { positionId: fundB, type: 'BUY' } });
    expect(buys).toHaveLength(1);
    expect(buys[0]!.id).toBe(registered[0]!.id);
    expect(buys[0]!.sourceRef).toBe('notif:dedup-l16b-1');
    expect(Number(buys[0]!.amount)).toBe(97.5);
    expect(result.capture).toMatchObject({ status: 'CONFIRMED', movementId: registered[0]!.id });
    expect((await prisma.capturedNotification.findUnique({ where: { id: capture.id } }))!.status).toBe('CONFIRMED');

    // A second notification of another purchase that day, with another quantity, is a purchase of its own.
    const other = await prisma.capturedNotification.create({
      data: {
        householdId, userId, package: 'br.com.xp.carteira', title: 'XP', text: 'Reinvestimento MOCK11', postedAt: new Date('2026-12-07T16:00:00Z'), dedupKey: 'dedup-l16b-2',
        status: 'PENDING', parserVersion: 6,
        parsed: { kind: 'XP_REINVEST_DONE', type: null, amountCents: 19_500, amount: 195, description: 'Reinvestimento MOCK11', ticker: 'MOCK11' },
      },
    });
    await confirmInvestmentCapture({ householdId, userId }, other.id, { positionId: fundB, date: '2026-12-07', amount: 195, quantity: 2 });
    expect(await prisma.investmentMovement.count({ where: { positionId: fundB, type: 'BUY' } })).toBe(2);
  });

  it('a purchase of an asset of another household is refused and nothing is written', async () => {
    const other = (await prisma.household.create({ data: { name: 'Outra Casa' } })).id;
    const before = await prisma.investmentMovement.count();
    await expect(
      ratings.registerContribution(other, userId, { date: '2026-12-07', amountCents: 1_000, split: [], purchases: [{ positionId: fundB, quantity: 1, amountCents: 1_000 }] }),
    ).rejects.toThrow();
    expect(await prisma.investmentMovement.count()).toBe(before);
    expect(await prisma.investmentContribution.count({ where: { householdId: other } })).toBe(0);
  });
});
