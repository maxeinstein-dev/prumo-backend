import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Carteira L20 on a real PostgreSQL (specs/investimentos-carteira-fase2.md section 8e): the study list. An asset the user
 * is studying is a position with no movements marked `study`: it counts in nothing of the portfolio, takes ratings and
 * answers like any position, enters "Quanto comprar" only with a rating, and the first purchase turns it into a held
 * position keeping its answers. Invented data only.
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

describe.skipIf(!adminUrl)('study list (carteira L20), on a real database', () => {
  const scratch = `prumo_test_study_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let study: typeof import('./study.service.js');
  let ratings: typeof import('./ratings.service.js');
  let service: typeof import('./investments.service.js');
  let portfolio: typeof import('./portfolio.loader.js');
  let contribution: typeof import('./contribution.loader.js');
  let householdId: string;
  let userId: string;
  let brokerId: string;
  let held: string;

  const tickersOf = (p: Awaited<ReturnType<typeof portfolio.loadPortfolio>>) => p.groups.flatMap((g) => g.classes.flatMap((c) => c.positions.map((x) => x.ticker)));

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
    study = await import('./study.service.js');
    ratings = await import('./ratings.service.js');
    service = await import('./investments.service.js');
    portfolio = await import('./portfolio.loader.js');
    contribution = await import('./contribution.loader.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.estudo@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    brokerId = (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0, investmentOwnerUserId: userId } })).id;
    held = (await prisma.investmentPosition.create({ data: { householdId, accountId: brokerId, kind: 'STOCK_EXCHANGE', assetClass: 'REAL_ESTATE_FUND', ticker: 'TEST11', name: 'Fundo Teste' } })).id;
    await prisma.investmentMovement.create({ data: { householdId, positionId: held, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 10, unitPrice: 100, amount: 1000 } });
    const cdb = (await prisma.investmentPosition.create({ data: { householdId, accountId: brokerId, kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', name: 'CDB Banco Azul', indexer: 'CDI', rate: 100 } })).id;
    await prisma.investmentMovement.create({ data: { householdId, positionId: cdb, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', amount: 9000 } });
    for (const [assetClass, percent] of [['FIXED_INCOME', 50], ['REAL_ESTATE_FUND', 50]] as const) {
      await prisma.allocationTarget.create({ data: { householdId, ownerUserId: userId, assetClass, percent } });
    }
    await prisma.assetQuote.create({ data: { ticker: 'ESTU11', date: new Date('2026-12-01T00:00:00Z'), close: 10, source: 'brapi' } });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }, 60_000); // dropping the scratch database waits for the other suites under a full parallel run

  it('adds a ticker the user typed to their list, with its last quote, and it counts in nothing of the portfolio', async () => {
    const created = await study.createStudyAsset(householdId, userId, { ticker: 'estu11', assetClass: 'REAL_ESTATE_FUND' });
    expect(created).toMatchObject({ ticker: 'ESTU11', name: 'ESTU11', assetClass: 'REAL_ESTATE_FUND', accountId: brokerId });
    const list = await study.listStudyAssets(householdId, userId);
    expect(list.assets.map((a) => [a.ticker, a.priceCents, a.rating, a.pending])).toEqual([['ESTU11', 1_000, null, 0]]);
    expect(list.accounts).toEqual([{ id: brokerId, name: 'Corretora Teste' }]);

    expect(tickersOf(await portfolio.loadPortfolio({ householdId, ownerUserId: userId }))).not.toContain('ESTU11');
    const account = await prisma.account.findUniqueOrThrow({ where: { id: brokerId } });
    expect(JSON.stringify(await service.listPositions(account as never, {}))).not.toContain('ESTU11');
  });

  it('shows the DY of 12 months on the quote of each asset, from the informes it has (carteira L20)', async () => {
    for (let i = 0; i < 12; i += 1) {
      const d = new Date(Date.UTC(2025, 10 + i, 1));
      const month = d.toISOString().slice(0, 7);
      await prisma.fiiMonthly.create({ data: { ticker: 'ESTU11', month, dividendYield: 0.008, navPerShare: 12.5 } });
    }
    // 12 x 0,8% x R$ 12,50 = R$ 1,20 a quota, at R$ 10,00: 12%.
    const [a] = (await study.listStudyAssets(householdId, userId)).assets;
    expect(a!.dy12mOnPricePct).toBeCloseTo(12, 6);
  });

  it('refuses a ticker already held or already in the list', async () => {
    await expect(study.createStudyAsset(householdId, userId, { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' })).rejects.toThrow(/already/i);
    await expect(study.createStudyAsset(householdId, userId, { ticker: 'ESTU11', assetClass: 'REAL_ESTATE_FUND' })).rejects.toThrow(/already/i);
  });

  it('enters "Quanto comprar" only with a rating, marked as studied', async () => {
    const id = (await study.listStudyAssets(householdId, userId)).assets[0]!.positionId;
    let plan = await contribution.loadContribution({ householdId, ownerUserId: userId, amountCents: 100_000, today: '2026-12-08' });
    const fii = () => plan.classes.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!;
    expect(fii().assets.map((a) => a.positionId)).not.toContain(id);
    await ratings.savePositionRating(await service.loadPosition(id), userId, { rating: 6 });
    await ratings.savePositionRating(await service.loadPosition(held), userId, { rating: 6 });
    plan = await contribution.loadContribution({ householdId, ownerUserId: userId, amountCents: 100_000, today: '2026-12-08' });
    expect(fii().assets.find((a) => a.positionId === id)).toMatchObject({ study: true, rating: 6, priceCents: 1_000 });
    expect(fii().assets.find((a) => a.positionId === held)).toMatchObject({ study: false });
  });

  it('the first purchase by "Registrar compras" turns it into a held position and keeps the answers', async () => {
    const [q] = (await ratings.replaceRatingQuestions(householdId, userId, 'REAL_ESTATE_FUND', [{ text: 'Mais de 10 imóveis?' }])).questions;
    const id = (await study.listStudyAssets(householdId, userId)).assets[0]!.positionId;
    await ratings.savePositionRating(await service.loadPosition(id), userId, { answers: [{ questionId: q!.id, yes: true }] });
    await ratings.registerContribution(householdId, userId, {
      date: '2026-12-08',
      amountCents: 2_000,
      split: [{ assetClass: 'REAL_ESTATE_FUND', amountCents: 2_000 }],
      purchases: [{ positionId: id, quantity: 2, amountCents: 2_000 }],
    });
    expect((await prisma.investmentPosition.findUniqueOrThrow({ where: { id } })).study).toBe(false);
    expect((await study.listStudyAssets(householdId, userId)).assets).toHaveLength(0);
    expect((await ratings.getPositionRating(await service.loadPosition(id), userId)).questions[0]!.yes).toBe(true);
    expect(tickersOf(await portfolio.loadPortfolio({ householdId, ownerUserId: userId }))).toContain('ESTU11');
  });

  it('a movement typed by hand also takes it off the list', async () => {
    const created = await study.createStudyAsset(householdId, userId, { ticker: 'AVAL11', assetClass: 'REAL_ESTATE_FUND' });
    await service.createMovement(await service.loadPosition(created.positionId), { type: 'BUY', date: '2026-12-08', quantity: 1, amount: 9 });
    expect((await prisma.investmentPosition.findUniqueOrThrow({ where: { id: created.positionId } })).study).toBe(false);
  });

  it('creating a position with a studied ticker takes the studied one over (same id, rating kept)', async () => {
    const created = await study.createStudyAsset(householdId, userId, { ticker: 'TEST4', assetClass: 'STOCK' });
    await ratings.savePositionRating(await service.loadPosition(created.positionId), userId, { rating: 3 });
    const account = await prisma.account.findUniqueOrThrow({ where: { id: brokerId } });
    const made = await service.createPosition(account as never, {
      kind: 'STOCK_EXCHANGE',
      assetClass: 'STOCK',
      ticker: 'TEST4',
      name: 'Empresa Teste',
      opening: { date: '2026-12-08', quantity: 5, amount: 100 },
    } as never);
    expect((made as { id: string }).id).toBe(created.positionId);
    const row = await prisma.investmentPosition.findUniqueOrThrow({ where: { id: created.positionId } });
    expect(row).toMatchObject({ study: false, rating: 3, name: 'Empresa Teste' });
  });

  it('"Tirar da lista" deletes a studied asset; a held one is refused', async () => {
    const created = await study.createStudyAsset(householdId, userId, { ticker: 'NOVO11', assetClass: 'REAL_ESTATE_FUND' });
    await study.removeStudyAsset(householdId, created.positionId);
    expect(await prisma.investmentPosition.findUnique({ where: { id: created.positionId } })).toBeNull();
    await expect(study.removeStudyAsset(householdId, held)).rejects.toThrow(/study/i);
  });

  it('at most 20 per person', async () => {
    const before = (await study.listStudyAssets(householdId, userId)).assets.length;
    for (let i = before; i < 20; i += 1) await study.createStudyAsset(householdId, userId, { ticker: `LIMA${10 + i}`, assetClass: 'REAL_ESTATE_FUND' });
    await expect(study.createStudyAsset(householdId, userId, { ticker: 'LIMB11', assetClass: 'REAL_ESTATE_FUND' })).rejects.toThrow(/20/);
  });
});
