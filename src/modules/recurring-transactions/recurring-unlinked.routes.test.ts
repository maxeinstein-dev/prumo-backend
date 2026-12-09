import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { InsufficientRoleError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { listUnlinkedEquivalents } from './recurring-equivalent.js';
import { recurringTransactionRoutes } from './recurring-transactions.routes.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
}));
vi.mock('./recurring-detect.service.js', () => ({ detectRecurringTransactions: vi.fn(), applyDetectedRecurrences: vi.fn() }));
vi.mock('./recurring-transactions.service.js', () => ({ getRecurringTransaction: vi.fn() }));
vi.mock('./recurring-equivalent.js', () => ({ listUnlinkedEquivalents: vi.fn() }));

const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AUTH = { authorization: 'Bearer test' };

describe('GET /recurring-transactions/unlinked-equivalents (P34 L1, read-only)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(recurringTransactionRoutes, { prefix: '/recurring-transactions' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireHouseholdMember).mockResolvedValue({} as never);
    vi.mocked(listUnlinkedEquivalents).mockResolvedValue([{ recurringId: 'r1', month: '2026-12', transactionId: 't1', differentAccount: false }] as never);
  });
  const get = (headers: Record<string, string> = AUTH, qs = `?householdId=${HH}`) =>
    app.inject({ method: 'GET', url: `/recurring-transactions/unlinked-equivalents${qs}`, headers });

  it('answers 401 without credentials', async () => {
    expect((await get({})).json()).toMatchObject({ success: false });
    expect(listUnlinkedEquivalents).not.toHaveBeenCalled();
  });

  it('is not taken for a recurrence id, needs membership and answers the list in the envelope', async () => {
    const res = await get();
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(listUnlinkedEquivalents).toHaveBeenCalledWith(HH);
    expect(res.json()).toEqual({ success: true, data: [{ recurringId: 'r1', month: '2026-12', transactionId: 't1', differentAccount: false }] });
  });

  it('refuses a user who is not a member, listing nothing', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValue(new InsufficientRoleError('VIEWER'));
    expect((await get()).json()).toMatchObject({ success: false });
    expect(listUnlinkedEquivalents).not.toHaveBeenCalled();
  });
});
