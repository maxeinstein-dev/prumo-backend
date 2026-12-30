import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Graham e Gordon, tickets 01 and 02, on a real PostgreSQL: the industry beside the ticker in the portfolio, the study
 * list and "Quanto comprar", how many of the same industry the person has, and the analysis type in the rating.
 * Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server. The test creates its own scratch database and drops it.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('error', () => undefined); // dropping the scratch database ends its connections
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('industry and analysis type, on a real database', () => {
  const scratch = `prumo_test_analysis_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let analysis: typeof import('./analysis.loader.js');
  let ratings: typeof import('./ratings.service.js');
  let service: typeof import('./investments.service.js');
  let study: typeof import('./study.service.js');
  let portfolio: typeof import('./portfolio.loader.js');
  let contribution: typeof import('./contribution.loader.js');
  let householdId: string;
  let me: string;
  let other: string;
  let bank: string;
  let warehouse: string;
  let studied: string;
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
    analysis = await import('./analysis.loader.js');
    ratings = await import('./ratings.service.js');
    service = await import('./investments.service.js');
    study = await import('./study.service.js');
    portfolio = await import('./portfolio.loader.js');
    contribution = await import('./contribution.loader.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    me = (await prisma.user.create({ data: { email: 'pessoa.um@example.test' } })).id;
    other = (await prisma.user.create({ data: { email: 'pessoa.dois@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId: me, role: 'OWNER' } });
    await prisma.householdMember.create({ data: { householdId, userId: other, role: 'EDITOR' } });
    const account = async (owner: string) =>
      (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0, investmentOwnerUserId: owner } })).id;
    const [mine, theirs] = [await account(me), await account(other)];
    const asset = async (accountId: string, assetClass: 'STOCK' | 'REAL_ESTATE_FUND', ticker: string, extra: object = {}) => {
      const id = (await prisma.investmentPosition.create({ data: { householdId, accountId, kind: 'STOCK_EXCHANGE', assetClass, ticker, name: ticker, ...extra } })).id;
      if (!('study' in extra)) await prisma.investmentMovement.create({ data: { householdId, positionId: id, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 10, unitPrice: 100, amount: 1000 } });
      return id;
    };
    bank = await asset(mine, 'STOCK', 'BAZU4');
    warehouse = await asset(mine, 'REAL_ESTATE_FUND', 'GALP11');
    studied = await asset(mine, 'REAL_ESTATE_FUND', 'GALB11', { study: true, rating: 5 });
    await asset(theirs, 'REAL_ESTATE_FUND', 'GALC11');
    cdb = (await prisma.investmentPosition.create({ data: { householdId, accountId: mine, kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', name: 'CDB Banco Azul', indexer: 'CDI', rate: 100 } })).id;
    await prisma.investmentMovement.create({ data: { householdId, positionId: cdb, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', amount: 5000 } });
    for (const assetClass of ['STOCK', 'REAL_ESTATE_FUND'] as const) await prisma.allocationTarget.create({ data: { householdId, ownerUserId: me, assetClass, percent: 50 } });
    await prisma.sectorSuggestion.createMany({
      data: [
        { kind: 'STOCK', code: 'BAZU', sector: 'Financeiro', industry: 'Bancos' },
        ...['GALP11', 'GALB11', 'GALC11'].map((code) => ({ kind: 'FII', code, sector: 'Logística' })),
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }, 60_000);

  it('the portfolio, the study list and "Quanto comprar" carry the industry of each asset', async () => {
    const p = await portfolio.loadPortfolio({ householdId, ownerUserId: me });
    const byTicker = Object.fromEntries(p.groups.flatMap((g) => g.classes.flatMap((c) => c.positions.map((x) => [x.ticker ?? x.name, x.industry]))));
    expect(byTicker).toEqual({ BAZU4: { name: 'Bancos', source: 'B3' }, GALP11: { name: 'Logística', source: 'CVM' }, 'CDB Banco Azul': null });
    expect((await study.listStudyAssets(householdId, me)).assets.map((a) => [a.ticker, a.industry])).toEqual([['GALB11', { name: 'Logística', source: 'CVM' }]]);
    const plan = await contribution.loadContribution({ householdId, ownerUserId: me, amountCents: 100_000, today: '2026-12-08' });
    expect(plan.classes.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!.assets.map((a) => [a.ticker, a.industry?.name])).toEqual([['GALB11', 'Logística'], ['GALP11', 'Logística']]);
  });

  it('counts the others of the same industry of that person only', async () => {
    expect((await analysis.positionAnalysis(await service.loadPosition(warehouse))).sameIndustry).toEqual({ held: 0, studied: 1 });
    expect((await analysis.positionAnalysis(await service.loadPosition(studied))).sameIndustry).toEqual({ held: 1, studied: 0 });
  });

  it('fixed income has no industry, no type and nothing to look at', async () => {
    expect(await analysis.positionAnalysis(await service.loadPosition(cdb))).toEqual({
      positionId: cdb, assetClass: 'FIXED_INCOME', industry: null, sameIndustry: { held: 0, studied: 0 }, type: null, types: [], focus: [], profitFalling: null,
    });
  });

  it('the type is suggested, the user changes it, and null goes back to the suggestion', async () => {
    const of = async () => (await analysis.positionAnalysis(await service.loadPosition(bank))).type;
    expect(await of()).toEqual({ type: 'BANK', source: 'SUGGESTED' });
    await service.updatePosition(await service.loadPosition(bank), { analysisType: 'HOLDING' });
    expect(await of()).toEqual({ type: 'HOLDING', source: 'USER' });
    await expect(service.updatePosition(await service.loadPosition(bank), { analysisType: 'FII_CREDIT' })).rejects.toThrow(/type/i);
    await service.updatePosition(await service.loadPosition(bank), { analysisType: null });
    expect(await of()).toEqual({ type: 'BANK', source: 'SUGGESTED' });
  });

  it('what to look at first comes with its number, or why there is none', async () => {
    await prisma.stockCompany.create({ data: { ticker: 'BAZU4', cnpj: '11.111.111/0001-01', shareClass: 'PN', fcaRef: new Date('2026-01-01') } });
    await prisma.stockYear.create({ data: { cnpj: '11.111.111/0001-01', year: 2025, netIncome: 1000, equity: 8000 } });
    await prisma.stockTtm.create({ data: { cnpj: '11.111.111/0001-01', periodEnd: new Date('2026-09-30'), netIncome: 800, equity: 8000 } });
    const a = await analysis.positionAnalysis(await service.loadPosition(bank));
    expect(a.focus).toEqual([
      { indicator: 'ROE_12M', value: 10, ref: '2026-09-30', missing: null },
      { indicator: 'STOCK_PRICE_TO_BOOK', value: null, ref: null, missing: 'no_source' },
    ]);
    expect(a.profitFalling).toEqual({ year: 2025, periodEnd: '2026-09-30', changePct: -20 });
  });

  it('a question that does not serve the type leaves the rating: 1 yes of 1, not of 2', async () => {
    const { questions } = await ratings.replaceRatingQuestions(householdId, me, 'STOCK', [
      { text: 'Gosto da gestão?' },
      { text: 'Dívida baixa?', rule: { indicator: 'NET_DEBT_TO_EBIT_12M', op: '<=', limit: 3 } },
    ]);
    const position = await service.loadPosition(bank);
    const rated = await ratings.savePositionRating(position, me, { answers: [{ questionId: questions[0]!.id, yes: true }] });
    expect(rated).toMatchObject({ rating: 10, yesCount: 1, questionsCount: 1, pending: 0 });
    expect(rated.questions[1]!.auto).toMatchObject({ yes: null, missing: 'not_for_type' });
    expect((await ratings.ratingsOf(householdId, me, [{ id: bank, assetClass: 'STOCK' }])).get(bank)).toEqual({ rating: 10, pending: 0 });

    // As a holding, the question counts again and waits for its answer.
    await service.updatePosition(position, { analysisType: 'HOLDING' });
    expect(await ratings.getPositionRating(position, me)).toMatchObject({ rating: 5, questionsCount: 2, pending: 1 });
  });
});
