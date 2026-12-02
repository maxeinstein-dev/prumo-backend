import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// buildApp reads env at import time: each case stubs it and re-imports from a clean registry.
const build = async (nodeEnv: 'production' | 'development') => {
  vi.resetModules();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.stubEnv('NODE_ENV', nodeEnv);
  vi.stubEnv('AUTH_MODE', 'local');
  vi.stubEnv('AUTH_JWT_SECRET', 'x'.repeat(40));
  vi.stubEnv('DATABASE_URL', 'postgresql://u:p@127.0.0.1:1/db');
  vi.stubEnv('SWAGGER_USERNAME', 'admin');
  vi.stubEnv('SWAGGER_PASSWORD', 'a-long-password');
  const { buildApp } = await import('./app.js');
  const app = await buildApp();
  await app.ready();
  return app;
};

describe('API documentation routes', { timeout: 30_000 }, () => {
  it('answers 404 (not 401) on /docs in production even with Swagger credentials set', async () => {
    const app = await build('production');

    expect((await app.inject({ method: 'GET', url: '/docs/' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(404);
    await app.close();
  });

  it('does not advertise the documentation in the root payload in production', async () => {
    const app = await build('production');

    const body = (await app.inject({ method: 'GET', url: '/' })).json();
    expect(body).not.toHaveProperty('documentation');
    expect(body).not.toHaveProperty('openApiSpec');
    await app.close();
  });

  it('still protects the spec with basic auth outside production', async () => {
    const app = await build('development');

    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(401);
    const ok = await app.inject({
      method: 'GET',
      url: '/docs/json',
      headers: { authorization: `Basic ${Buffer.from('admin:a-long-password').toString('base64')}` },
    });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });
});
