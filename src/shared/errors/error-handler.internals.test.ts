import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { z } from 'zod';

/**
 * Guard: outside NODE_ENV=development no error response may carry a stack, a file path, a Prisma message or SQL.
 * The handler is loaded per NODE_ENV through the real env module, the same way the server reads it.
 */
const LOCAL_PATH = /[A-Za-z]:[\/]|\/(home|app|opt|usr|srv|src)\/|\.(ts|js):\d+|node_modules|at .+\(/;
const PRISMA_SQL = 'Invalid `prisma.user.findMany()` invocation: SELECT "id" FROM "users" WHERE "x" = $1 at /srv/app/src/x.ts:10:5';

async function buildApp(nodeEnv: string | undefined) {
  vi.resetModules();
  // undefined = a deploy that forgot NODE_ENV (the env schema then defaults it to 'development')
  vi.stubEnv('NODE_ENV', nodeEnv);
  const { errorHandler } = await import('./error-handler.js');
  const errors = await import('./app-error.js');
  const app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  app.get('/boom', async () => {
    throw Object.assign(new Error(PRISMA_SQL), { name: 'PrismaClientKnownRequestError', code: 'P2025' });
  });
  app.get('/conn', async () => {
    throw new Error(`Can't reach database server at db.internal:5432 (C:\Users\dev\app\src\db.ts:7:1)`);
  });
  app.get('/forbidden', async () => {
    throw new errors.ForbiddenError();
  });
  app.get('/missing', async () => {
    throw new errors.NotFoundError('Account');
  });
  app.get('/app500', async () => {
    throw new errors.AppError('internal detail', 500);
  });
  app.post('/zod', async (req) => z.object({ name: z.string(), amount: z.number() }).parse(req.body));
  app.post('/valerr', async () => {
    throw new errors.ValidationError('Validation failed', { name: ['Required'] });
  });
  await app.ready();
  return app;
}

describe.each(['production', 'test', undefined])('error responses with NODE_ENV=%s', (nodeEnv) => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    app = await buildApp(nodeEnv);
  });
  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
  });

  function expectClean(body: string) {
    expect(body).not.toContain('"stack"');
    expect(body).not.toMatch(LOCAL_PATH);
    expect(body).not.toMatch(/prisma|SELECT|db\.internal/i);
  }

  it('answers an unexpected error (Prisma, SQL, path in the message) with a generic 500', async () => {
    for (const url of ['/boom', '/conn', '/app500']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({
        success: false,
        error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
      });
      expectClean(res.body);
    }
  });

  it('answers 403 and 404 without a stack', async () => {
    const forbidden = await app.inject({ method: 'GET', url: '/forbidden' });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe('FORBIDDEN');
    expectClean(forbidden.body);

    const missing = await app.inject({ method: 'GET', url: '/missing' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.message).toBe('Account not found');
    expectClean(missing.body);
  });

  it('keeps naming the wrong field on validation errors, without a stack', async () => {
    const zod = await app.inject({ method: 'POST', url: '/zod', payload: { name: 1 } });
    expect(zod.statusCode).toBe(400);
    expect(zod.json().error.details).toHaveProperty('name');
    expect(zod.json().error.details).toHaveProperty('amount');
    expectClean(zod.body);

    const valerr = await app.inject({ method: 'POST', url: '/valerr', payload: {} });
    expect(valerr.json().error.details).toEqual({ name: ['Required'] });
    expectClean(valerr.body);
  });

  it('does not echo the JSON parser message on a malformed body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/zod',
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toBeUndefined();
    expectClean(res.body);
  });
});

describe('error responses with NODE_ENV=development', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('may still carry the stack to help debugging', async () => {
    const app = await buildApp('development');
    const res = await app.inject({ method: 'GET', url: '/forbidden' });
    expect(res.json().error.stack).toMatch(/ at /);
    await app.close();
  });
});
