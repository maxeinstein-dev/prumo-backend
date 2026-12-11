import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { errorHandler } from '../../shared/errors/error-handler.js';
import { transactionRoutes } from './transactions.routes.js';
import * as transactionsService from './transactions.service.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(async () => ({})),
  ensurePersonalHousehold: vi.fn(async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  getUserByFirebaseUid: vi.fn(),
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: {} }));

// P32 L2b: allocating balance to a card limit (and undoing it) left the app; no allocation is stored in production.
const BODY = {
  accountId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  creditCardId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  amount: 10,
  date: '2026-12-01',
};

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

describe('allocation routes are gone', () => {
  it.each(['/transactions/allocations', '/transactions/deallocations'])('POST %s answers 404', async (url) => {
    const res = await app.inject({ method: 'POST', url, payload: BODY, headers: { authorization: 'Bearer test' } });
    expect(res.statusCode).toBe(404);
  });

  it('the service no longer exports the allocation writers', () => {
    expect('createAllocation' in transactionsService).toBe(false);
    expect('createDeallocation' in transactionsService).toBe(false);
  });

  it('POST /transactions refuses type ALLOCATION with 400 and a clear message', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/transactions',
      payload: { type: 'ALLOCATION', accountId: BODY.accountId, relatedEntityId: BODY.creditCardId, amount: 10, date: BODY.date },
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('Allocation transactions can no longer be created');
  });

  it('PATCH /transactions/:id refuses type ALLOCATION with 400 and a clear message', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/transactions/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      payload: { type: 'ALLOCATION' },
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json())).toContain('Allocation transactions can no longer be created');
  });
});
