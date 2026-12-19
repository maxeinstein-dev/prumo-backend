import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError, NotFoundError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireEditor } from '../../shared/middleware/authorization.middleware.js';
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
  deleteInstallmentSeries: vi.fn(),
}));

// Invented data only.
const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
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
  vi.mocked(ensurePersonalHousehold).mockResolvedValue(HH);
  vi.mocked(transactionsService.deleteInstallmentSeries).mockResolvedValue({ installmentId: SERIES, deletedIds: ['a', 'b'], deletedRefundIds: [] });
});

const del = (query = '', headers: Record<string, string> = AUTH) =>
  app.inject({ method: 'DELETE', url: `/transactions/installments/${encodeURIComponent(SERIES)}${query}`, headers });
const withHousehold = (household: string, extra = '') => `?householdId=${household}${extra}`;

describe('DELETE /transactions/installments/:installmentId', () => {
  it('401 without credentials, before anything is read', async () => {
    expect((await del('', {})).statusCode).toBe(401);
    expect(transactionsService.deleteInstallmentSeries).not.toHaveBeenCalled();
  });

  it('deletes the whole series for an editor of its household and answers the deleted ids', async () => {
    const res = await del(withHousehold(HH));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { installmentId: SERIES, deletedIds: ['a', 'b'], deletedRefundIds: [] } });
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenCalledWith(SERIES, HH, { fromNumber: undefined, refunds: 'ask' });
  });

  it('passes fromNumber to delete from that installment on', async () => {
    const res = await del(withHousehold(HH, '&fromNumber=2'));
    expect(res.statusCode).toBe(200);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenCalledWith(SERIES, HH, { fromNumber: 2, refunds: 'ask' });
  });

  it('P48 03: passes the choice about the linked refunds (delete|keep); anything else is 400', async () => {
    expect((await del(withHousehold(HH, '&refunds=keep'))).statusCode).toBe(200);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenLastCalledWith(SERIES, HH, { fromNumber: undefined, refunds: 'keep' });
    expect((await del(withHousehold(HH, '&fromNumber=2&refunds=delete'))).statusCode).toBe(200);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenLastCalledWith(SERIES, HH, { fromNumber: 2, refunds: 'delete' });
    expect((await del(withHousehold(HH, '&refunds=sim'))).statusCode).toBe(400);
  });

  it('400 for a fromNumber that is not a positive integer', async () => {
    for (const query of ['0', '-1', 'abc', 'one-and-a-half'].map((n) => withHousehold(HH, `&fromNumber=${n}`))) {
      expect((await del(query)).statusCode, query).toBe(400);
    }
    expect(transactionsService.deleteInstallmentSeries).not.toHaveBeenCalled();
  });

  it('without householdId it works on the personal household of the caller', async () => {
    await del();
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(transactionsService.deleteInstallmentSeries).toHaveBeenCalledWith(SERIES, HH, { fromNumber: undefined, refunds: 'ask' });
  });

  it('403 for a household where the caller is not an editor, and the series is never touched', async () => {
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError('no access'));
    expect((await del(withHousehold(HH_B))).statusCode).toBe(403);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH_B);
    expect(transactionsService.deleteInstallmentSeries).not.toHaveBeenCalled();
  });

  it('404 when the household has no such series', async () => {
    vi.mocked(transactionsService.deleteInstallmentSeries).mockRejectedValueOnce(new NotFoundError('Installments'));
    expect((await del(withHousehold(HH))).statusCode).toBe(404);
  });

  it('400 for a householdId that is not a uuid', async () => {
    expect((await del('?householdId=abc')).statusCode).toBe(400);
  });
});
