import { execSync } from 'node:child_process';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P36 L1: one definition for "dinheiro em conta", "dívida do cartão" and "acumulado", read by every route that shows
 * them, against a real PostgreSQL (invented data). Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 *
 * Scenario (today is 2026-12-10, card closes on the 5th and is due on the 12th: invoice "2026-12" is 5 Nov..4 Dec):
 *  - cash: checking 1021.40 + wallet 47.30 + savings 188.10 = 1256.80 (the investment and the card are not cash);
 *  - an investment account valued at 5113.25 (balance 4871.00, a valuation of 5113.25 on 2026-12-01);
 *  - a savings goal holding 732.90;
 *  - a card with one purchase of 137.60 (20 Nov) and a plan of 4 x 286.50 (20 Nov, 20 Dec, 20 Jan, 20 Feb): the invoice
 *    of the month holds 424.10, the debt is 424.10 + 3 x 286.50 = 1283.60.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(async () => ({})),
  requireEditor: vi.fn(async () => ({})),
  ensurePersonalHousehold: vi.fn(async () => globalThis.__p36Household as string),
  getUserByFirebaseUid: vi.fn(),
}));

declare global {
  // eslint-disable-next-line no-var
  var __p36Household: string | undefined;
}

describe.skipIf(!adminUrl)('P36 L1: the same money number on every route, on a real database', () => {
  const scratch = `prumo_test_p36l1_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let householdId: string;

  const MONEY_CENTS = 125_680;
  const DEBT_CENTS = 128_360;
  const INVOICE_CENTS = 42_410;
  const ACCUMULATED_CENTS = 511_325 + 73_290 + 25_000; // a goal on the investment account adds nothing; one on the checking account adds 250

  const get = async (url: string) => {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer test' } });
    expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
    return res.json().data as Record<string, any>;
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));

    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    const tx = await import('../transactions/transactions.service.js');

    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    globalThis.__p36Household = householdId;
    const account = (name: string, type: string, balance: number) =>
      prisma.account.create({ data: { householdId, name, type: type as never, balance, totalBalance: balance, availableBalance: balance } });
    const checking = await account('Conta Corrente Teste', 'CHECKING', 1021.4);
    await account('Carteira Teste', 'CASH', 47.3);
    await account('Poupanca Teste', 'SAVINGS', 188.1);
    const invest = await account('Corretora Teste', 'INVESTMENT', 4871);
    await prisma.accountValuation.create({ data: { accountId: invest.id, date: new Date(Date.UTC(2026, 11, 1)), amount: 5113.25 } });
    await prisma.savingsGoal.create({ data: { householdId, name: 'Viagem Teste', targetAmount: 2950, currentAmount: 732.9 } });
    // a goal linked to the investment account (its value is already in the investments) and one linked to the checking account
    await prisma.savingsGoal.create({ data: { householdId, accountId: invest.id, name: 'Meta na Corretora Teste', targetAmount: 9000, currentAmount: 400 } });
    await prisma.savingsGoal.create({ data: { householdId, accountId: checking.id, name: 'Meta em Corrente Teste', targetAmount: 900, currentAmount: 250 } });

    const card = await prisma.account.create({
      data: { householdId, name: 'Cartao Teste', type: 'CREDIT', closingDay: 5, dueDay: 12, creditLimit: 4800, totalLimit: 4800, availableLimit: 4800 },
    });
    await tx.createTransaction({ householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 137.6, description: 'Compra Teste', date: new Date(2026, 10, 20), paid: true, isSplit: false } as never);
    await tx.createInstallmentPurchase({ householdId, accountId: card.id, categoryName: 'GROCERIES', amount: 1146, installments: 4, date: new Date(2026, 10, 20), description: 'Loja Teste' } as never);

    const { dashboardRoutes } = await import('../dashboard/dashboard.routes.js');
    const { accountRoutes } = await import('./accounts.routes.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(dashboardRoutes, { prefix: '/dashboard' });
    await app.register(accountRoutes, { prefix: '/accounts' });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    await app?.close();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('dinheiro em conta: checking, wallet and savings only, the same on every route', async () => {
    const summary = await get('/accounts/summary');
    const home = await get('/dashboard/home?month=2026-12');
    const flow = await get('/dashboard/cash-flow');
    const net = await get('/dashboard/net-worth');
    const savings = await get('/dashboard/savings?month=2026-12');

    expect(summary.moneyInAccountsCents).toBe(MONEY_CENTS);
    expect(home.moneyInAccountsCents).toBe(MONEY_CENTS);
    expect(Math.round(flow.totalBalance * 100)).toBe(MONEY_CENTS);
    expect(net.moneyInAccountsCents).toBe(MONEY_CENTS);
    expect(Math.round(net.months.at(-1).cash * 100)).toBe(MONEY_CENTS);
    expect(savings.moneyInAccountsCents).toBe(MONEY_CENTS);
  });

  it('the total of /accounts/summary by currency no longer adds the investment and the card debt as money', async () => {
    const summary = await get('/accounts/summary');
    expect(summary.byCurrency.BRL).toBe(1256.8);
    // the per-type lines are kept
    expect(summary.byType.CHECKING).toEqual({ count: 1, total: 1021.4 });
    expect(summary.byType.INVESTMENT.total).toBe(4871);
  });

  it('dívida do cartão: everything left to pay, parcels included, the same on every route; the invoice of the month apart', async () => {
    const summary = await get('/accounts/summary');
    const home = await get('/dashboard/home?month=2026-12');
    const net = await get('/dashboard/net-worth');
    const savings = await get('/dashboard/savings?month=2026-12');

    for (const [route, debt] of Object.entries({ summary: summary.cardDebt, home: home.cardDebt, net: net.cardDebt, savings: savings.cardDebt })) {
      expect(debt, route).toBeTruthy();
      expect(debt.totalCents, `${route}.totalCents`).toBe(DEBT_CENTS);
      expect(debt.currentInvoiceCents, `${route}.currentInvoiceCents`).toBe(INVOICE_CENTS);
    }
    // the legacy field of the Economias screen carries the same total
    expect(savings.accumulated.debt.cents).toBe(DEBT_CENTS);
    expect(savings.cardDebt.cards).toHaveLength(1);
    expect(savings.cardDebt.cards[0].totalCents).toBe(DEBT_CENTS);
  });

  it('acumulado: goals and piggy banks plus investments (the value of the portfolio), the same on Início and Economias', async () => {
    const home = await get('/dashboard/home?month=2026-12');
    const savings = await get('/dashboard/savings?month=2026-12');

    expect(home.savings.accumulatedCents).toBe(ACCUMULATED_CENTS);
    expect(savings.savings.accumulatedCents).toBe(ACCUMULATED_CENTS);
    expect(savings.accumulated.totalCents).toBe(ACCUMULATED_CENTS);
    expect(savings.accumulated.goals.cents).toBe(73_290 + 25_000);
    expect(savings.accumulated.investments.cents).toBe(511_325);
  });
});
