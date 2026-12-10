import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P43 L4 on a real PostgreSQL: the estimated DARF of a sale of an ETF, a BDR or a coin, read through the portfolio loader
 * from the dated tax table the migration seeds. Invented data only. Estimates, never a payment slip.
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

describe.skipIf(!adminUrl)('estimated tax of ETF, BDR and crypto sales (P43 L4), on a real database', () => {
  const scratch = `prumo_test_taxl4_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./investments.service.js');
  let loader: typeof import('./portfolio.loader.js');
  let householdId: string;
  let userId: string;
  let accountId: string;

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
    loader = await import('./portfolio.loader.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.imposto@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    accountId = (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 1000, totalBalance: 1000, availableBalance: 1000 } })).id;
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** Opens a position with `quantity` units at `costReais`, sells them all on 2026-12-02 for `saleReais`, and returns the DARFs of the portfolio. */
  async function darfOfSale(input: { kind: 'STOCK_EXCHANGE' | 'CRYPTO'; assetClass: string; ticker: string; quantity: number; costReais: number; saleReais: number }) {
    const created = (await service.createPosition(await service.loadAccount(accountId), {
      kind: input.kind, assetClass: input.assetClass, ticker: input.ticker, name: `Teste ${input.ticker}`,
      opening: { date: '2026-01-10', quantity: input.quantity, amount: input.costReais },
    } as never)) as { id: string };
    await service.createMovement(await service.loadPosition(created.id), { type: 'SELL', date: '2026-12-02', quantity: input.quantity, amount: input.saleReais });
    const portfolio = await loader.loadPortfolio({ householdId, ownerUserId: userId, asOf: '2026-12-10' });
    await prisma.investmentPosition.delete({ where: { id: created.id } });
    return portfolio.darf;
  }

  it('the table seeds one row for each of the three new rules, in force and with the monthly exemption of the coin only', async () => {
    const rows = await loader.readTaxRates();
    const of = (rule: string) => rows.filter((r) => r.rule === (rule as never));
    expect(of('ETF_SALE')).toMatchObject([{ ratePct: 15, monthlyExemptionCents: null, validTo: null }]);
    expect(of('BDR_SALE')).toMatchObject([{ ratePct: 15, monthlyExemptionCents: null, validTo: null }]);
    expect(of('CRYPTO_SALE')).toMatchObject([{ ratePct: 15, monthlyExemptionCents: 3_500_000, validTo: null }]);
  });

  it('a R$ 15 mil sale of an ETF with gain is taxed at 15% (the same sale of a stock would be exempt)', async () => {
    const etf = await darfOfSale({ kind: 'STOCK_EXCHANGE', assetClass: 'ETF', ticker: 'ETFT11', quantity: 100, costReais: 12_000, saleReais: 15_000 });
    expect(etf).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 45_000, gainCents: 300_000, tickers: ['ETFT11'] }]);
    const stock = await darfOfSale({ kind: 'STOCK_EXCHANGE', assetClass: 'STOCK', ticker: 'ACAO3', quantity: 100, costReais: 12_000, saleReais: 15_000 });
    expect(stock).toEqual([]);
  });

  it('a R$ 15 mil sale of a BDR with gain is taxed at 15%, without the exemption of the stocks', async () => {
    const bdr = await darfOfSale({ kind: 'STOCK_EXCHANGE', assetClass: 'BDR', ticker: 'BDRT34', quantity: 100, costReais: 12_000, saleReais: 15_000 });
    expect(bdr).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 45_000, gainCents: 300_000, tickers: ['BDRT34'] }]);
  });

  it('a coin with R$ 30 mil sold in the month is exempt', async () => {
    const darf = await darfOfSale({ kind: 'CRYPTO', assetClass: 'CRYPTO', ticker: 'BTC', quantity: 1, costReais: 25_000, saleReais: 30_000 });
    expect(darf).toEqual([]);
  });

  it('a coin with R$ 40 mil sold and R$ 4 mil of gain owes R$ 600', async () => {
    const darf = await darfOfSale({ kind: 'CRYPTO', assetClass: 'CRYPTO', ticker: 'BTC', quantity: 1, costReais: 36_000, saleReais: 40_000 });
    expect(darf).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 60_000, gainCents: 400_000, tickers: ['BTC'] }]);
  });
});
