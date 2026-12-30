import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * The retirement goal (specs/tickets/aposentadoria-aporte-necessario) on a real PostgreSQL: the target comes from the
 * income, the balance from the linked positions, and the month before is read from dated movements and quotes. Invented
 * data only. Opt-in: TEST_DATABASE_ADMIN_URL, a throwaway server; the test creates its own scratch database and drops it.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  // Dropping the scratch database WITH (FORCE) ends the pool's connections (57P01): expected there, not an error of the run
  pool.on('error', () => undefined);
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('retirement goal, on a real database', () => {
  const scratch = `prumo_test_retirement_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let goals: typeof import('./savings-goals.service.js');
  let contributions: typeof import('./savings-goals.contributions.js');
  let schema: typeof import('./savings-goals.schema.js');
  let householdId: string;
  let broker: string;
  let bank: string;

  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
  // March 2030: the month before starts on 2030-02-01, its balance is the one of 2030-01-31.
  const TODAY = day('2030-03-15');
  const RETIREMENT = { kind: 'RETIREMENT' as const, name: 'Aposentadoria', monthlyIncome: 1000, realRatePct: 5, targetAge: 60, targetDate: '2050-03-01' };
  const create = async (over: Record<string, unknown> = {}) => {
    const g = await goals.createSavingsGoal({ ...schema.createSavingsGoalSchema.parse({ ...RETIREMENT, ...over }), householdId }, TODAY);
    await prisma.savingsGoal.update({ where: { id: g.id }, data: { createdAt: TODAY } });
    return g;
  };
  const list = async () => goals.listSavingsGoals({ householdId, today: TODAY });
  const only = async (id: string) => (await list()).find((g) => g.id === id)!;
  /** The goal was there before the month before started, so the two months can be compared. */
  const age = (id: string) => prisma.savingsGoal.update({ where: { id }, data: { createdAt: day('2029-12-10') } });

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    process.env.DATABASE_URL = url.toString();
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe' });
    const mod = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = mod.prisma;
    pool = mod.testPool;
    goals = await import('./savings-goals.service.js');
    contributions = await import('./savings-goals.contributions.js');
    schema = await import('./savings-goals.schema.js');
    householdId = (await prisma.household.create({ data: { name: 'Casa Exemplo' } })).id;
    broker = (await prisma.account.create({ data: { householdId, name: 'Corretora Exemplo', type: 'INVESTMENT' } })).id;
    bank = (await prisma.account.create({ data: { householdId, name: 'Banco Exemplo', type: 'CHECKING' } })).id;
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    await prisma.savingsGoal.deleteMany({});
    await prisma.investmentPosition.deleteMany({});
    await prisma.assetQuote.deleteMany({});
    await prisma.indexRate.deleteMany({});
  });

  it('the target comes from the income, never typed, and the number of the month comes with it', async () => {
    const g = await create();
    expect(g.targetAmount).toBe(240000);
    expect(await only(g.id)).toMatchObject({
      kind: 'RETIREMENT',
      targetAmount: 240000,
      remaining: 240000,
      retirement: { monthlyIncome: 1000, incomeToday: 1000, incomeMonth: '2030-03', realRatePct: 5, targetAge: 60, monthsLeft: 240, status: 'contribute', requiredMonthly: 591.42, previous: null, pace: null, priorityGoal: null },
    });
  });

  it('refuses a retirement without income, rate or date, and a real rate of zero', async () => {
    for (const missing of ['monthlyIncome', 'realRatePct', 'targetDate'] as const) {
      await expect(create({ [missing]: undefined })).rejects.toMatchObject({ code: 'GOAL_RETIREMENT_INCOMPLETE' });
    }
    expect(schema.createSavingsGoalSchema.safeParse({ ...RETIREMENT, realRatePct: 0 }).success).toBe(false);
    // the other kinds keep asking for the target
    expect(schema.createSavingsGoalSchema.safeParse({ name: 'Reserva' }).success).toBe(false);
  });

  it('the income follows the IPCA of the months after it was set, and the target with it', async () => {
    const g = await create();
    await prisma.savingsGoal.update({ where: { id: g.id }, data: { retirementIncomeMonth: '2030-01' } });
    await prisma.indexRate.createMany({ data: [{ index: 'IPCA', date: day('2030-01-01'), value: 9 }, { index: 'IPCA', date: day('2030-02-01'), value: 1 }] });
    expect(await only(g.id)).toMatchObject({ targetAmount: 242400, retirement: { monthlyIncome: 1000, incomeToday: 1010 } });
  });

  it('a new income starts from this month; the same income sent again keeps its month', async () => {
    const g = await create();
    await prisma.savingsGoal.update({ where: { id: g.id }, data: { retirementIncomeMonth: '2030-01' } });
    await goals.updateSavingsGoal(g.id, { monthlyIncome: 1000, realRatePct: 6 }, TODAY);
    expect((await only(g.id)).retirement).toMatchObject({ incomeMonth: '2030-01', realRatePct: 6 });
    await goals.updateSavingsGoal(g.id, { monthlyIncome: 2000 }, TODAY);
    expect(await only(g.id)).toMatchObject({ targetAmount: 400000, retirement: { incomeMonth: '2030-03', monthlyIncome: 2000 } });
  });

  it('turning it back into a reserve needs a target and drops the premises', async () => {
    const g = await create();
    await goals.updateSavingsGoal(g.id, { kind: 'RESERVE', targetAmount: 500 }, TODAY);
    const back = await only(g.id);
    expect(back).toMatchObject({ kind: 'RESERVE', targetAmount: 500 });
    expect(back.retirement).toBeUndefined();
  });

  describe('with positions linked', () => {
    const position = (goalId: string, over: Record<string, unknown> = {}) =>
      prisma.investmentPosition.create({ data: { householdId, accountId: broker, kind: 'STOCK_EXCHANGE', assetClass: 'REAL_ESTATE_FUND', ticker: 'TEST11', name: 'Fundo Exemplo', savingsGoalId: goalId, ...over } });
    const move = (positionId: string, type: 'BUY' | 'SELL' | 'INCOME', date: string, quantity: number | null, amount: number) =>
      prisma.investmentMovement.create({ data: { householdId, positionId, type, date: day(date), quantity, unitPrice: quantity ? amount / quantity : null, amount } });

    it('nothing kept since the month before: the number went up, and says so', async () => {
      const g = await create();
      await age(g.id);
      const p = await position(g.id);
      await move(p.id, 'BUY', '2030-01-10', 100, 10000);
      await prisma.assetQuote.create({ data: { ticker: 'TEST11', date: day('2030-01-10'), close: 100 } });
      const r = (await only(g.id)).retirement!;
      expect(r.requiredMonthly).toBe(526.03);
      expect(r.previous).toMatchObject({ month: '2030-02', direction: 'up', reason: 'nothing_kept', contributed: 0 });
      expect(r.previous!.requiredMonthly).toBeLessThan(526.03);
      expect(Math.round((r.requiredMonthly! - r.previous!.requiredMonthly) * 100)).toBe(Math.round(r.previous!.change * 100));
    });

    it('a purchase lowers it; income received is not new money in the pace', async () => {
      const g = await create();
      await age(g.id);
      const p = await position(g.id);
      await move(p.id, 'BUY', '2030-01-10', 100, 10000);
      await move(p.id, 'INCOME', '2030-02-15', null, 100);
      await move(p.id, 'BUY', '2030-02-20', 20, 2000);
      await prisma.assetQuote.create({ data: { ticker: 'TEST11', date: day('2030-01-10'), close: 100 } });
      const r = (await only(g.id)).retirement!;
      expect(r.previous).toMatchObject({ direction: 'down', reason: 'kept', contributed: 2000 });
      // January and February: (10.000 + 2.000 - 100) / 2
      expect(r.pace).toMatchObject({ months: 2, average: 5950 });
    });

    it('a goal that had a typed target and no date becomes a retirement: the target comes from the income and the positions stay', async () => {
      const g = await create({ kind: 'RESERVE', name: 'Futuro', targetAmount: 5000, targetDate: undefined, monthlyIncome: undefined, realRatePct: undefined, targetAge: undefined });
      const p = await position(g.id);
      await move(p.id, 'BUY', '2030-01-10', 10, 1000);
      await goals.updateSavingsGoal(g.id, { kind: 'RETIREMENT', monthlyIncome: 1000, realRatePct: 5, targetDate: day('2050-03-01') }, TODAY);
      expect(await only(g.id)).toMatchObject({ kind: 'RETIREMENT', targetAmount: 240000, currentAmount: 1000, positionsCount: 1, retirement: { status: 'contribute' } });
      expect((await prisma.investmentPosition.findUniqueOrThrow({ where: { id: p.id } })).savingsGoalId).toBe(g.id);
    });

    it('a study position linked to the goal is worth nothing and counts in nothing', async () => {
      const g = await create();
      await position(g.id, { study: true });
      expect((await only(g.id)).retirement).toMatchObject({ requiredMonthly: 591.42, pace: null });
    });
  });

  it('a goal moved by hand compares by its dated contributions, and is not capped at the target', async () => {
    const g = await create({ accountId: bank });
    await age(g.id);
    await contributions.contribute({ goalId: g.id, householdId, amount: 1000, date: '2030-02-10' });
    expect((await only(g.id)).retirement!.previous).toMatchObject({ month: '2030-02', requiredMonthly: 587.58, direction: 'down', reason: 'kept', contributed: 1000 });
    await contributions.contribute({ goalId: g.id, householdId, amount: 300000, date: '2030-03-10' });
    expect((await only(g.id)).retirement).toMatchObject({ status: 'reached', requiredMonthly: 0 });
  });

  it('a goal created this month has no month before', async () => {
    const g = await create();
    expect((await only(g.id)).retirement!.previous).toBeNull();
    await age(g.id);
    expect((await only(g.id)).retirement!.previous).not.toBeNull();
  });

  it('the emergency reserve comes first in the list and as the priority, until it is complete, and again once used', async () => {
    const reserve = await goals.createSavingsGoal({ ...schema.createSavingsGoalSchema.parse({ kind: 'EMERGENCY', name: 'Emergência', targetAmount: 100 }), householdId }, TODAY);
    const g = await create();
    await goals.createSavingsGoal({ ...schema.createSavingsGoalSchema.parse({ name: 'Festa', targetAmount: 100, targetDate: '2031-06-01' }), householdId }, TODAY);
    const keep = (currentAmount: number) => prisma.savingsGoal.update({ where: { id: reserve.id }, data: { currentAmount } });
    expect((await list()).map((x) => x.name)[0]).toBe('Emergência');
    expect((await only(g.id)).retirement!.priorityGoal!.name).toBe('Emergência');
    await keep(100);
    expect((await only(g.id)).retirement!.priorityGoal!.name).toBe('Festa');
    await keep(60);
    expect((await only(g.id)).retirement!.priorityGoal!.name).toBe('Emergência');
  });

  it('says which goal comes before it: the one due sooner, never one without a date', async () => {
    const g = await create();
    await goals.createSavingsGoal({ ...schema.createSavingsGoalSchema.parse({ name: 'Sem data', targetAmount: 100 }), householdId }, TODAY);
    const trip = await goals.createSavingsGoal({ ...schema.createSavingsGoalSchema.parse({ name: 'Festa', targetAmount: 100, targetDate: '2031-06-01' }), householdId }, TODAY);
    expect((await only(g.id)).retirement!.priorityGoal).toEqual({ id: trip.id, name: 'Festa' });
    await prisma.savingsGoal.update({ where: { id: trip.id }, data: { currentAmount: 100 } });
    expect((await only(g.id)).retirement!.priorityGoal).toBeNull();
  });
});
