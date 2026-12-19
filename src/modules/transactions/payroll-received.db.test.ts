import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 ticket 09 on a real PostgreSQL: forecast × received. A vacation due on 04/01 covered by an entry of 30/12:
 * the expected income of the month (Cartões, Economias, "Para onde vai a renda") takes the received amount in the
 * reference month of the entry (January) or, without one, in the month of its date (December); the events of the
 * employment carry `received`; `payrollEvent: null` brings both months back; "Já recebi" links an income that already
 * exists (PATCH with `payrollEvent`). The calculation of the employment never changes.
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
const TODAY = '2026-12-18';
const RECEIVED = 2750;

describe.skipIf(!adminUrl)('P48 09: forecast × received, on a real database', { timeout: 30_000 }, () => {
  const scratch = `prumo_test_p48received_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let commitment: typeof import('./credit-card-commitment.js');
  let savings: typeof import('../dashboard/savings-summary.loader.js');
  let split: typeof import('../dashboard/income-split.loader.js');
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
    commitment = await import('./credit-card-commitment.js');
    savings = await import('../dashboard/savings-summary.loader.js');
    split = await import('../dashboard/income-split.loader.js');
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

  /** A salary recurrence fed by a CLT employment and a vacation starting on 06/01 (paid on Monday 04/01). */
  async function world() {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const checking = await prisma.account.create({ data: { householdId: household.id, name: 'Conta Teste', type: 'CHECKING', balance: 5000, availableBalance: 5000 } });
    const card = await prisma.account.create({ data: { householdId: household.id, name: 'Cartao Teste', type: 'CREDIT', closingDay: 3, dueDay: 10, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 } });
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
        vacations: { create: [{ startDate: utc('2027-01-06'), sellDays: 0 }] },
      },
      include: { vacations: true },
    });
    const vacationKey = `vacation:${employment.vacations[0]!.id}`;
    return { householdId: household.id, checkingId: checking.id, cardId: card.id, employmentId: employment.id, vacationKey };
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
        amount: RECEIVED,
        description: 'Férias',
        date: '2026-12-30',
        paid: true,
        ...extra,
      },
    });
  const patch = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/transactions/${id}`, headers, payload });
  const income = async (w: World) => {
    const m = await commitment.expectedIncomeByMonth(w.householdId, ['2026-12', '2027-01'], { today: TODAY });
    return { dec: m.get('2026-12')! / 100, jan: m.get('2027-01')! / 100 };
  };
  const events = (w: World) => payroll.getEmploymentEvents(w.householdId, w.employmentId, { from: '2026-12-01', to: '2027-02-28' }, TODAY) as Promise<{ vacations: Array<{ netAmount?: number; net?: number; received: unknown }> }>;
  const forecastOf = async (w: World) => {
    const v = (await events(w)).vacations[0]!;
    return (v.net ?? v.netAmount) as number;
  };
  const round = (n: number) => Math.round(n * 100) / 100;

  it('received on 30/12 with reference January: January takes the received, December does not; the three readers agree; the events carry it', async () => {
    const w = await world();
    const forecast = await forecastOf(w);
    expect(forecast).toBeGreaterThan(0);
    expect(forecast).not.toBe(RECEIVED);
    const before = await income(w);
    const calcBefore = JSON.stringify(await payroll.getEmploymentEvents(w.householdId, w.employmentId, { from: '2026-12-01', to: '2027-02-28' }, TODAY));

    const res = await post(w, { competenceMonth: '2027-01', payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().data.id as string;

    const after = await income(w);
    expect(after.jan).toBe(round(before.jan - forecast + RECEIVED));
    expect(after.dec).toBe(before.dec);

    // Cartões, Economias and "Para onde vai a renda" read the same number
    const card = await commitment.getCreditCardCommitment(w.cardId, w.householdId, { from: '2027-01', months: 1, today: utc(TODAY) });
    const cardIncome = (card as unknown as { months: Array<{ month: string; expectedIncome: number }> }).months.find((m) => m.month === '2027-01')!.expectedIncome;
    const eco = await savings.loadSavingsSummary({ householdId: w.householdId, month: '2027-01', today: TODAY });
    const ecoIncome = ((eco as unknown as { income: { expectedCents: number | null } }).income.expectedCents ?? 0) / 100;
    const sp = await split.loadIncomeSplit({ householdId: w.householdId, month: '2027-01', today: utc(TODAY) });
    expect([cardIncome, ecoIncome, sp.income.amount]).toEqual([after.jan, after.jan, after.jan]);

    // the vacation carries what was received; the calculation is the same apart from it
    const ev = await events(w);
    expect(ev.vacations[0]!.received).toEqual({ transactionId: id, date: '2026-12-30', amount: RECEIVED });
    const strip = (s: string) => s.replace(/,"received":(null|\{[^}]*\})/g, '');
    expect(strip(JSON.stringify(ev))).toBe(strip(calcBefore));
    const household = (await payroll.getHouseholdEvents(w.householdId, { from: '2026-12-01', to: '2027-02-28' }, TODAY)) as { employments: Array<{ vacations: Array<{ received: unknown }> }> };
    expect(household.employments[0]!.vacations[0]!.received).toEqual({ transactionId: id, date: '2026-12-30', amount: RECEIVED });

    // undo: both months back to what they were, received null again
    const undo = await patch(id, { payrollEvent: null });
    expect(undo.statusCode, undo.body).toBe(200);
    expect(await income(w)).toEqual(before);
    expect((await events(w)).vacations[0]!.received).toBeNull();
  });

  it('without a reference month the received counts in December and the forecast leaves January', async () => {
    const w = await world();
    const forecast = await forecastOf(w);
    const before = await income(w);
    const res = await post(w, { payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } });
    expect(res.statusCode, res.body).toBe(201);
    const after = await income(w);
    expect(after.dec).toBe(round(before.dec + RECEIVED));
    expect(after.jan).toBe(round(before.jan - forecast));
  });

  it('"Já recebi": PATCH with payrollEvent links an income that already exists; a second one for the same event is a 409', async () => {
    const w = await world();
    const before = await income(w);
    const forecast = await forecastOf(w);
    const plain = (await post(w, { competenceMonth: '2027-01' })).json().data;
    expect(plain.payrollEventKey ?? null).toBeNull();

    const link = await patch(plain.id, { payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } });
    expect(link.statusCode, link.body).toBe(200);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: plain.id } });
    expect([stored.payrollEmploymentId, stored.payrollEventKey, stored.plannedAmount?.toNumber()]).toEqual([w.employmentId, w.vacationKey, forecast]);
    expect((await events(w)).vacations[0]!.received).toEqual({ transactionId: plain.id, date: '2026-12-30', amount: RECEIVED });
    expect((await income(w)).jan).toBe(round(before.jan - forecast + RECEIVED));
    // linking it again to the same event changes nothing
    expect((await patch(plain.id, { payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } })).statusCode).toBe(200);

    const other = (await post(w, { amount: 10, description: 'Outra receita' })).json().data;
    const taken = await patch(other.id, { payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } });
    expect(taken.statusCode, taken.body).toBe(409);
    expect(taken.json().error.code).toBe('PAYROLL_EVENT_COVERED');
  });

  it('"Já recebi" refusals: an expense, a refund, an event the employment does not calculate', async () => {
    const w = await world();
    const expense = (await post(w, { type: 'EXPENSE', categoryName: 'OTHER_EXPENSES' })).json().data;
    const refused = await patch(expense.id, { payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.json().error.code).toBe('PAYROLL_EVENT_NOT_PLAIN_INCOME');
    const refund = (await post(w, { isRefund: true })).json().data;
    expect((await patch(refund.id, { payrollEvent: { employmentId: w.employmentId, key: w.vacationKey } })).json().error.code).toBe('PAYROLL_EVENT_NOT_PLAIN_INCOME');
    const plain = (await post(w)).json().data;
    const unknown = await patch(plain.id, { payrollEvent: { employmentId: w.employmentId, key: 'vacation:00000000-0000-4000-8000-000000000999' } });
    expect(unknown.statusCode, unknown.body).toBe(400);
    expect(unknown.json().error.code).toBe('PAYROLL_EVENT_UNKNOWN');
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: plain.id } });
    expect(stored.payrollEventKey).toBeNull();
  });
});
