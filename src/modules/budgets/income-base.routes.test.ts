import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { InsufficientRoleError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { budgetRoutes } from './budgets.routes.js';
import * as incomeBase from './income-base.service.js';
import * as budgets from './budgets.service.js';

// P27 L6: the income base routes keep the scope and the permission of the budget routes (member reads, editor writes),
// validate the body, and answer the fields the screen needs. Invented data only.
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(async () => '11111111-1111-4111-8111-111111111111'),
}));
vi.mock('./income-base.service.js', () => ({ getIncomeBase: vi.fn(), setIncomeBase: vi.fn(), deleteIncomeBase: vi.fn() }));
vi.mock('./budgets.service.js', () => ({ createBudget: vi.fn(), getBudget: vi.fn(), listBudgets: vi.fn(), updateBudget: vi.fn(), deleteBudget: vi.fn(), getBudgetSummary: vi.fn() }));

const HH = '11111111-1111-4111-8111-111111111111';
const AUTH = { authorization: 'Bearer test' };
const view = {
  month: '2026-12',
  effective: 5000,
  source: 'manual' as const,
  automatic: { amount: 5200, salary: 4490, benefits: [{ name: 'Vale teste', amount: 710, source: 'received' as const }] },
  manual: { amount: 5000 },
  current: { amount: 5000, since: '2026-12' },
  suggestion: { amount: 5200 },
  differs: false as const,
  history: [{ month: '2026-12', amount: 5000 }],
};

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(budgetRoutes, { prefix: '/budgets' });
  await app.ready();
});
afterAll(() => app.close());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(incomeBase.getIncomeBase).mockResolvedValue(view);
  vi.mocked(incomeBase.setIncomeBase).mockResolvedValue(view);
  vi.mocked(incomeBase.deleteIncomeBase).mockResolvedValue(view);
});

describe('GET /budgets/income-base', () => {
  it('needs a login, checks membership and answers the effective base, its source, the automatic and the manual one', async () => {
    expect((await app.inject({ method: 'GET', url: '/budgets/income-base' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: `/budgets/income-base?householdId=${HH}&month=2026-12`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: view });
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(incomeBase.getIncomeBase).toHaveBeenCalledWith(HH, '2026-12');
  });

  it('refuses a malformed month', async () => {
    expect((await app.inject({ method: 'GET', url: '/budgets/income-base?month=2026-13', headers: AUTH })).statusCode).toBe(400);
  });
});

describe('PUT /budgets/income-base', () => {
  it('needs an editor and saves the amount for that month only', async () => {
    const res = await app.inject({ method: 'PUT', url: '/budgets/income-base', headers: AUTH, payload: { householdId: HH, amount: 5000, month: '2026-12' } });
    expect(res.statusCode).toBe(200);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(incomeBase.setIncomeBase).toHaveBeenCalledWith(HH, expect.objectContaining({ amount: 5000, month: '2026-12' }));
  });

  it('a viewer is refused and nothing is saved', async () => {
    vi.mocked(requireEditor).mockRejectedValueOnce(new InsufficientRoleError('EDITOR'));
    const res = await app.inject({ method: 'PUT', url: '/budgets/income-base', headers: AUTH, payload: { householdId: HH, amount: 5000 } });
    expect(res.statusCode).toBe(403);
    expect(incomeBase.setIncomeBase).not.toHaveBeenCalled();
  });

  it('refuses zero, a negative amount and a missing amount', async () => {
    for (const payload of [{ amount: 0 }, { amount: -5 }, {}]) {
      expect((await app.inject({ method: 'PUT', url: '/budgets/income-base', headers: AUTH, payload })).statusCode).toBe(400);
    }
    expect(incomeBase.setIncomeBase).not.toHaveBeenCalled();
  });
});

describe('DELETE /budgets/income-base', () => {
  it('needs an editor and removes the hand value of that month, answering the view', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/budgets/income-base?householdId=${HH}&month=2026-12`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: view });
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(incomeBase.deleteIncomeBase).toHaveBeenCalledWith(HH, '2026-12');
  });

  it('needs a login, a month, and a viewer is refused without deleting anything', async () => {
    expect((await app.inject({ method: 'DELETE', url: `/budgets/income-base?month=2026-12` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'DELETE', url: `/budgets/income-base?householdId=${HH}`, headers: AUTH })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/budgets/income-base?householdId=${HH}&month=2026-13`, headers: AUTH })).statusCode).toBe(400);
    vi.mocked(requireEditor).mockRejectedValueOnce(new InsufficientRoleError('EDITOR'));
    expect((await app.inject({ method: 'DELETE', url: `/budgets/income-base?householdId=${HH}&month=2026-12`, headers: AUTH })).statusCode).toBe(403);
    expect(incomeBase.deleteIncomeBase).not.toHaveBeenCalled();
  });
});

describe('POST /budgets and PATCH /budgets/:id with a percentage', () => {
  const body = { householdId: HH, categoryName: 'GROCERIES', month: '2026-12-01', type: 'EXPENSE' };
  const created = { id: 'b-1', householdId: HH, categoryName: 'GROCERIES', monthlyLimit: 625, limitForm: 'share', incomeSharePercent: 12.5 };

  it('accepts a percentage alone and answers the ceiling with the form in force', async () => {
    vi.mocked(budgets.createBudget).mockResolvedValue(created as never);
    const res = await app.inject({ method: 'POST', url: '/budgets', headers: AUTH, payload: { ...body, incomeSharePercent: 12.5 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toMatchObject({ monthlyLimit: 625, limitForm: 'share', incomeSharePercent: 12.5 });
  });

  it('both together, neither, 0% and more than 100% are a 400', async () => {
    for (const extra of [{ monthlyLimit: 300, incomeSharePercent: 12.5 }, {}, { incomeSharePercent: 0 }, { incomeSharePercent: 101 }]) {
      const res = await app.inject({ method: 'POST', url: '/budgets', headers: AUTH, payload: { ...body, ...extra } });
      expect(res.statusCode).toBe(400);
    }
    expect(budgets.createBudget).not.toHaveBeenCalled();
  });

  it('the update refuses both together too', async () => {
    vi.mocked(budgets.getBudget).mockResolvedValue({ householdId: HH } as never);
    const res = await app.inject({ method: 'PATCH', url: '/budgets/22222222-2222-4222-8222-222222222222', headers: AUTH, payload: { monthlyLimit: 300, incomeSharePercent: 12.5 } });
    expect(res.statusCode).toBe(400);
    expect(budgets.updateBudget).not.toHaveBeenCalled();
  });
});

describe('the month of the budget reads (item 2)', () => {
  it('GET /budgets and GET /budgets/:id pass ?month= on, and a bad month is a 400', async () => {
    vi.mocked(budgets.listBudgets).mockResolvedValue([]);
    vi.mocked(budgets.getBudget).mockResolvedValue({ householdId: HH } as never);
    expect((await app.inject({ method: 'GET', url: `/budgets?householdId=${HH}&month=2026-11`, headers: AUTH })).statusCode).toBe(200);
    expect(budgets.listBudgets).toHaveBeenCalledWith(expect.objectContaining({ householdId: HH, month: '2026-11' }));
    expect((await app.inject({ method: 'GET', url: '/budgets/22222222-2222-4222-8222-222222222222?month=2026-11', headers: AUTH })).statusCode).toBe(200);
    expect(budgets.getBudget).toHaveBeenCalledWith('22222222-2222-4222-8222-222222222222', '2026-11');
    expect((await app.inject({ method: 'GET', url: '/budgets?month=1999-01', headers: AUTH })).statusCode).toBe(400);
  });
});
