import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError, NotFoundError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { requireEditor } from '../../shared/middleware/authorization.middleware.js';
import { transactionRoutes } from './transactions.routes.js';
import * as transactionsService from './transactions.service.js';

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
vi.mock('./transactions.service.js', () => ({
  findInstallmentSeriesHousehold: vi.fn(),
  deleteInstallmentSeries: vi.fn(),
}));

// Invented data only.
const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SERIES = 'inst:cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AUTH = { authorization: 'Bearer test' };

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
  vi.mocked(transactionsService.findInstallmentSeriesHousehold).mockResolvedValue(HH);
  vi.mocked(transactionsService.deleteInstallmentSeries).mockResolvedValue({ installmentId: SERIES, deletedIds: ['a', 'b'] });
});

const del = (query = '', headers: Record<string, string> = AUTH) =>
  app.inject({ method: 'DELETE', url: `/transactions/installments/${encodeURIComponent(SERIES)}${query}`, headers });

describe('DELETE /transactions/installments/:installmentId', () => {
  it('401 without credentials, before anything is read', async () => {
    expect((await del('', {})).statusCode).toBe(401);
    expect(transactionsService.deleteInstallmentSeries).not.toHaveBeenCalled();
  });

  it('deletes the whole series for an editor of its household and answers the deleted ids', async () => {
    const res = await del();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { installmentId: SERIES, deletedIds: ['a', 'b'] } });
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenCalledWith(SERIES, HH, { fromNumber: undefined });
  });

  it('passes fromNumber to delete from that installment on', async () => {
    const res = await del('?fromNumber=2');
    expect(res.statusCode).toBe(200);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenCalledWith(SERIES, HH, { fromNumber: 2 });
  });

  it('400 for a fromNumber that is not a positive integer', async () => {
    for (const query of ['?fromNumber=0', '?fromNumber=-1', '?fromNumber=abc', '?fromNumber=one-and-a-half']) {
      expect((await del(query)).statusCode, query).toBe(400);
    }
    expect(transactionsService.deleteInstallmentSeries).not.toHaveBeenCalled();
  });

  it('404 for a series that does not exist, and 403 for a household where the caller is not an editor, deleting nothing', async () => {
    vi.mocked(transactionsService.findInstallmentSeriesHousehold).mockRejectedValueOnce(new NotFoundError('Installments'));
    expect((await del()).statusCode).toBe(404);
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError('no access'));
    expect((await del()).statusCode).toBe(403);
    expect(transactionsService.deleteInstallmentSeries).not.toHaveBeenCalled();
  });
});
