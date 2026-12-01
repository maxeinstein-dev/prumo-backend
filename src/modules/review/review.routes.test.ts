import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { reviewRoutes } from './review.routes.js';
import * as service from './review.service.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
}));
vi.mock('./review.service.js', () => ({ getReview: vi.fn() }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: { marker: 'prisma' } }));

const HH = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const AUTH = { authorization: 'Bearer test' };

const m = {
  member: vi.mocked(requireHouseholdMember),
  personal: vi.mocked(ensurePersonalHousehold),
  review: vi.mocked(service.getReview),
};

describe('GET /review', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(reviewRoutes, { prefix: '/review' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    m.member.mockResolvedValue({} as never);
    m.personal.mockResolvedValue(HH);
    m.review.mockResolvedValue({ month: '2026-11', partial: false, suggestions: [], totals: { yearlyCents: 0, oneOffCents: 0 } });
  });

  const get = (query = '', headers: Record<string, string> = AUTH) => app.inject({ method: 'GET', url: `/review${query}`, headers });

  it('401 without credentials, before anything is read', async () => {
    expect((await get('', {})).statusCode).toBe(401);
    expect(m.review).not.toHaveBeenCalled();
  });

  it('uses the personal household when none is given, and checks membership', async () => {
    const res = await get('?month=2026-11');
    expect(res.statusCode).toBe(200);
    expect(m.member).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.review).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: '2026-11' });
    expect(res.json()).toEqual({ success: true, data: { month: '2026-11', partial: false, suggestions: [], totals: { yearlyCents: 0, oneOffCents: 0 } } });
  });

  it('someone outside the household gets 403 and nothing is read', async () => {
    m.member.mockRejectedValueOnce(new ForbiddenError());
    expect((await get(`?householdId=${OTHER}`)).statusCode).toBe(403);
    expect(m.review).not.toHaveBeenCalled();
  });

  it('a malformed month is 400', async () => {
    expect((await get('?month=2026-13')).statusCode).toBe(400);
    expect((await get('?month=nov')).statusCode).toBe(400);
    expect(m.review).not.toHaveBeenCalled();
  });

  it('without a month the service picks the current one', async () => {
    await get(`?householdId=${HH}`);
    expect(m.review).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: undefined });
  });
});
