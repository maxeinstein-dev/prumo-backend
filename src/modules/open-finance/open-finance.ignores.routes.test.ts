import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireEditor } from '../../shared/middleware/authorization.middleware.js';
import { ignoreSeries, unignoreSeries } from './installment-ignores.js';
import { openFinanceRoutes } from './open-finance.routes.js';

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
const prismaMock = vi.hoisted(() => ({ account: { findFirst: vi.fn() } }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: prismaMock }));
vi.mock('../investments/investments.service.js', () => ({ listPositions: vi.fn(), loadAccount: vi.fn() }));
vi.mock('./installment-ignores.js', async (original) => ({
  ...(await original<typeof import('./installment-ignores.js')>()),
  ignoreSeries: vi.fn(),
  unignoreSeries: vi.fn(),
}));

// Invented ids and values only.
const HH = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IGNORE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AUTH = { authorization: 'Bearer test' };
const BODY = { accountId: CARD, description: 'Loja Teste - Shop.com', total: 18, amountCents: 38475 };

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
  vi.mocked(requireEditor).mockResolvedValue({} as never);
  vi.mocked(ensurePersonalHousehold).mockResolvedValue(HH);
  prismaMock.account.findFirst.mockResolvedValue({ id: CARD });
  vi.mocked(ignoreSeries).mockResolvedValue({ id: IGNORE });
  vi.mocked(unignoreSeries).mockResolvedValue(1);
});

describe('POST /open-finance/cards/installment-ignores', () => {
  it('an editor ignores a series of a card of the household', async () => {
    const res = await app.inject({ method: 'POST', url: `/open-finance/cards/installment-ignores?householdId=${HH}`, headers: AUTH, payload: BODY });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ success: true, data: { id: IGNORE } });
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(prismaMock.account.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: CARD, householdId: HH, type: 'CREDIT' } }));
    expect(ignoreSeries).toHaveBeenCalledWith(expect.anything(), { householdId: HH, ...BODY });
  });

  it('a card of another household is not found and nothing is saved', async () => {
    prismaMock.account.findFirst.mockResolvedValue(null);
    const res = await app.inject({ method: 'POST', url: `/open-finance/cards/installment-ignores?householdId=${HH}`, headers: AUTH, payload: BODY });
    expect(res.statusCode).toBe(404);
    expect(ignoreSeries).not.toHaveBeenCalled();
  });

  it('a viewer is refused and an invalid body is a 400', async () => {
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError());
    expect((await app.inject({ method: 'POST', url: `/open-finance/cards/installment-ignores?householdId=${HH}`, headers: AUTH, payload: BODY })).statusCode).toBe(403);
    const bad = await app.inject({ method: 'POST', url: `/open-finance/cards/installment-ignores?householdId=${HH}`, headers: AUTH, payload: { ...BODY, total: 0 } });
    expect(bad.statusCode).toBe(400);
    expect(ignoreSeries).not.toHaveBeenCalled();
  });
});

describe('DELETE /open-finance/cards/installment-ignores/:id', () => {
  it('an editor goes back to considering the series', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/open-finance/cards/installment-ignores/${IGNORE}?householdId=${HH}`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(unignoreSeries).toHaveBeenCalledWith(expect.anything(), { householdId: HH, id: IGNORE });
  });

  it('an id that is not of the household is a 404', async () => {
    vi.mocked(unignoreSeries).mockResolvedValue(0);
    const res = await app.inject({ method: 'DELETE', url: `/open-finance/cards/installment-ignores/${IGNORE}?householdId=${HH}`, headers: AUTH });
    expect(res.statusCode).toBe(404);
  });
});
