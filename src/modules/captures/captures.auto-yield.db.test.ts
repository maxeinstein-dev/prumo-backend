import { execSync } from 'node:child_process';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Yields confirm themselves (14/12/2026), on a real PostgreSQL: the daily yield of a linked account and the income of a
 * fund on the XP become an INCOME in category "Rendimentos" of the account they came into, once, with a mark for audit.
 * On the XP the income is also written as an income movement of the position, outside the cash, so the position shows
 * what it paid while the cash at the broker (account balance + movements) counts the money once. The executed reinvestment becomes a purchase of the same fund (confirm-investment), never an expense. Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (node ../../tools/with-smoke-pg.mjs npx vitest run ...).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

const config = vi.hoisted(() => ({
  env: { AUTH_MODE: 'local', AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_TOKEN_TTL_HOURS: 1, AUTH_ALLOW_REGISTRATION: true, AUTH_FIREBASE_WEB_API_KEY: undefined as string | undefined },
  isLocalAuth: true,
  isProduction: false,
  isDevelopment: false,
}));
const login = vi.hoisted(() => ({ userId: '' }));

vi.mock('../../shared/config/env.js', () => config);
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { authUser?: unknown }) => {
    request.authUser = { uid: login.userId, email: 'pessoa.teste@example.test', emailVerified: true };
  },
  getAuthUser: (request: { authUser?: unknown }) => request.authUser,
}));
vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('yields confirm themselves (Rendimentos), on a real database', () => {
  const scratch = `prumo_test_autoyield_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  const XP = 'br.com.xp.carteira';

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./captures.service.js');
  let yields: typeof import('./capture-yield.js');
  let app: FastifyInstance;
  let householdId: string;
  let otherHouseholdId: string;
  let userId: string;
  let bank: string;
  let broker: string;
  let otherBroker: string;
  let position: string;
  let seq = 0;

  const key = () => `${String(++seq).padStart(40, 'b')}`;
  const draft = (over: { package: string; parsed: Record<string, unknown>; postedAt?: string; hh?: string; title?: string }) =>
    prisma.capturedNotification.create({
      data: {
        householdId: over.hh ?? householdId,
        userId,
        package: over.package,
        title: over.title ?? 'Teste',
        text: 'texto de teste',
        postedAt: new Date(over.postedAt ?? '2026-12-14T15:00:00.000Z'),
        dedupKey: key(),
        status: 'PENDING',
        parserVersion: 1,
        parsed: over.parsed as never,
      },
    });
  const bankYield = (cents: number, date: string, accountId = bank) =>
    draft({
      package: 'open-finance',
      postedAt: `${date}T15:00:00.000Z`,
      parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: cents, amount: cents / 100, accountId, source: 'open-finance', yieldDate: date, description: `Rendimento dos cofrinhos em ${date}` },
    });
  const fundIncome = (cents: number, ticker: string, postedAt = '2026-12-14T04:10:00.000Z') =>
    draft({
      package: XP,
      postedAt,
      parsed: { kind: 'XP_INCOME', type: null, amountCents: cents, amount: cents / 100, description: `Rendimento ${ticker}`, ticker },
    });
  const balanceOf = async (id: string) => Number((await prisma.account.findUniqueOrThrow({ where: { id } })).balance);
  const run = () => yields.autoConfirmYields(householdId);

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
    service = await import('./captures.service.js');
    yields = await import('./capture-yield.js');
    const { captureRoutes } = await import('./captures.routes.js');
    const { investmentRoutes } = await import('../investments/investments.routes.js');
    const { householdRoutes } = await import('../households/households.routes.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await app.register(captureRoutes, { prefix: '/captures' });
    await app.register(investmentRoutes, { prefix: '/investments' });
    await app.register(householdRoutes, { prefix: '/households' });
    await app.ready();

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    otherHouseholdId = (await prisma.household.create({ data: { name: 'Outra Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.teste@example.test' } })).id;
    login.userId = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    const account = (name: string, type: 'CHECKING' | 'INVESTMENT', hh = householdId) =>
      prisma.account.create({ data: { householdId: hh, name, type, balance: 0, totalBalance: 0, availableBalance: 0 } }).then((a) => a.id);
    bank = await account('Conta Teste', 'CHECKING');
    broker = await account('Corretora Teste', 'INVESTMENT');
    otherBroker = await account('Corretora de Fora', 'INVESTMENT', otherHouseholdId);
    position = (await prisma.investmentPosition.create({ data: { householdId, accountId: broker, kind: 'STOCK_EXCHANGE', ticker: 'TSTA11', name: 'Fundo Teste Alfa' } })).id;
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a daily yield of the linked account becomes an INCOME "Rendimentos" on that account, marked as automatic', async () => {
    const c = await bankYield(123, '2026-12-10');
    const result = await run();
    expect(result.confirmed).toBe(1);

    const after = await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } });
    expect(after.status).toBe('CONFIRMED');
    expect(after.transactionId).toBeTruthy();
    expect(after.parsed).toMatchObject({ autoConfirmed: { rule: 'yield' } });

    const category = await prisma.category.findFirstOrThrow({ where: { householdId, name: 'Rendimentos', type: 'INCOME' } });
    const t = await prisma.transaction.findUniqueOrThrow({ where: { id: after.transactionId! } });
    expect(t).toMatchObject({ type: 'INCOME', accountId: bank, categoryName: `CUSTOM:${category.id}`, paid: true, sourceRef: `notif:${c.dedupKey}` });
    expect(Number(t.amount)).toBe(1.23);
    expect(t.date.toISOString().slice(0, 10)).toBe('2026-12-10');
    expect(await balanceOf(bank)).toBe(1.23);
  });

  it('is idempotent: a second run creates nothing, and the category exists once', async () => {
    const before = await prisma.transaction.count({ where: { householdId } });
    expect((await run()).confirmed).toBe(0);
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(before);
    await bankYield(50, '2026-12-11');
    await run();
    expect(await prisma.category.count({ where: { householdId, name: 'Rendimentos', type: 'INCOME' } })).toBe(1);
  });

  it('a race of two runs on the same draft writes one transaction', async () => {
    const c = await bankYield(77, '2026-12-12');
    await Promise.all([run(), run()]);
    expect(await prisma.transaction.count({ where: { householdId, sourceRef: `notif:${c.dedupKey}` } })).toBe(1);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('CONFIRMED');
  });

  it('reuses a "Rendimentos" category the household already has', async () => {
    const before = await prisma.category.findMany({ where: { householdId, name: 'Rendimentos' } });
    expect(before).toHaveLength(1);
    await bankYield(10, '2026-12-13');
    await run();
    expect(await prisma.category.count({ where: { householdId, name: 'Rendimentos' } })).toBe(1);
  });

  it('XP income of a fund with a position: INCOME on the XP account, balance up, and an income movement of the position outside the cash (no double count)', async () => {
    const c = await fundIncome(164, 'TSTA11', '2026-12-15T01:30:00.000Z');
    expect((await run()).confirmed).toBe(1);
    const after = await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } });
    expect(after.status).toBe('CONFIRMED');
    expect(after.parsed).toMatchObject({ autoConfirmed: { rule: 'yield', positionId: position } });

    const t = await prisma.transaction.findUniqueOrThrow({ where: { id: after.transactionId! } });
    expect(t).toMatchObject({ type: 'INCOME', accountId: broker, sourceRef: `notif:${c.dedupKey}` });
    expect(t.date.toISOString().slice(0, 10)).toBe('2026-12-14'); // the day of Brasilia, not of UTC
    expect(await balanceOf(broker)).toBe(1.64);

    const movement = await prisma.investmentMovement.findFirstOrThrow({ where: { householdId, sourceRef: `notif:${c.dedupKey}` } });
    expect(movement).toMatchObject({ positionId: position, type: 'INCOME', outsideCash: true });
    expect(Number(movement.amount)).toBe(1.64);

    // the cash at the broker is the balance alone: the income counts once
    const { listPositions, loadAccount } = await import('../investments/investments.service.js');
    const listed = (await listPositions(await loadAccount(broker), {})) as { summary: { cashBalance: number } };
    expect(listed.summary.cashBalance).toBe(1.64);
  });

  it('XP income of a ticker the portfolio does not have: the income still enters, unlinked, and the gap is recorded', async () => {
    const c = await fundIncome(376, 'TSTB11');
    expect((await run()).confirmed).toBe(1);
    const after = await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } });
    expect(after.parsed).toMatchObject({ autoConfirmed: { rule: 'yield', unlinkedTicker: 'TSTB11' } });
    expect(await prisma.investmentMovement.count({ where: { householdId, sourceRef: `notif:${c.dedupKey}` } })).toBe(0);
    const t = await prisma.transaction.findUniqueOrThrow({ where: { id: after.transactionId! } });
    expect(t).toMatchObject({ type: 'INCOME', accountId: broker });
    expect(await balanceOf(broker)).toBeCloseTo(1.64 + 3.76, 2);
  });

  describe('automatic reinvestment (XP_REINVEST_DONE): a purchase of the same fund, never an expense', () => {
    const done = (cents: number, ticker: string, extra: Record<string, unknown> = {}, postedAt = '2026-12-14T15:00:00.000Z') =>
      draft({ package: XP, postedAt, parsed: { kind: 'XP_REINVEST_DONE', type: null, amountCents: cents, amount: cents / 100, ticker, description: `Reinvestimento ${ticker}`, ...extra } });
    const quote = (ticker: string, date: string, close: number) => prisma.assetQuote.upsert({ where: { ticker_date: { ticker, date: new Date(`${date}T00:00:00.000Z`) } }, create: { ticker, date: new Date(`${date}T00:00:00.000Z`), close }, update: { close } });
    const cashAtBroker = async () => {
      const { listPositions, loadAccount } = await import('../investments/investments.service.js');
      return ((await listPositions(await loadAccount(broker), {})) as { summary: { cashBalance: number } }).summary.cashBalance;
    };
    const statusOf = async (id: string) => (await prisma.capturedNotification.findUniqueOrThrow({ where: { id } })).status;

    it('the notice (future) stays pending and writes nothing; only the executed reinvestment is a purchase', async () => {
      const notice = await draft({ package: XP, parsed: { kind: 'XP_REINVEST_NOTICE', amountCents: 500, ticker: 'TSTA11', executionDate: '2026-12-16', description: 'Aviso' } });
      const before = await prisma.transaction.count({ where: { householdId } });
      expect((await run()).confirmed).toBe(0);
      expect(await prisma.transaction.count({ where: { householdId } })).toBe(before);
      expect(await statusOf(notice.id)).toBe('PENDING');
      await prisma.capturedNotification.update({ where: { id: notice.id }, data: { status: 'IGNORED' } });
    });

    it('with the quantity in the capture: BUY of the same position, cash at the broker goes down, no transaction, marked automatic', async () => {
      const cashBefore = await cashAtBroker();
      const balanceBefore = await balanceOf(broker);
      const txBefore = await prisma.transaction.count({ where: { householdId } });
      const c = await done(30000, 'TSTA11', { quantity: 3 });
      const result = await run();
      expect(result.confirmed).toBe(1);

      const after = await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } });
      expect(after.status).toBe('CONFIRMED');
      expect(after.transactionId).toBeNull();
      expect(after.parsed).toMatchObject({ autoConfirmed: { rule: 'reinvest', positionId: position, quantity: 3, derived: false } });
      const movement = await prisma.investmentMovement.findFirstOrThrow({ where: { householdId, sourceRef: `notif:${c.dedupKey}` } });
      expect(movement).toMatchObject({ positionId: position, type: 'BUY', outsideCash: false });
      expect(Number(movement.quantity)).toBe(3);
      expect(Number(movement.amount)).toBe(300);
      expect(movement.date.toISOString().slice(0, 10)).toBe('2026-12-14');
      expect(await prisma.transaction.count({ where: { householdId } })).toBe(txBefore);
      // o reinvestimento baixa o saldo da conta, e o caixa é o próprio saldo (não abate duas vezes)
      expect(await balanceOf(broker)).toBeCloseTo(balanceBefore - 300, 2);
      expect(await cashAtBroker()).toBeCloseTo(cashBefore - 300, 2);
    });

    it('without a quantity, derives it from the quote of the day when amount / price is whole', async () => {
      await quote('TSTA11', '2026-12-14', 100.5);
      const c = await done(20100, 'TSTA11');
      expect((await run()).confirmed).toBe(1);
      const after = await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } });
      expect(after.parsed).toMatchObject({ autoConfirmed: { rule: 'reinvest', quantity: 2, derived: true } });
      const movement = await prisma.investmentMovement.findFirstOrThrow({ where: { householdId, sourceRef: `notif:${c.dedupKey}` } });
      expect(Number(movement.quantity)).toBe(2);
      expect(Number(movement.amount)).toBe(201);
    });

    it('without a quantity and without a quote it stays pending, writing nothing', async () => {
      const c = await done(37000, 'TSTA11', {}, '2026-12-14T16:00:00.000Z');
      await prisma.assetQuote.deleteMany({ where: { ticker: 'TSTA11' } });
      const movementsBefore = await prisma.investmentMovement.count({ where: { householdId } });
      const result = await run();
      expect(result.confirmed).toBe(0);
      expect(result.skipped).toBeGreaterThanOrEqual(1);
      expect(await statusOf(c.id)).toBe('PENDING');
      expect(await prisma.investmentMovement.count({ where: { householdId } })).toBe(movementsBefore);
    });

    it('a quote that does not fit a whole number of quotas (small amount of a dear quota) stays pending', async () => {
      await quote('TSTA11', '2026-12-14', 100);
      const c = await done(360, 'TSTA11', {}, '2026-12-14T17:00:00.000Z');
      expect((await run()).confirmed).toBe(0);
      expect(await statusOf(c.id)).toBe('PENDING');
      await prisma.capturedNotification.update({ where: { id: c.id }, data: { status: 'DISMISSED' } });
    });

    it('a ticker with no position, or with two open positions, stays pending (no guessing which one)', async () => {
      const none = await done(10000, 'TSTZ11', { quantity: 1 }, '2026-12-14T18:00:00.000Z');
      const second = await prisma.account.create({ data: { householdId, name: 'Terceira Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0 } });
      const twin = await prisma.investmentPosition.create({ data: { householdId, accountId: second.id, kind: 'STOCK_EXCHANGE', ticker: 'TSTA11', name: 'Fundo Teste Alfa (outra conta)' } });
      const ambiguous = await done(10000, 'TSTA11', { quantity: 1 }, '2026-12-14T18:30:00.000Z');
      expect((await run()).confirmed).toBe(0);
      expect(await statusOf(none.id)).toBe('PENDING');
      expect(await statusOf(ambiguous.id)).toBe('PENDING');
      await prisma.capturedNotification.updateMany({ where: { id: { in: [none.id, ambiguous.id] } }, data: { status: 'DISMISSED' } });
      await prisma.investmentPosition.delete({ where: { id: twin.id } });
      await prisma.account.delete({ where: { id: second.id } });
    });

    it('is idempotent and safe in a race: two runs on the same capture write one purchase', async () => {
      const c = await done(10000, 'TSTA11', { quantity: 1 }, '2026-12-14T19:00:00.000Z');
      await Promise.all([run(), run()]);
      expect(await prisma.investmentMovement.count({ where: { householdId, sourceRef: `notif:${c.dedupKey}` } })).toBe(1);
      expect(await statusOf(c.id)).toBe('CONFIRMED');
      expect((await run()).confirmed).toBe(0);
    });

    it('respects the household flag: off leaves it pending', async () => {
      await prisma.household.update({ where: { id: householdId }, data: { autoConfirmYields: false } });
      const c = await done(10000, 'TSTA11', { quantity: 1 }, '2026-12-14T20:00:00.000Z');
      expect((await run()).confirmed).toBe(0);
      expect(await statusOf(c.id)).toBe('PENDING');
      await prisma.household.update({ where: { id: householdId }, data: { autoConfirmYields: true } });
      expect((await run()).confirmed).toBe(1);
      expect(await statusOf(c.id)).toBe('CONFIRMED');
    });

    it('on intake, the reinvestment done notification is confirmed straight away (quantity from the quote)', async () => {
      await quote('TSTA11', '2026-12-14', 50);
      const results = await service.ingestCaptures({ householdId, userId }, [
        { package: XP, title: 'Reinvestimento de Proventos realizado com sucesso', text: 'Seu reinvestimento no valor de R$ 150,00 foi realizado no ativo TSTA11. Confira.', postedAt: '2026-12-14T21:00:00.000Z' },
      ]);
      expect(results[0]?.status).toBe('created');
      const row = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, dedupKey: results[0]!.dedupKey } });
      expect(row.status).toBe('CONFIRMED');
      const movement = await prisma.investmentMovement.findFirstOrThrow({ where: { householdId, sourceRef: `notif:${row.dedupKey}` } });
      expect(movement.type).toBe('BUY');
      expect(Number(movement.quantity)).toBe(3);
    });
  });

  it('a Pix received on a linked account is not a yield and stays pending', async () => {
    const c = await draft({
      package: 'open-finance',
      parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 9900, accountId: bank, source: 'open-finance', description: 'Pix recebido Fulana Teste' },
    });
    expect((await run()).confirmed).toBe(0);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('PENDING');
    await prisma.capturedNotification.update({ where: { id: c.id }, data: { status: 'DISMISSED' } });
  });

  it('an XP income with two investment accounts and no position stays pending (no guessing the account)', async () => {
    const second = await prisma.account.create({ data: { householdId, name: 'Segunda Corretora Teste', type: 'INVESTMENT', balance: 0, totalBalance: 0, availableBalance: 0 } });
    const c = await fundIncome(222, 'TSTC11');
    expect((await run()).confirmed).toBe(0);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('PENDING');
    await prisma.capturedNotification.update({ where: { id: c.id }, data: { status: 'DISMISSED' } });
    await prisma.account.delete({ where: { id: second.id } });
  });

  it('does nothing when the household turned it off, and the PATCH of the household turns it back on', async () => {
    await prisma.household.update({ where: { id: householdId }, data: { autoConfirmYields: false } });
    const c = await bankYield(31, '2026-12-14');
    expect((await run()).confirmed).toBe(0);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('PENDING');

    const on = await app.inject({ method: 'PATCH', url: `/households/${householdId}`, payload: { autoConfirmYields: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json().data.autoConfirmYields).toBe(true);
    const sweep = await app.inject({ method: 'POST', url: `/captures/auto-confirm-yields?householdId=${householdId}` });
    expect(sweep.statusCode).toBe(200);
    expect(sweep.json().data.confirmed).toBe(1);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('CONFIRMED');
  });

  it('the default of a household is on', async () => {
    expect((await prisma.household.findUniqueOrThrow({ where: { id: otherHouseholdId } })).autoConfirmYields).toBe(true);
  });

  it('never crosses households: a draft pointing to an account of another household stays pending', async () => {
    const c = await draft({
      package: 'open-finance',
      parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 100, accountId: otherBroker, source: 'open-finance', yieldDate: '2026-12-14', description: 'Rendimento' },
    });
    expect((await run()).confirmed).toBe(0);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('PENDING');
    await prisma.capturedNotification.update({ where: { id: c.id }, data: { status: 'DISMISSED' } });
  });

  it('on intake, an XP notification of fund income is confirmed straight away', async () => {
    const results = await service.ingestCaptures({ householdId, userId }, [
      { package: XP, title: 'TSTA11 pagou rendimentos!', text: 'Você recebeu R$ 2,50 e o valor já está disponível na sua conta.', postedAt: '2026-12-14T12:00:00.000Z' },
    ]);
    expect(results[0]?.status).toBe('created');
    const row = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, dedupKey: results[0]!.dedupKey } });
    expect(row.status).toBe('CONFIRMED');
    expect(row.transactionId).toBeTruthy();
    // sending the same notification again is a duplicate: nothing more is written
    const again = await service.ingestCaptures({ householdId, userId }, [
      { package: XP, title: 'TSTA11 pagou rendimentos!', text: 'Você recebeu R$ 2,50 e o valor já está disponível na sua conta.', postedAt: '2026-12-14T12:00:00.000Z' },
    ]);
    expect(again[0]?.status).toBe('duplicate');
    expect(await prisma.transaction.count({ where: { householdId, sourceRef: `notif:${results[0]!.dedupKey}` } })).toBe(1);
  });

  describe('GET /investments/income (proventos por mês e por ativo)', () => {
    it('totals by month and by asset: the fund by its ticker, the account yield apart, the unlinked income as "no asset"', async () => {
      const res = await app.inject({ method: 'GET', url: `/investments/income?householdId=${householdId}&from=2026-11&months=2` });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data.from).toBe('2026-11');
      expect(data.months).toBe(2);
      expect(data.byMonth.map((m: { month: string }) => m.month)).toEqual(['2026-11', '2026-12']);
      const nov = data.byMonth[0];
      expect(nov).toMatchObject({ totalCents: 0, accountYieldCents: 0, assetsCents: 0, assets: [], accounts: [] });

      const dec = data.byMonth[1];
      // account yield: 1,23 + 0,50 + 0,77 + 0,10 + 0,31 (the bank account); assets: TSTA11 1,64 + 2,50, unlinked 3,76
      expect(dec.accountYieldCents).toBe(123 + 50 + 77 + 10 + 31);
      expect(dec.accounts).toEqual([{ accountId: bank, name: 'Conta Teste', amountCents: 123 + 50 + 77 + 10 + 31 }]);
      expect(dec.assets).toEqual(
        expect.arrayContaining([
          { positionId: position, ticker: 'TSTA11', name: 'Fundo Teste Alfa', amountCents: 164 + 250 },
          { positionId: null, ticker: null, name: 'Sem ativo', amountCents: 376 },
        ]),
      );
      expect(dec.assets).toHaveLength(2);
      expect(dec.assetsCents).toBe(164 + 250 + 376);
      expect(dec.totalCents).toBe(dec.accountYieldCents + dec.assetsCents);
      expect(data.totals.totalCents).toBe(dec.totalCents);
      expect(data.totals.assets.find((a: { ticker: string | null }) => a.ticker === 'TSTA11').amountCents).toBe(414);
    });

    it('an income movement confirmed the old way (outside any transaction) counts too, and nothing is counted twice', async () => {
      await prisma.investmentMovement.create({ data: { householdId, positionId: position, date: new Date('2026-11-20T00:00:00.000Z'), type: 'INCOME', amount: 5, sourceRef: 'notif:antigo' } });
      const res = await app.inject({ method: 'GET', url: `/investments/income?householdId=${householdId}&from=2026-11&months=2` });
      const data = res.json().data;
      expect(data.byMonth[0].assets).toEqual([{ positionId: position, ticker: 'TSTA11', name: 'Fundo Teste Alfa', amountCents: 500 }]);
      expect(data.byMonth[1].assets.find((a: { ticker: string | null }) => a.ticker === 'TSTA11').amountCents).toBe(414);
    });

    it('is scoped to the household and validates the query', async () => {
      const other = await app.inject({ method: 'GET', url: `/investments/income?householdId=${otherHouseholdId}&from=2026-12&months=1` });
      expect(other.statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: `/investments/income?householdId=${householdId}&from=2026-13&months=1` })).statusCode).toBe(400);
      expect((await app.inject({ method: 'GET', url: `/investments/income?householdId=${householdId}&from=2026-12&months=99` })).statusCode).toBe(400);
    });
  });
});
