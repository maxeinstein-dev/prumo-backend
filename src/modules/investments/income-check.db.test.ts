import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

import type { PluggyTransaction } from '../open-finance/pluggy.client.js';

/**
 * Carteira L11, acceptance of the spec on a real PostgreSQL: an income at the bank without an INCOME is listed, "Lançar"
 * creates exactly one movement (reference pluggy:<id>), and launching again (one by one or with "Lançar todos") never
 * duplicates it: the unique (household, sourceRef) of the database is what holds it. Pluggy is a fake; invented data.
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

describe.skipIf(!adminUrl)('income check launches once (carteira L11), on a real database', () => {
  const scratch = `recta_test_income_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  const TODAY = '2026-12-07';
  const bank: PluggyTransaction[] = [
    { id: 'tx-a', accountId: 'pa-x', date: '2026-11-13', description: 'RENDIMENTOS DE CLIENTES QZXW11 S/ 36', amount: 3.68, type: 'CREDIT', status: 'POSTED' },
  ];
  const client = {
    getItem: async (id: string) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
    listTransactions: async () => bank,
  };

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let check: typeof import('./income-check.js');
  let householdId: string;
  let positionId: string;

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
    check = await import('./income-check.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    const broker = await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0 } });
    await prisma.openFinanceLink.create({ data: { householdId, pluggyItemId: 'item-x', pluggyAccountId: 'pa-x', accountId: broker.id } });
    const position = await prisma.investmentPosition.create({
      data: { householdId, accountId: broker.id, kind: 'STOCK_EXCHANGE', assetClass: 'REAL_ESTATE_FUND', ticker: 'QZXW11', name: 'Fundo Exemplo' },
    });
    positionId = position.id;
    await prisma.investmentMovement.create({
      data: { householdId, positionId, date: new Date('2026-10-01T00:00:00Z'), type: 'OPENING', quantity: 10, unitPrice: 100, amount: 1000 },
    });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('lists the income, launches one movement, and a second launch creates nothing', async () => {
    const args = { householdId, db: prisma as never, client: client as never, today: TODAY, createIncome: check.createIncomeMovement(householdId) };

    const before = await check.checkIncomes(args);
    expect(before.accounts[0]).toMatchObject({ blocked: null, missing: [{ transactionId: 'tx-a', positionId, amountCents: 368 }] });

    const first = await check.launchIncomes({ ...args, transactionIds: ['tx-a'] });
    expect(first.launched).toHaveLength(1);

    const again = await check.launchIncomes({ ...args, transactionIds: ['tx-a'] });
    expect(again).toEqual({ launched: [], skipped: [{ transactionId: 'tx-a', reason: 'changed' }] });

    // Even skipping the new reading (two taps at once), the database refuses the same reference.
    expect(await args.createIncome(positionId, { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-a' })).toBe('exists');

    const incomes = await prisma.investmentMovement.findMany({ where: { householdId, type: 'INCOME' } });
    expect(incomes).toHaveLength(1);
    expect(incomes[0]).toMatchObject({ positionId, sourceRef: 'pluggy:tx-a' });
    expect(Number(incomes[0].amount)).toBe(3.68);
    expect(incomes[0].date.toISOString().slice(0, 10)).toBe('2026-11-13');

    const after = await check.checkIncomes(args);
    expect(after.accounts[0]).toMatchObject({ missing: [], unseen: [] });
  });
});
