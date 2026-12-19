import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 ticket 08 on a real PostgreSQL: "Lançar a partir deste" on a vacation (13th, FGTS birthday withdrawal) of the
 * Fluxo. POST /transactions with `payrollEvent: { employmentId, key }` stores the two columns and the forecast in
 * `plannedAmount`; the event leaves the cash flow and the month forecast whatever the date or the amount; a second entry
 * for the same event is a 409 and creates nothing; the calculation of the employment does not change; deleting the
 * entry or `payrollEvent: null` brings the forecast back; deleting the employment keeps the entry.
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

describe.skipIf(!adminUrl)('P48 08: launch from an event of the employment, on a real database', { timeout: 30_000 }, () => {
  const scratch = `prumo_test_p48payroll_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let cashFlow: typeof import('../dashboard/cash-flow.loader.js');
  let forecast: typeof import('../dashboard/month-forecast.loader.js');
  let payroll: typeof import('../payroll/payroll.service.js');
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
    payroll = await import('../payroll/payroll.service.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    const { transactionRoutes } = await import('./transactions.routes.js');
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(transactionRoutes, { prefix: '/transactions' });
    await app.ready();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** A household with a salary recurrence fed by a CLT employment and a vacation starting on 02/01 (paid on Thursday 31/12). */
  async function world() {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const checking = await prisma.account.create({ data: { householdId: household.id, name: 'Conta Teste', type: 'CHECKING', balance: 5000, availableBalance: 5000 } });
    const salary = await prisma.recurringTransaction.create({
      data: {
        householdId: household.id,
        accountId: checking.id,
        categoryName: 'SALARY',
        amount: 3000,
        description: 'Salario',
        frequency: 'MONTHLY',
        startDate: utc('2025-01-05'),
        nextRunAt: utc('2027-01-05'),
        isActive: true,
      },
    });
    const employment = await prisma.employment.create({
      data: {
        householdId: household.id,
        employer: 'Empresa Teste',
        admissionDate: utc('2025-01-10'),
        recurringTransactionId: salary.id,
        salaries: { create: [{ startDate: utc('2025-01-10'), amount: 4000 }] },
        vacations: { create: [{ startDate: utc('2027-01-02'), sellDays: 0 }] },
      },
      include: { vacations: true },
    });
    const vacationKey = `vacation:${employment.vacations[0]!.id}`;
    return { householdId: household.id, checkingId: checking.id, salaryId: salary.id, employmentId: employment.id, vacationKey };
  }
  type World = Awaited<ReturnType<typeof world>>;

  const post = (w: World, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: {
        householdId: w.householdId,
        type: 'INCOME',
        accountId: w.checkingId,
        categoryName: 'SALARY',
        amount: 2750,
        description: 'Férias',
        date: '2026-12-18',
        paid: true,
        payrollEvent: { employmentId: w.employmentId, key: w.vacationKey },
        ...extra,
      },
    });
  const entries = (w: World) => prisma.transaction.count({ where: { householdId: w.householdId } });
  const vacationInFlow = async (w: World) => {
    const projection = await cashFlow.loadCashFlow({ householdId: w.householdId, days: 30, today: TODAY });
    return projection.days.flatMap((d) => d.events).filter((e) => e.source === 'payroll' && e.description === 'Férias');
  };
  const decemberVacation = async (w: World) => {
    const { months } = await forecast.loadMonthForecast({ householdId: w.householdId, from: '2026-12', months: 1, today: TODAY });
    return months[0]!.receive.lines.filter((l) => l.kind === 'vacation');
  };
  const employmentEvents = (w: World) => payroll.getEmploymentEvents(w.householdId, w.employmentId, { from: '2026-12-01', to: '2027-02-28' }, '2026-12-18');

  it('the vacation in the flow carries the launch; the entry covers it with another amount, the month forecast drops it, a second one is a 409', async () => {
    const w = await world();
    const [event] = await vacationInFlow(w);
    expect(event).toBeDefined();
    expect(event!.date).toBe('2026-12-31');
    expect(event!.launch).toEqual({
      kind: 'payroll',
      employmentId: w.employmentId,
      eventKey: w.vacationKey,
      dueDate: '2026-12-31',
      type: 'INCOME',
      categoryName: 'SALARY',
      accountId: w.checkingId,
      description: 'Férias',
      amount: event!.amount,
    });
    expect(await decemberVacation(w)).toHaveLength(1);
    const before = JSON.stringify(await employmentEvents(w));

    const res = await post(w);
    expect(res.statusCode, res.body).toBe(201);
    const data = res.json().data;
    expect(data).toMatchObject({ amount: 2750, payrollEmploymentId: w.employmentId, payrollEventKey: w.vacationKey, plannedAmount: event!.amount });
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: data.id } });
    expect(stored.payrollEmploymentId).toBe(w.employmentId);
    expect(stored.payrollEventKey).toBe(w.vacationKey);
    expect(stored.plannedAmount?.toNumber()).toBe(event!.amount);
    // not taken as the salary occurrence by the similarity link
    expect(stored.recurringTransactionId).toBeNull();

    expect(await vacationInFlow(w)).toEqual([]);
    expect(await decemberVacation(w)).toEqual([]);
    // the calculation of the employment is the same (P48 09: only `received` tells the covered event apart)
    const withoutReceived = (json: string) => json.replace(/,"received":(null|\{[^}]*\})/g, '');
    expect(withoutReceived(JSON.stringify(await employmentEvents(w)))).toBe(withoutReceived(before));

    const again = await post(w, { amount: 2800 });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error.code).toBe('PAYROLL_EVENT_COVERED');
    expect(await entries(w)).toBe(1);
  });

  it('an entry dated in another month (30/12 for a vacation due in January) covers it too', async () => {
    const w = await world();
    await prisma.employmentVacation.updateMany({ where: { employmentId: w.employmentId }, data: { startDate: utc('2027-01-06') } });
    expect((await vacationInFlow(w)).map((e) => e.date)).toEqual(['2027-01-04']);
    const res = await post(w, { date: '2026-12-30', competenceMonth: '2027-01' });
    expect(res.statusCode, res.body).toBe(201);
    expect(await vacationInFlow(w)).toEqual([]);
  });

  it('undo with payrollEvent: null, or deleting the entry, brings the forecast back', async () => {
    const w = await world();
    const created = (await post(w)).json().data;
    expect(await vacationInFlow(w)).toEqual([]);
    const undo = await app.inject({ method: 'PATCH', url: `/transactions/${created.id}`, headers, payload: { payrollEvent: null } });
    expect(undo.statusCode, undo.body).toBe(200);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: created.id } });
    expect([stored.payrollEmploymentId, stored.payrollEventKey, stored.plannedAmount]).toEqual([null, null, null]);
    expect(await vacationInFlow(w)).toHaveLength(1);

    const second = (await post(w)).json().data;
    expect(await vacationInFlow(w)).toEqual([]);
    const del = await app.inject({ method: 'DELETE', url: `/transactions/${second.id}`, headers });
    expect(del.statusCode, del.body).toBeLessThan(300);
    expect(await vacationInFlow(w)).toHaveLength(1);
  });

  it('refusals: an event the employment does not calculate, an employment of another household, a refund or an expense', async () => {
    const w = await world();
    const other = await world();
    const unknown = await post(w, { payrollEvent: { employmentId: w.employmentId, key: 'vacation:00000000-0000-4000-8000-000000000999' } });
    expect(unknown.statusCode, unknown.body).toBe(400);
    expect(unknown.json().error.code).toBe('PAYROLL_EVENT_UNKNOWN');
    const foreign = await post(w, { payrollEvent: { employmentId: other.employmentId, key: other.vacationKey } });
    expect(foreign.statusCode, foreign.body).toBe(404);
    expect(foreign.json().error.code).toBe('EMPLOYMENT_NOT_FOUND');
    expect((await post(w, { isRefund: true })).statusCode).toBe(400);
    expect((await post(w, { type: 'EXPENSE', categoryName: 'OTHER_EXPENSES' })).statusCode).toBe(400);
    expect(await entries(w)).toBe(0);
  });

  it('a past 13th installment can be covered; removing the vacation or the employment keeps the entry and breaks nothing', async () => {
    const w = await world();
    const past = await post(w, { payrollEvent: { employmentId: w.employmentId, key: 'thirteenth:2025:1' }, amount: 1000, date: '2025-07-01' });
    expect(past.statusCode, past.body).toBe(201);

    const res = await post(w);
    expect(res.statusCode, res.body).toBe(201);
    await prisma.employmentVacation.deleteMany({ where: { employmentId: w.employmentId } });
    expect(await vacationInFlow(w)).toEqual([]);
    await payroll.deleteEmployment(w.householdId, w.employmentId);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: res.json().data.id } });
    expect(stored.payrollEmploymentId).toBeNull();
    expect(stored.amount.toNumber()).toBe(2750);
    await cashFlow.loadCashFlow({ householdId: w.householdId, days: 30, today: TODAY });
  });

  it('an entry that covers the vacation is never taken as the salary occurrence of the month (name and amount alike)', async () => {
    const w = await world();
    const flowOf = async () => (await cashFlow.loadCashFlow({ householdId: w.householdId, days: 30, today: TODAY })).days.flatMap((d) => d.events);
    const salary = (await flowOf()).find((e) => e.source === 'recurrence' && e.sourceId === w.salaryId)!;
    expect(salary.date).toBe('2027-01-05');
    const res = await post(w, { description: 'Salario', amount: salary.amount, date: '2027-01-04', paid: false });
    expect(res.statusCode, res.body).toBe(201);
    expect((await flowOf()).some((e) => e.source === 'recurrence' && e.sourceId === w.salaryId && e.date === '2027-01-05')).toBe(true);
  });

  it('an older client (no payrollEvent) writes as before: no columns set', async () => {
    const w = await world();
    const res = await post(w, { payrollEvent: undefined, description: 'Outra receita', amount: 50 });
    expect(res.statusCode, res.body).toBe(201);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: res.json().data.id } });
    expect([stored.payrollEmploymentId, stored.payrollEventKey]).toEqual([null, null]);
  });
});
