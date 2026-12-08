import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorHandler } from '../../shared/errors/error-handler.js';
import { updateUserPreferences } from './users.service.js';
import { userRoutes } from './users.routes.js';

// The frontend keeps the chosen language on the account through PUT /users/me/preferences (fase 5 do inglês); the
// API writes the notifications of that person in it. Invented ids only.
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => {},
  getAuthUser: () => ({ uid: 'u-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'u-1', email: 'user@example.com' })),
}));
vi.mock('./users.service.js', () => ({
  getUserById: vi.fn(),
  updateUserPreferences: vi.fn(async (_id: string, input: Record<string, unknown>) => ({ id: 'u-1', ...input })),
  getOrCreateReferralCode: vi.fn(),
  deleteUser: vi.fn(),
  resetUserData: vi.fn(),
}));
vi.mock('./referrals.service.js', () => ({ getReferralCount: vi.fn() }));

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(userRoutes, { prefix: '/users' });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => vi.clearAllMocks());

describe('PUT /users/me/preferences locale', () => {
  it('writes the language of the account and answers it back', async () => {
    const res = await app.inject({ method: 'PUT', url: '/users/me/preferences', payload: { locale: 'en-US' } });
    expect(res.statusCode).toBe(200);
    expect(updateUserPreferences).toHaveBeenCalledWith('u-1', { locale: 'en-US' });
    expect(res.json().data).toMatchObject({ locale: 'en-US' });
  });

  it('refuses a value longer than a locale', async () => {
    const res = await app.inject({ method: 'PUT', url: '/users/me/preferences', payload: { locale: 'english-please' } });
    expect(res.statusCode).toBe(400);
    expect(updateUserPreferences).not.toHaveBeenCalled();
  });
});
