import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 12: every refusal of the goals (create and edit a goal or a provision, put money in it) carries its own code,
 * with the same English sentence and the same status as before. The maximum that still fits in the goal goes in
 * `params.max` (reais), besides staying inside the sentence. No database: the prisma calls are mocks. Invented data only.
 */
const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    $queryRaw: vi.fn(),
    savingsGoal: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    savingsGoalContribution: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), delete: vi.fn() },
    account: { findFirst: vi.fn(), findMany: vi.fn() },
    investmentPosition: { findMany: vi.fn() }, openFinanceSavings: { findMany: async () => [] },
    investmentMovement: { findMany: vi.fn() },
    assetQuote: { findMany: vi.fn() },
    indexRate: { findMany: vi.fn() },
  };
  d.$transaction = vi.fn(async (fn: (t: unknown) => unknown) => fn(d));
  return d;
});
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
}));

const { contribute } = await import('./savings-goals.contributions.js');
const { assertPlanConsistent, createSavingsGoal, updateSavingsGoal, addToSavingsGoal } = await import('./savings-goals.service.js');
const { savingsGoalRoutes } = await import('./savings-goals.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GOAL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TODAY = new Date(Date.UTC(2026, 10, 12));
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const goalRow = (over: Record<string, unknown> = {}) => ({
  id: GOAL, householdId: HH, accountId: ACC, name: 'Meta Teste', kind: 'RESERVE',
  targetAmount: dec(100), currentAmount: dec(76.25), monthlyContribution: null, contributionDay: null, dueMonth: null,
  targetDate: null, createdAt: new Date(), updatedAt: new Date(), ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.$queryRaw.mockResolvedValue([{ id: GOAL }]);
  db.savingsGoal.findFirst.mockResolvedValue(goalRow());
  db.savingsGoal.findUnique.mockResolvedValue(goalRow());
  db.savingsGoalContribution.findMany.mockResolvedValue([]);
  db.investmentPosition.findMany.mockResolvedValue([]);
  db.account.findFirst.mockResolvedValue({ id: ACC });
});

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

/** The code, the status (the one it always had, and the catalog's) and the unchanged English sentence. */
function expectRefusal(error: Record<string, unknown>, code: string, status: number, message: string | RegExp) {
  expect(error.code).toBe(code);
  expect(error.statusCode).toBe(status);
  expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status).toBe(status);
  if (typeof message === 'string') expect(error.message).toBe(message);
  else expect(error.message).toMatch(message);
}

const plan = { kind: 'RESERVE' as const, accountId: ACC, monthlyContribution: null, contributionDay: null, dueMonth: null };
const sync = (run: () => void) => refusal(async () => run());

describe('the plan of a goal (create and edit)', () => {
  it('a provision without the month it is due', async () => {
    expectRefusal(await sync(() => assertPlanConsistent({ ...plan, kind: 'PROVISION', contributionDay: 5 })), 'GOAL_PROVISION_NEEDS_DUE_MONTH', 400,
      'A provision needs the month it is due (dueMonth)');
  });
  it('a provision without the account', async () => {
    expectRefusal(await sync(() => assertPlanConsistent({ ...plan, kind: 'PROVISION', dueMonth: '2027-03', accountId: null, contributionDay: 5 })),
      'GOAL_NO_ACCOUNT', 400, 'A provision needs the account the money is kept in');
  });
  it('a provision without the day of the contribution', async () => {
    expectRefusal(await sync(() => assertPlanConsistent({ ...plan, kind: 'PROVISION', dueMonth: '2027-03' })), 'GOAL_NEEDS_CONTRIBUTION_DAY', 400,
      'A provision needs the day of the month to put money aside (contributionDay)');
  });
  it('a due month on a reserve', async () => {
    expectRefusal(await sync(() => assertPlanConsistent({ ...plan, dueMonth: '2027-03' })), 'GOAL_DUE_MONTH_ONLY_PROVISION', 400,
      'dueMonth is only for provisions');
  });
  it('a monthly contribution without the account', async () => {
    expectRefusal(await sync(() => assertPlanConsistent({ ...plan, accountId: null, monthlyContribution: 50, contributionDay: 5 })),
      'GOAL_NO_ACCOUNT', 400, 'A monthly contribution needs the account the money is kept in');
  });
  it('a monthly contribution without the day', async () => {
    expectRefusal(await sync(() => assertPlanConsistent({ ...plan, monthlyContribution: 50 })), 'GOAL_NEEDS_CONTRIBUTION_DAY', 400,
      'A monthly contribution needs the day of the month (contributionDay)');
  });
  it('create without the household', async () => {
    expectRefusal(await refusal(() => createSavingsGoal({ name: 'Meta Teste', targetAmount: 100, currentAmount: 0 } as never)), 'REQUEST_INCOMPLETE', 400,
      'householdId is required');
  });
  it('create with more kept than the target', async () => {
    expectRefusal(await refusal(() => createSavingsGoal({ householdId: HH, name: 'Meta Teste', targetAmount: 100, currentAmount: 120 } as never)),
      'GOAL_CURRENT_OVER_TARGET', 400, 'Current amount cannot exceed target amount');
  });
  it('edit to a target below what is kept', async () => {
    expectRefusal(await refusal(() => updateSavingsGoal(GOAL, { targetAmount: 50 } as never)), 'GOAL_CURRENT_OVER_TARGET', 400,
      'Current amount cannot exceed target amount');
  });
  it('edit the kept amount of a goal worth its positions', async () => {
    db.investmentPosition.findMany.mockResolvedValue([{ savingsGoalId: GOAL }]);
    expectRefusal(await refusal(() => updateSavingsGoal(GOAL, { currentAmount: 10 } as never)), 'GOAL_HELD_IN_POSITIONS', 400,
      /takes its value from the investment positions/);
  });
});

describe('putting money in a goal ("guardar agora")', () => {
  it('above what is missing: the maximum goes in params.max, the sentence is the same', async () => {
    const error = await refusal(() => contribute({ goalId: GOAL, householdId: HH, amount: 30, today: TODAY }));
    expectRefusal(error, 'GOAL_CONTRIBUTION_EXCEEDS_TARGET', 400, 'This amount would exceed the target. Maximum allowed: 23.75');
    expect(error.params).toEqual({ max: 23.75 });
  });
  it('the goal has no account', async () => {
    db.savingsGoal.findFirst.mockResolvedValue(goalRow({ accountId: null }));
    expectRefusal(await refusal(() => contribute({ goalId: GOAL, householdId: HH, amount: 5, today: TODAY })), 'GOAL_NO_ACCOUNT', 400,
      'Link the goal to an account before putting money in it');
  });
  it('the month already has a contribution (409, the screen asks and sends again)', async () => {
    db.savingsGoalContribution.findMany.mockResolvedValue([{ amount: dec(5) }]);
    expectRefusal(await refusal(() => contribute({ goalId: GOAL, householdId: HH, amount: 5, today: TODAY })), 'GOAL_CONTRIBUTION_DUPLICATE', 409,
      'This goal already has a contribution in this month; confirm to add another');
  });
  it('nothing planned for the month and no amount sent', async () => {
    expectRefusal(await refusal(() => contribute({ goalId: GOAL, householdId: HH, today: TODAY })), 'GOAL_NOTHING_PLANNED', 400,
      'Nothing planned for this month: inform the amount');
  });
  it('an invalid date', async () => {
    expectRefusal(await refusal(() => contribute({ goalId: GOAL, householdId: HH, amount: 5, date: '2026-13-45', today: TODAY })),
      'GOAL_CONTRIBUTION_DATE_INVALID', 400, 'Invalid date');
  });
  it('more than two decimal places', async () => {
    expectRefusal(await refusal(() => contribute({ goalId: GOAL, householdId: HH, amount: 1.005, today: TODAY })), 'AMOUNT_TOO_MANY_DECIMALS', 400,
      'Amount must have at most two decimal places');
  });
  it('a goal worth its positions takes no contribution', async () => {
    db.investmentPosition.findMany.mockResolvedValue([{ savingsGoalId: GOAL }]);
    expectRefusal(await refusal(() => contribute({ goalId: GOAL, householdId: HH, amount: 5, today: TODAY })), 'GOAL_HELD_IN_POSITIONS', 400,
      'This goal takes its value from the investment positions linked to it: it cannot receive contributions or have its current amount edited by hand');
  });
  it('the old "add" route: above what is missing, with params.max', async () => {
    const error = await refusal(() => addToSavingsGoal(GOAL, HH, { amount: 30 }));
    expectRefusal(error, 'GOAL_CONTRIBUTION_EXCEEDS_TARGET', 400, 'Adding this amount would exceed the target. Maximum allowed: 23.75');
    expect(error.params).toEqual({ max: 23.75 });
  });
  it('params.max is the exact cents even when the subtraction is not', async () => {
    db.savingsGoal.findFirst.mockResolvedValue(goalRow({ targetAmount: dec(0.3), currentAmount: dec(0.1) }));
    const error = await refusal(() => addToSavingsGoal(GOAL, HH, { amount: 1 }));
    expect(error.code).toBe('GOAL_CONTRIBUTION_EXCEEDS_TARGET');
    expect(error.params).toEqual({ max: 0.2 });
  });
});

describe('through the route', () => {
  it('POST /savings-goals/:id/contributions answers 400 with the code, the same sentence and params.max', async () => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(savingsGoalRoutes, { prefix: '/savings-goals' });
    const res = await app.inject({ method: 'POST', url: `/savings-goals/${GOAL}/contributions`, payload: { amount: 30, date: '2026-11-12' } });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      success: false,
      error: { code: 'GOAL_CONTRIBUTION_EXCEEDS_TARGET', message: 'This amount would exceed the target. Maximum allowed: 23.75', params: { max: 23.75 } },
    });
  });
});
