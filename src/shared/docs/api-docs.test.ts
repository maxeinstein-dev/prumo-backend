import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerApiDocs } from './api-docs.js';

const build = async (enabled: boolean) => {
  const app = Fastify();
  await registerApiDocs(app, { enabled, serverUrl: 'http://localhost:3000', serverDescription: 'Test server' });
  app.get('/ping', { schema: { tags: ['Health'], description: 'ping' } }, async () => ({ ok: true }));
  await app.ready();
  return app;
};

describe('registerApiDocs', () => {
  it('serves the Swagger UI and the OpenAPI spec when enabled', async () => {
    const app = await build(true);

    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/docs/' })).statusCode).toBe(200);
    await app.close();
  });

  it('does not expose /docs or the spec when disabled (production)', async () => {
    const app = await build(false);

    expect((await app.inject({ method: 'GET', url: '/docs/' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/docs/json' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/docs/static/index.html' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/ping' })).statusCode).toBe(200);
    await app.close();
  });
});
