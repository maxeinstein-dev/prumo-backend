import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { requireEditor } from '../../shared/middleware/authorization.middleware.js';
import { transactionRoutes } from './transactions.routes.js';
import * as transactionsService from './transactions.service.js';
import * as replanService from './installment-replan.service.js';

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
  getUserByFirebaseUid: vi.fn(),
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: {} }));
vi.mock('./transactions.service.js', () => ({ getTransaction: vi.fn() }));
vi.mock('./installment-replan.service.js', () => ({ replanInstallments: vi.fn() }));

// Invented data only.
const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TX = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AUTH = { authorization: 'Bearer test' };
const PLAN = { transactionId: TX, preview: true, installments: 3, installmentId: null, total: 300, rows: [], paidInvoices: [], transactionIds: [] };

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(transactionRoutes, { prefix: '/transactions' });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireEditor).mockResolvedValue({} as never);
  vi.mocked(transactionsService.getTransaction).mockResolvedValue({ id: TX, householdId: HH } as never);
  vi.mocked(replanService.replanInstallments).mockResolvedValue(PLAN as never);
});

const put = (body: unknown, headers: Record<string, string> = AUTH) =>
  app.inject({ method: 'PUT', url: `/transactions/${TX}/installment-plan`, headers, payload: body as never });

describe('PUT /transactions/:transactionId/installment-plan (P48 04)', () => {
  it('401 without credentials, before anything is read', async () => {
    expect((await put({ installments: 3 }, {})).statusCode).toBe(401);
    expect(replanService.replanInstallments).not.toHaveBeenCalled();
  });

  it('an editor of the household of the row gets the plan', async () => {
    const res = await put({ installments: 3, preview: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: PLAN });
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(replanService.replanInstallments).toHaveBeenCalledWith(TX, HH, { installments: 3, preview: true });
  });

  it('without preview it saves (preview false)', async () => {
    await put({ installments: 2 });
    expect(replanService.replanInstallments).toHaveBeenCalledWith(TX, HH, { installments: 2, preview: false });
  });

  it('P48 05: 1 installment (back to "in cash") reaches the service', async () => {
    expect((await put({ installments: 1 })).statusCode).toBe(200);
    expect(replanService.replanInstallments).toHaveBeenCalledWith(TX, HH, { installments: 1, preview: false });
  });

  it('P48 06: acknowledgePaidInvoices reaches the service only when sent; not a boolean is a 400', async () => {
    expect((await put({ installments: 3, acknowledgePaidInvoices: true })).statusCode).toBe(200);
    expect(replanService.replanInstallments).toHaveBeenCalledWith(TX, HH, { installments: 3, preview: false, acknowledgePaidInvoices: true });
    expect((await put({ installments: 3, acknowledgePaidInvoices: 'yes' })).statusCode).toBe(400);
    expect(replanService.replanInstallments).toHaveBeenCalledTimes(1);
  });

  it('P50 14: installmentAmountCents and acknowledgeTotalChange reach the service; not a positive integer is a 400', async () => {
    expect((await put({ installments: 2, installmentAmountCents: 2900, acknowledgeTotalChange: true })).statusCode).toBe(200);
    expect(replanService.replanInstallments).toHaveBeenCalledWith(TX, HH, { installments: 2, preview: false, installmentAmountCents: 2900, acknowledgeTotalChange: true });
    for (const installmentAmountCents of [0, -1, 34.5, '2900']) {
      expect((await put({ installments: 2, installmentAmountCents })).statusCode, String(installmentAmountCents)).toBe(400);
    }
    expect(replanService.replanInstallments).toHaveBeenCalledTimes(1);
  });

  it('400 for a number of installments outside 1..120 or not an integer', async () => {
    for (const installments of [0, 121, 2.5, '3x']) {
      expect((await put({ installments })).statusCode, String(installments)).toBe(400);
    }
    expect(replanService.replanInstallments).not.toHaveBeenCalled();
  });

  it('a viewer is refused (403) and nothing is replanned', async () => {
    vi.mocked(requireEditor).mockRejectedValue(new ForbiddenError('Editor role required'));
    expect((await put({ installments: 3 })).statusCode).toBe(403);
    expect(replanService.replanInstallments).not.toHaveBeenCalled();
  });
});
