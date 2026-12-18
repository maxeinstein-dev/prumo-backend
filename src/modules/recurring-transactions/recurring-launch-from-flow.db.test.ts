import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 ticket 07 on a real PostgreSQL: "Lançar a partir deste" on the next occurrence of a recurrence in the cash flow.
 *  - the cash-flow event of the NEXT occurrence carries `launch` (what the form opens with); the following ones do not;
 *  - POST /transactions with `occurrenceOf: { recurringId, dueDate }` creates the entry and, in the same database
 *    transaction, makes it that occurrence (linked, planned amount = the full forecast, recurrence moved on), whatever
 *    its date and amount; a second tap is a 409 and creates nothing; the job of the due day creates nothing more;
 *  - the undo that already exists (unlink-transaction) puts the forecast back.
 * Invented data only. Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 * Run with TZ=America/Sao_Paulo.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

const USER_ID = randomUUID();

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-test', email: 'teste@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(async () => ({ userId: USER_ID })),
  requireHouseholdMember: vi.fn(async () => ({ userId: USER_ID })),
  ensurePersonalHousehold: vi.fn(),
  getUserByFirebaseUid: vi.fn(async () => ({ id: USER_ID, locale: 'pt-BR' })),
}));

const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
const TODAY = utc('2026-12-18');

describe.skipIf(!adminUrl)('P48 07: launch from the next occurrence of a recurrence, on a real database', { timeout: 30_000 }, () => {
  const scratch = `prumo_test_p48launch_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let cashFlow: typeof import('../dashboard/cash-flow.loader.js');
  let forecast: typeof import('../dashboard/month-forecast.loader.js');
  let unlink: typeof import('./recurring-unlink.js');
  let job: typeof import('../../jobs/processRecurrences.js');
  const headers = { authorization: 'Bearer teste' };

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    cashFlow = await import('../dashboard/cash-flow.loader.js');
    forecast = await import('../dashboard/month-forecast.loader.js');
    unlink = await import('./recurring-unlink.js');
    job = await import('../../jobs/processRecurrences.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    const { transactionRoutes } = await import('../transactions/transactions.routes.js');
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(transactionRoutes, { prefix: '/transactions' });
    await app.ready();
  }, 180_000);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  async function world() {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const checking = await prisma.account.create({ data: { householdId: household.id, name: 'Conta Teste', type: 'CHECKING', balance: 5000, availableBalance: 5000 } });
    const light = await prisma.recurringTransaction.create({
      data: {
        householdId: household.id,
        accountId: checking.id,
        categoryName: 'UTILITIES',
        amount: 180,
        description: 'Conta de luz',
        frequency: 'MONTHLY',
        startDate: utc('2026-11-22'),
        nextRunAt: utc('2026-12-22'),
        isActive: true,
      },
    });
    return { householdId: household.id, checkingId: checking.id, lightId: light.id };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const post = (w: World, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: {
        householdId: w.householdId,
        type: 'EXPENSE',
        accountId: w.checkingId,
        categoryName: 'UTILITIES',
        amount: 212.4,
        description: 'Conta de luz',
        date: '2026-12-18',
        paid: true,
        occurrenceOf: { recurringId: w.lightId, dueDate: '2026-12-22' },
        ...extra,
      },
    });
  const entries = (w: World) => prisma.transaction.count({ where: { householdId: w.householdId } });
  const nextRun = async (id: string) => (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id } })).nextRunAt.toISOString().slice(0, 10);
  const flow = async (w: World, days: number) => {
    const projection = await cashFlow.loadCashFlow({ householdId: w.householdId, days, today: TODAY });
    return projection.days.flatMap((d) => d.events).filter((e) => e.source === 'recurrence' && e.sourceId === w.lightId);
  };
  const decemberPay = async (w: World) => {
    const { months } = await forecast.loadMonthForecast({ householdId: w.householdId, from: '2026-12', months: 1, today: TODAY });
    return months[0]!.pay.lines.filter((l) => l.kind === 'recurrence' && l.sourceId === w.lightId);
  };

  it('the event of the next occurrence carries what the form opens with; the January one, in a 60-day flow, does not', async () => {
    const w = await world();
    const events = await flow(w, 60);
    expect(events.map((e) => e.date)).toEqual(['2026-12-22', '2027-01-22']);
    expect(events[0]!.launch).toEqual({
      kind: 'recurrence',
      recurringId: w.lightId,
      dueDate: '2026-12-22',
      type: 'EXPENSE',
      categoryName: 'UTILITIES',
      accountId: w.checkingId,
      description: 'Conta de luz',
      amount: 180,
    });
    expect(events[1]).not.toHaveProperty('launch');
  });

  it('launched with another amount and another day: linked, planned 180, the recurrence moves on and the forecast leaves the flow and the month', async () => {
    const w = await world();
    expect((await flow(w, 30)).map((e) => e.date)).toEqual(['2026-12-22']);
    expect(await decemberPay(w)).toHaveLength(1);

    const res = await post(w);
    expect(res.statusCode, res.body).toBe(201);
    const data = res.json().data;
    expect(data).toMatchObject({ amount: 212.4, recurringTransactionId: w.lightId, linkedRecurring: { id: w.lightId, description: 'Conta de luz', differentAccount: false } });

    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: data.id } });
    expect(stored.recurringTransactionId).toBe(w.lightId);
    expect(stored.plannedAmount?.toNumber()).toBe(180);
    expect(stored.amount.toNumber()).toBe(212.4);
    expect(await nextRun(w.lightId)).toBe('2027-01-22');
    expect(await prisma.recurringLinkMark.count({ where: { recurringTransactionId: w.lightId, transactionId: data.id, rejected: false } })).toBe(1);

    expect(await flow(w, 30)).toEqual([]);
    expect(await decemberPay(w)).toEqual([]);

    // a second tap on the same occurrence: refused and nothing created
    const again = await post(w);
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.code).toBe('RECURRING_OCCURRENCE_MOVED');
    expect(await entries(w)).toBe(1);
    expect(await nextRun(w.lightId)).toBe('2027-01-22');

    // the job of the due day finds nothing to create for December
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 22, 9, 0));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await job.processDueRecurringTransactions();
    vi.useRealTimers();
    expect(await entries(w)).toBe(1);

    // the undo that exists puts the recurrence and the forecast back
    await unlink.unlinkOccurrence(w.lightId, w.householdId, { transactionId: data.id });
    expect(await nextRun(w.lightId)).toBe('2026-12-22');
    expect((await flow(w, 30)).map((e) => e.date)).toEqual(['2026-12-22']);
  });

  it('a recurrence that is paused, of another household or unknown is refused and nothing is created', async () => {
    const w = await world();
    const other = await world();
    await prisma.recurringTransaction.update({ where: { id: w.lightId }, data: { isActive: false } });
    expect((await post(w)).statusCode).toBe(400);
    expect((await post(w, { occurrenceOf: { recurringId: other.lightId, dueDate: '2026-12-22' } })).statusCode).toBe(404);
    expect((await post(w, { occurrenceOf: { recurringId: randomUUID(), dueDate: '2026-12-22' } })).statusCode).toBe(404);
    expect(await entries(w)).toBe(0);
    expect(await entries(other)).toBe(0);
  });

  it('an amount and a description the similarity link would never take are still the occurrence the user named', async () => {
    const w = await world();
    // 900 is far outside the band of 180 and the description was edited: without occurrenceOf it would stay loose
    const res = await post(w, { amount: 900, description: 'Energia dezembro', date: '2026-12-02' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data).toMatchObject({ amount: 900, recurringTransactionId: w.lightId, plannedAmount: 180 });
    expect(await nextRun(w.lightId)).toBe('2027-01-22');
    expect(await flow(w, 30)).toEqual([]);
  });

  it('occurrenceOf together with recurringTransactionId is a validation error and creates nothing', async () => {
    const w = await world();
    const both = await post(w, { recurringTransactionId: w.lightId });
    expect(both.statusCode).toBe(400);
    expect(both.json().error.code).toBe('VALIDATION_ERROR');
    expect(await entries(w)).toBe(0);
    expect(await nextRun(w.lightId)).toBe('2026-12-22');
  });

  it('a date that is not the next occurrence anymore is a 409 and creates nothing', async () => {
    const w = await world();
    const res = await post(w, { occurrenceOf: { recurringId: w.lightId, dueDate: '2026-11-22' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('RECURRING_OCCURRENCE_MOVED');
    expect(await entries(w)).toBe(0);
  });

  it('a failure while linking rolls the entry back: no loose entry and the balance untouched', async () => {
    const w = await world();
    // an income cannot be the occurrence of an expense recurrence: refused after the row is written, inside the transaction
    const res = await post(w, { type: 'INCOME', categoryName: 'SALARY' });
    expect(res.statusCode).toBe(400);
    expect(await entries(w)).toBe(0);
    expect((await prisma.account.findUniqueOrThrow({ where: { id: w.checkingId } })).balance.toNumber()).toBe(5000);
    expect(await nextRun(w.lightId)).toBe('2026-12-22');

    // a month that already holds an occurrence (linked by hand) is not owed again
    const held = await prisma.transaction.create({ data: { householdId: w.householdId, type: 'EXPENSE', accountId: w.checkingId, categoryName: 'UTILITIES', amount: 180, description: 'Conta de luz', date: utc('2026-12-10'), paid: true, recurringTransactionId: w.lightId } });
    const twice = await post(w);
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('RECURRING_OCCURRENCE_HELD');
    expect(await prisma.transaction.findMany({ where: { householdId: w.householdId }, select: { id: true } })).toEqual([{ id: held.id }]);
  });

  it('without occurrenceOf nothing changes: an entry that is the occurrence is still linked by similarity', async () => {
    const w = await world();
    const res = await post(w, { occurrenceOf: undefined, amount: 180 });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data.linkedRecurring).toEqual({ id: w.lightId, description: 'Conta de luz', differentAccount: false });

    const w2 = await world();
    const far = await post(w2, { occurrenceOf: undefined, amount: 900 });
    expect(far.statusCode).toBe(201);
    expect(far.json().data.linkedRecurring).toBeNull(); // 900 is too far from 180 for the rule: it stays loose
    expect(await nextRun(w2.lightId)).toBe('2026-12-22');
  });
});
