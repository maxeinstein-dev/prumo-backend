import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { checkIncomes, launchIncomes } from '../investments/income-check.js';
import { openFinanceRoutes } from './open-finance.routes.js';
import { PluggyError } from './pluggy.client.js';

/** Carteira L11: the routes of the income check. The logic is in income-check.test.ts. */
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: {} }));
vi.mock('../investments/investments.service.js', () => ({ listPositions: vi.fn(), loadAccount: vi.fn(), loadPosition: vi.fn(), createMovement: vi.fn() }));
vi.mock('../investments/income-check.js', () => ({ checkIncomes: vi.fn(), launchIncomes: vi.fn(), createIncomeMovement: vi.fn(() => async () => 'created') }));

const HH = '11111111-1111-4111-8111-111111111111';
const AUTH = { authorization: 'Bearer test' };

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(openFinanceRoutes, { prefix: '/open-finance' });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireHouseholdMember).mockResolvedValue({} as never);
  vi.mocked(requireEditor).mockResolvedValue({} as never);
  vi.mocked(ensurePersonalHousehold).mockResolvedValue(HH);
  vi.mocked(checkIncomes).mockResolvedValue({ windowDays: 90, accounts: [] });
  vi.mocked(launchIncomes).mockResolvedValue({ launched: [], skipped: [] });
});

describe('GET /open-finance/investments/income', () => {
  it('a member reads the income check of the household', async () => {
    const res = await app.inject({ method: 'GET', url: `/open-finance/investments/income?householdId=${HH}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { windowDays: 90, accounts: [] } });
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(checkIncomes).toHaveBeenCalledWith(expect.objectContaining({ householdId: HH, today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }));
  });

  it('refused keys answer 502, a stranger 403', async () => {
    vi.mocked(checkIncomes).mockRejectedValueOnce(new PluggyError('auth', 401));
    expect((await app.inject({ method: 'GET', url: `/open-finance/investments/income?householdId=${HH}`, headers: AUTH })).statusCode).toBe(502);
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError());
    expect((await app.inject({ method: 'GET', url: `/open-finance/investments/income?householdId=${HH}`, headers: AUTH })).statusCode).toBe(403);
  });
});

describe('POST /open-finance/investments/income/launch', () => {
  it('an editor launches the chosen transactions', async () => {
    vi.mocked(launchIncomes).mockResolvedValueOnce({ launched: [{ transactionId: 't1', positionId: 'p', label: 'QZXW11', date: '2026-11-13', amountCents: 368 }], skipped: [] });
    const res = await app.inject({ method: 'POST', url: `/open-finance/investments/income/launch?householdId=${HH}`, headers: AUTH, payload: { transactionIds: ['t1'] } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.launched).toHaveLength(1);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(launchIncomes).toHaveBeenCalledWith(expect.objectContaining({ householdId: HH, transactionIds: ['t1'], createIncome: expect.any(Function) }));
  });

  it('refuses an empty list, more than 50 ids, and a viewer', async () => {
    const empty = await app.inject({ method: 'POST', url: `/open-finance/investments/income/launch?householdId=${HH}`, headers: AUTH, payload: { transactionIds: [] } });
    expect(empty.statusCode).toBe(400);
    const many = await app.inject({ method: 'POST', url: `/open-finance/investments/income/launch?householdId=${HH}`, headers: AUTH, payload: { transactionIds: Array.from({ length: 51 }, (_, i) => `t${i}`) } });
    expect(many.statusCode).toBe(400);
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError());
    const viewer = await app.inject({ method: 'POST', url: `/open-finance/investments/income/launch?householdId=${HH}`, headers: AUTH, payload: { transactionIds: ['t1'] } });
    expect(viewer.statusCode).toBe(403);
    expect(launchIncomes).not.toHaveBeenCalled();
  });
});
