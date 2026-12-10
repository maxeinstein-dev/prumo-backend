import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P43 L2 on a real PostgreSQL: a crypto position keeps 8 decimals of quantity, is valued by the quote in reais, keeps the
 * last quote (the "Cotação antiga" mark) when the fetch fails, and takes a quote typed by hand. Invented data only.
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

describe.skipIf(!adminUrl)('crypto positions (P43 L2), on a real database', () => {
  const scratch = `prumo_test_crypto_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./investments.service.js');
  let manual: typeof import('./manual-quote.js');
  let refresh: typeof import('./investments.refresh.js');
  let loader: typeof import('./portfolio.loader.js');
  let householdId: string;
  let userId: string;
  let accountId: string;
  let btcId: string;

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
    manual = await import('./manual-quote.js');
    refresh = await import('./investments.refresh.js');
    loader = await import('./portfolio.loader.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.cripto@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    accountId = (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 1000, totalBalance: 1000, availableBalance: 1000 } })).id;
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const quote = (coin: string, date: string, close: number, source = 'brapi') =>
    prisma.assetQuote.create({ data: { ticker: `CRYPTO:${coin}`, date: new Date(`${date}T00:00:00Z`), close, source } });
  const btc = async (asOf = '2026-12-10') => {
    const { positions } = (await service.listPositions(await service.loadAccount(accountId), { asOf })) as { positions: Array<Record<string, any>> };
    return positions.find((p) => p.id === btcId)!;
  };

  it('the quantity column keeps 8 decimals (numeric 20,8) and the old values stay', async () => {
    const col = await pool.query(`SELECT numeric_precision p, numeric_scale s FROM information_schema.columns WHERE table_name = 'investment_movements' AND column_name = 'quantity'`);
    expect(col.rows[0]).toEqual({ p: 20, s: 8 });
  });

  it('a crypto position needs a plain coin code, and the class of the exchange does not fit it', async () => {
    const account = await service.loadAccount(accountId);
    await expect(service.createPosition(account, { kind: 'CRYPTO', ticker: 'B.TC', name: 'Moeda' })).rejects.toThrow(/code of the coin/);
    await expect(service.createPosition(account, { kind: 'CRYPTO', assetClass: 'STOCK', ticker: 'ETH', name: 'Ether' })).rejects.toThrow(/asset class/i);
  });

  it('a coin pays no income: an INCOME movement on a crypto position is refused', async () => {
    const created = (await service.createPosition(await service.loadAccount(accountId), { kind: 'CRYPTO', ticker: 'SOL', name: 'Solana' })) as { id: string };
    await expect(service.createMovement(await service.loadPosition(created.id), { type: 'INCOME', date: '2026-12-01', amount: 10 })).rejects.toThrow(/no income/i);
    await prisma.investmentPosition.delete({ where: { id: created.id } });
  });

  it('registers 0.00012345 BTC, stores it whole, and values it at R$ 61,73 with a quote of R$ 500.000', async () => {
    const created = (await service.createPosition(await service.loadAccount(accountId), {
      kind: 'CRYPTO', assetClass: 'CRYPTO', ticker: 'BTC', name: 'Bitcoin', opening: { date: '2026-12-01', quantity: 0.00012345, amount: 60 },
    })) as { id: string };
    btcId = created.id;
    const stored = await pool.query(`SELECT quantity::text q FROM investment_movements WHERE position_id = $1`, [btcId]);
    expect(stored.rows[0].q).toBe('0.00012345');
    await quote('BTC', '2026-12-09', 500000);
    const p = await btc();
    expect(p).toMatchObject({ kind: 'CRYPTO', ticker: 'BTC', quantity: 0.00012345, currentValue: 61.73, noQuote: false });
    expect(p.lastQuote).toEqual({ price: 500000, date: '2026-12-09' });
  });

  it('a fractional buy and sale keep the exact quantity', async () => {
    const position = await service.loadPosition(btcId);
    await service.createMovement(position, { type: 'BUY', date: '2026-12-02', quantity: 0.00000001, amount: 0.01 });
    await service.createMovement(await service.loadPosition(btcId), { type: 'SELL', date: '2026-12-03', quantity: 0.00012346, amount: 61 });
    expect((await btc()).quantity).toBe(0);
    await expect(service.createMovement(await service.loadPosition(btcId), { type: 'SELL', date: '2026-12-04', quantity: 0.00000001, amount: 0.01 })).rejects.toThrow(/Cannot sell more/);
    await prisma.investmentMovement.deleteMany({ where: { positionId: btcId, type: { in: ['SELL'] } } });
    await prisma.investmentMovement.deleteMany({ where: { positionId: btcId, type: 'BUY' } });
    expect((await btc()).quantity).toBe(0.00012345);
  });

  it('shows up in the portfolio as the class Crypto, with its value', async () => {
    const classes = (await loader.loadPortfolio({ householdId, ownerUserId: userId, asOf: '2026-12-10' })).groups.flatMap((g) => g.classes);
    const crypto = classes.find((c) => c.assetClass === 'CRYPTO')!;
    expect(crypto.positionsCount).toBe(1);
    expect(crypto.valueCents).toBe(6173);
  });

  it('a quote that failed keeps the last one, with its old date, so the screen shows "Cotação antiga"', async () => {
    const failing = {
      fetchQuotes: async () => ({ quotes: [], warnings: [] }),
      fetchCryptoQuotes: async () => ({ quotes: [], warnings: ['brapi answered HTTP 403 for BTC: quote not updated'] }),
      fetchIndexHistory: async () => ({ closes: [], warnings: [] }),
    };
    const bcb = { fetchSeries: async () => ({ rates: [], warnings: [] }) };
    const r = await refresh.runInvestmentRefresh({ brapi: failing as never, bcb: bcb as never, today: '2026-12-16' });
    expect(r.warnings).toContain('brapi answered HTTP 403 for BTC: quote not updated');
    const p = await btc('2026-12-16');
    expect(p.currentValue).toBe(61.73);
    expect(p.lastQuote).toEqual({ price: 500000, date: '2026-12-09' });
  });

  it('the daily routine saves the quote of the coin and a quote typed by hand takes the day', async () => {
    const ok = {
      fetchQuotes: async () => ({ quotes: [], warnings: [] }),
      fetchCryptoQuotes: async () => ({ quotes: [{ ticker: 'BTC', date: '2026-12-16', close: 600000 }], warnings: [] }),
      fetchIndexHistory: async () => ({ closes: [], warnings: [] }),
    };
    const bcb = { fetchSeries: async () => ({ rates: [], warnings: [] }) };
    await refresh.runInvestmentRefresh({ brapi: ok as never, bcb: bcb as never, today: '2026-12-16' });
    expect((await btc('2026-12-16')).lastQuote).toEqual({ price: 600000, date: '2026-12-16' });
    await manual.saveManualQuote(await service.loadPosition(btcId), { date: '2026-12-16', close: 650000.5 });
    const p = await btc('2026-12-16');
    expect(p.lastQuote).toEqual({ price: 650000.5, date: '2026-12-16' });
    expect(p.currentValue).toBe(80.24); // 0.00012345 x 650000.5 = 80.24256...
  });
});
