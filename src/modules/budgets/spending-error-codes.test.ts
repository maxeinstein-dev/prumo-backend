import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';

/**
 * P49 ticket 13: every refusal of the spending ceilings (budgets), the spending groups and the "essential" mark of a
 * category carries its own code, with the same English sentence and the same status as before. A value the sentence
 * names goes in `params`. No database: the rows are fakes held in `state`. Invented data only. The review and the cash
 * flow have theirs next to their own tests (review.service.test.ts, cash-flow.loader.test.ts).
 */
type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  groups: [] as Array<{ id: string; name: string }>,
  customCategory: null as { id: string; type: string } | null,
  budget: null as Record<string, unknown> | null,
  createFails: null as unknown,
}));

vi.mock('../../shared/db/prisma.js', () => {
  const categoryGroup = {
    findMany: vi.fn(async () => state.groups),
    findFirst: vi.fn(async (args: { where: { id: string } }) => state.groups.find((g) => g.id === args.where.id) ?? null),
    aggregate: vi.fn(async () => ({ _max: { sortOrder: 2 } })),
    create: vi.fn(async (args: { data: Row }) => {
      if (state.createFails) throw state.createFails;
      return { id: 'grupo-novo', ...args.data };
    }),
    update: vi.fn(async () => {
      if (state.createFails) throw state.createFails;
      return {};
    }),
  };
  const db = {
    household: { findUnique: vi.fn(async () => ({ categoryGroupsSeededAt: new Date('2026-01-01T00:00:00Z') })) },
    categoryGroup,
    categoryGroupAssignment: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    category: { findFirst: vi.fn(async () => state.customCategory) },
    categoryEssential: { createMany: vi.fn(async () => ({ count: 1 })), deleteMany: vi.fn(async () => ({ count: 1 })) },
    budget: { findFirst: vi.fn(async () => state.budget), findUnique: vi.fn(async () => state.budget), create: vi.fn(), update: vi.fn() },
    $queryRaw: vi.fn(async () => (state.customCategory ? [state.customCategory] : [])),
    $executeRaw: vi.fn(async () => 1),
  };
  return { prisma: { ...db, $transaction: async (run: (tx: typeof db) => unknown) => run(db) } };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(async () => ({})),
  requireEditor: vi.fn(async () => ({})),
  ensurePersonalHousehold: vi.fn(async () => HOUSEHOLD),
}));

const budgets = await import('./budgets.service.js');
const groups = await import('../category-groups/category-groups.service.js');
const { setEssential } = await import('../categories/categories.essential.service.js');
const { categoryGroupRoutes } = await import('../category-groups/category-groups.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HOUSEHOLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CUSTOM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BUDGET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const local = (y: number, m: number) => new Date(y, m - 1, 1);
const newBudget = (patch: Row = {}) => ({ householdId: HOUSEHOLD, categoryName: 'FOOD', monthlyLimit: 321.45, month: local(2026, 11), type: 'EXPENSE', ...patch });
const p2002 = () => new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'teste' });

beforeEach(() => {
  state.groups = [{ id: GROUP, name: 'Lazer Exemplo' }];
  state.customCategory = null;
  state.budget = null;
  state.createFails = null;
});

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

type Case = [label: string, code: string, status: number, message: string, run: () => unknown, params?: Record<string, unknown>];
const TAKEN = 'A group with this name already exists';
const cases: Case[] = [
  // budgets.service.ts: a new ceiling
  ['new ceiling: no household', 'REQUEST_INCOMPLETE', 400, 'householdId is required', () => budgets.createBudget(newBudget({ householdId: undefined }) as never)],
  ['new ceiling: both the amount and the percentage', 'BUDGET_AMOUNT_OR_PERCENT', 400, 'Send the monthly limit or the income share, exactly one of them', () =>
    budgets.createBudget(newBudget({ incomeSharePercent: 12 }) as never)],
  ['new ceiling: neither the amount nor the percentage', 'BUDGET_AMOUNT_OR_PERCENT', 400, 'Send the monthly limit or the income share, exactly one of them', () =>
    budgets.createBudget(newBudget({ monthlyLimit: undefined }) as never)],
  ['new ceiling: a custom category of the other type', 'BUDGET_CATEGORY_WRONG_TYPE', 400, 'Category does not match budget type (EXPENSE)', () => {
    state.customCategory = { id: CUSTOM, type: 'INCOME' };
    return budgets.createBudget(newBudget({ categoryName: `CUSTOM:${CUSTOM}` }) as never);
  }, { type: 'EXPENSE' }],
  ['new ceiling: a system category of the other type', 'BUDGET_CATEGORY_WRONG_TYPE', 400, 'Category SALARY does not match budget type (EXPENSE)', () =>
    budgets.createBudget(newBudget({ categoryName: 'SALARY' }) as never), { type: 'EXPENSE' }],
  ['new ceiling: the category already has one in the month', 'BUDGET_EXISTS', 400, 'Budget already exists for this category and month', () => {
    state.budget = { id: BUDGET };
    return budgets.createBudget(newBudget() as never);
  }],
  // budgets.service.ts: editing a ceiling
  ['edit: own share on an income ceiling', 'BUDGET_OWN_SHARE_ONLY_EXPENSE', 400, 'Only an expense budget can be measured by the own share', () => {
    state.budget = { id: BUDGET, type: 'INCOME', measure: 'WHOLE' };
    return budgets.updateBudget(BUDGET, { measure: 'OWN_SHARE' } as never);
  }],
  ['edit: the last month before the first', 'BUDGET_END_BEFORE_START', 400, 'The end month cannot be before the first month of the budget', () => {
    state.budget = { id: BUDGET, month: new Date(Date.UTC(2026, 10, 1)) };
    return budgets.updateBudget(BUDGET, { endMonth: local(2026, 9) } as never);
  }],
  // category-groups.service.ts
  ['group: the reserved name Outros', 'CATEGORY_GROUP_NAME_RESERVED', 400, '"Outros" is the group of the categories without a group', () =>
    groups.createGroup(HOUSEHOLD, { name: ' outros ' })],
  ['group: a name another group has', 'CATEGORY_GROUP_NAME_TAKEN', 409, TAKEN, () => groups.createGroup(HOUSEHOLD, { name: 'LAZER exemplo' })],
  ['group: the same name created at the same time', 'CATEGORY_GROUP_NAME_TAKEN', 409, TAKEN, () => {
    state.createFails = p2002();
    return groups.createGroup(HOUSEHOLD, { name: 'Pets Exemplo' });
  }],
  ['group: renamed at the same time to a name taken', 'CATEGORY_GROUP_NAME_TAKEN', 409, TAKEN, () => {
    state.createFails = p2002();
    return groups.updateGroup(GROUP, HOUSEHOLD, { name: 'Pets Exemplo' });
  }],
  ['group: an income category', 'CATEGORY_GROUP_ONLY_EXPENSE', 400, 'Only expense categories of the household can be grouped', () =>
    groups.assignCategory(HOUSEHOLD, 'SALARY', GROUP)],
  // categories.essential.service.ts
  ['essential: an income category', 'CATEGORY_ESSENTIAL_ONLY_EXPENSE', 400, 'Only expense categories of the household can be marked essential', () =>
    setEssential(HOUSEHOLD, 'SALARY', true)],
  ['essential: a custom income category', 'CATEGORY_ESSENTIAL_ONLY_EXPENSE', 400, 'Only expense categories of the household can be marked essential', () => {
    state.customCategory = { id: CUSTOM, type: 'INCOME' };
    return setEssential(HOUSEHOLD, `CUSTOM:${CUSTOM}`, true);
  }],
];

describe('P49 ticket 13: the refusals of ceilings, spending groups and essential categories carry their own code', () => {
  it.each(cases)('%s: %s', async (_label, code, status, message, run, params) => {
    const error = await refusal(run);
    expect(error).toMatchObject({ code, statusCode: status, message });
    expect(error.params).toEqual(params);
    // the status is the one of the catalog, which keeps the status the refusal always had
    expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status).toBe(status);
  });
});

describe('P49 ticket 13: through the route, the answer carries the code', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(categoryGroupRoutes, { prefix: '/category-groups' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('a new group with the name of another answers 409 CATEGORY_GROUP_NAME_TAKEN with the same sentence', async () => {
    const res = await app.inject({ method: 'POST', url: '/category-groups', headers: { authorization: 'Bearer teste' }, payload: { householdId: HOUSEHOLD, name: 'Lazer Exemplo' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ success: false, error: { code: 'CATEGORY_GROUP_NAME_TAKEN', message: TAKEN } });
  });
});
