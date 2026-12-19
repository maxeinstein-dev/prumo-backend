import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../shared/db/prisma.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ERROR_CODES } from '../../shared/errors/error-codes.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { addItem, removeItem, replaceAccountLinks, replaceItem, type LinksDb } from './open-finance.links.js';
import { previewOpenFinance } from './open-finance.preview.js';
import { openFinanceRoutes } from './open-finance.routes.js';
import { replaceSavings, type SavingsDb } from './open-finance.savings.service.js';
import { createPluggyClient, PluggyError } from './pluggy.client.js';

// P49 ticket 20: the refusals of Ajustes > Conexões (connections, account links, savings boxes) leave the server with a
// code of their own, the same English sentence and the same HTTP status; Pluggy failures keep their OPEN_FINANCE_* codes
// and, outside development, the generic sentence of a 5xx. Pluggy is a fake (an injected fetch), never the real API.
// Invented ids, names and keys only.

const fake = vi.hoisted(() => ({
  dev: false,
  links: [] as Array<{ id: string; householdId: string; pluggyItemId: string; pluggyAccountId: string | null; accountId: string | null }>,
  savings: [] as Array<Record<string, unknown>>,
  fetch: null as null | ((url: string) => Promise<Response>),
}));

vi.mock('../../shared/config/env.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../shared/config/env.js')>();
  return {
    ...real,
    get isDevelopment() {
      return fake.dev;
    },
  };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => {},
  getAuthUser: () => ({ uid: 'firebase-1', email: 'pessoa@exemplo.test' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
}));
vi.mock('../../shared/db/prisma.js', () => {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'not' in v ? row[k] !== (v as { not: unknown }).not : row[k] === v));
  const prisma = {
    openFinanceLink: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => fake.links.filter((r) => matches(r, where)),
      create: async ({ data }: { data: { householdId: string; pluggyItemId: string } }) => {
        const row = { id: `row-${fake.links.length + 1}`, pluggyAccountId: null, accountId: null, ...data };
        fake.links.push(row);
        return row;
      },
      updateMany: async () => ({ count: 0 }),
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const before = fake.links.length;
        fake.links = fake.links.filter((r) => !matches(r, where));
        return { count: before - fake.links.length };
      },
      createMany: async () => ({ count: 0 }),
    },
    openFinanceSavings: {
      findMany: async () => fake.savings,
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
    },
    account: { findMany: async () => [] },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});
vi.mock('./open-finance.preview.js', () => ({ previewOpenFinance: vi.fn() }));
vi.mock('./pluggy.client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./pluggy.client.js')>();
  // The real client with a fake Pluggy behind it (the scenario programs fake.fetch); no request leaves the test.
  return {
    ...real,
    createPluggyClient: vi.fn((options: Parameters<typeof real.createPluggyClient>[0]) =>
      real.createPluggyClient({ ...options, fetch: ((url: string) => fake.fetch!(String(url))) as typeof fetch }),
    ),
  };
});

const HH = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ITEM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM_B = 'abababab-abab-4bab-8bab-abababababab';
const ITEM_NEW = 'afafafaf-afaf-4faf-8faf-afafafafafaf';
const P_ONE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const P_TWO = 'bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc';
const ACC_ONE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACC_TWO = 'cececece-cece-4ece-8ece-cececececece';
const SECRET = 'segredo-inventado-do-teste';
const GENERIC_5XX = 'An unexpected error occurred';

const m = {
  member: vi.mocked(requireHouseholdMember),
  editor: vi.mocked(requireEditor),
  personal: vi.mocked(ensurePersonalHousehold),
  preview: vi.mocked(previewOpenFinance),
  client: vi.mocked(createPluggyClient),
};

const linksDb = prisma as unknown as LinksDb;
const linkRow = (id: string, pluggyItemId: string) => ({ id, householdId: HH, pluggyItemId, pluggyAccountId: null, accountId: null });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Rejects with the refusal and returns it, so the test reads its code, status, message and params. */
async function refusal(run: () => Promise<unknown>): Promise<{ code: string; statusCode: number; message: string; params?: unknown }> {
  try {
    await run();
  } catch (error) {
    return error as never;
  }
  throw new Error('expected a refusal');
}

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
  fake.dev = false;
  fake.links = [];
  fake.savings = [];
  fake.fetch = async () => json(200, {});
  m.member.mockResolvedValue({} as never);
  m.editor.mockResolvedValue({} as never);
  m.personal.mockResolvedValue(HH);
  vi.stubEnv('PLUGGY_CLIENT_ID', 'id-inventado');
  vi.stubEnv('PLUGGY_CLIENT_SECRET', SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('connections and account links (open-finance.links.ts)', () => {
  it('a connection id already registered is 409 OPEN_FINANCE_LINK_TAKEN, with the same sentence', async () => {
    fake.links = [linkRow('r1', ITEM_A)];
    const e = await refusal(() => addItem({ householdId: HH, db: linksDb, itemId: ITEM_A }));
    expect(e).toMatchObject({ code: 'OPEN_FINANCE_LINK_TAKEN', statusCode: 409, message: 'This Open Finance item is already registered' });
    expect(e.params).toBeUndefined();
  });

  it('renewing a connection to an id already registered is 409 OPEN_FINANCE_LINK_TAKEN, with the same sentence', async () => {
    fake.links = [linkRow('r1', ITEM_A), linkRow('r2', ITEM_B)];
    const e = await refusal(() => replaceItem({ householdId: HH, db: linksDb, itemId: ITEM_A, newItemId: ITEM_B }));
    expect(e).toMatchObject({ code: 'OPEN_FINANCE_LINK_TAKEN', statusCode: 409, message: 'The new item id is already registered' });
  });

  it('the same bank account twice, or two bank accounts on one Prumo account, is 400 OPEN_FINANCE_LINK_REPEATED', async () => {
    fake.links = [linkRow('r1', ITEM_A)];
    const twice = await refusal(() =>
      replaceAccountLinks({
        householdId: HH,
        db: linksDb,
        links: [
          { pluggyItemId: ITEM_A, pluggyAccountId: P_ONE, accountId: ACC_ONE },
          { pluggyItemId: ITEM_A, pluggyAccountId: P_ONE, accountId: ACC_TWO },
        ],
      }),
    );
    expect(twice).toMatchObject({ code: 'OPEN_FINANCE_LINK_REPEATED', statusCode: 400, message: 'The same Pluggy account appears twice' });
    const shared = await refusal(() =>
      replaceAccountLinks({
        householdId: HH,
        db: linksDb,
        links: [
          { pluggyItemId: ITEM_A, pluggyAccountId: P_ONE, accountId: ACC_ONE },
          { pluggyItemId: ITEM_A, pluggyAccountId: P_TWO, accountId: ACC_ONE },
        ],
      }),
    );
    expect(shared).toMatchObject({ code: 'OPEN_FINANCE_LINK_REPEATED', statusCode: 400, message: 'Two Pluggy accounts cannot feed the same Prumo account' });
  });

  it('a connection that is gone is 404 OPEN_FINANCE_ITEM_NOT_FOUND (renew, remove, links of an unknown connection)', async () => {
    for (const run of [
      () => replaceItem({ householdId: HH, db: linksDb, itemId: ITEM_A, newItemId: ITEM_NEW }),
      () => removeItem({ householdId: HH, db: linksDb, itemId: ITEM_A }),
      () => replaceAccountLinks({ householdId: HH, db: linksDb, links: [{ pluggyItemId: ITEM_A, pluggyAccountId: P_ONE, accountId: ACC_ONE }] }),
    ]) {
      expect(await refusal(run)).toMatchObject({ code: 'OPEN_FINANCE_ITEM_NOT_FOUND', statusCode: 404, message: 'Open Finance item not found' });
    }
  });
});

describe('savings boxes (open-finance.savings.service.ts)', () => {
  it('a name or alias used twice is 400 OPEN_FINANCE_SAVINGS_NAME_REPEATED with the name in params', async () => {
    const e = await refusal(() =>
      replaceSavings(prisma as unknown as SavingsDb, HH, [
        { name: 'Cofrinho Teste', aliases: [], inPrumo: true, approxBalance: null, balanceAsOf: null },
        { name: 'Outro Teste', aliases: ['cofrinho téste'], inPrumo: false, approxBalance: null, balanceAsOf: null },
      ]),
    );
    expect(e).toMatchObject({
      code: 'OPEN_FINANCE_SAVINGS_NAME_REPEATED',
      statusCode: 400,
      message: 'The savings name "cofrinho téste" appears twice',
      params: { name: 'cofrinho téste' },
    });
  });
});

describe('through the routes: the whole answer', () => {
  it('POST /items with a connection already registered answers 409 with the code and the same sentence', async () => {
    fake.links = [linkRow('r1', ITEM_A)];
    const res = await app.inject({ method: 'POST', url: `/open-finance/items?householdId=${HH}`, payload: { itemId: ITEM_A } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ success: false, error: { code: 'OPEN_FINANCE_LINK_TAKEN', message: 'This Open Finance item is already registered' } });
  });

  it('DELETE /items/:id of a connection that is gone answers 404 OPEN_FINANCE_ITEM_NOT_FOUND', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/open-finance/items/${ITEM_A}?householdId=${HH}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ success: false, error: { code: 'OPEN_FINANCE_ITEM_NOT_FOUND', message: 'Open Finance item not found' } });
  });

  it('PUT /savings with a repeated name answers 400 with params.name', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/open-finance/savings?householdId=${HH}`,
      payload: { savings: [{ name: 'Cofrinho Teste', aliases: ['Cofrinho Teste'], inPrumo: true }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      success: false,
      error: { code: 'OPEN_FINANCE_SAVINGS_NAME_REPEATED', message: 'The savings name "Cofrinho Teste" appears twice', params: { name: 'Cofrinho Teste' } },
    });
  });
});

describe('PluggyError never reaches the screen as a 4xx: each kind becomes an OPEN_FINANCE_* 5xx', () => {
  // kind -> code and status of the catalog; the English sentence each one carries today (seen only in development)
  const KINDS: Array<[PluggyError, string, number, string]> = [
    [new PluggyError('not_configured'), 'OPEN_FINANCE_NOT_CONFIGURED', 503, 'Open Finance is not configured on this server'],
    [new PluggyError('auth', 401), 'OPEN_FINANCE_AUTH_FAILED', 502, 'Pluggy refused the server credentials'],
    [new PluggyError('http', 500), 'OPEN_FINANCE_UNAVAILABLE', 502, 'Pluggy answered with an error (HTTP 500)'],
    [new PluggyError('network'), 'OPEN_FINANCE_UNAVAILABLE', 502, 'Pluggy could not be reached'],
    [new PluggyError('invalid_response'), 'OPEN_FINANCE_UNAVAILABLE', 502, 'Pluggy sent an unexpected answer'],
  ];

  it('outside development: the code and the status of the catalog, the generic sentence of a 5xx', async () => {
    for (const [error, code, status] of KINDS) {
      m.preview.mockRejectedValueOnce(error);
      const res = await app.inject({ method: 'GET', url: `/open-finance/preview?householdId=${HH}` });
      expect(res.statusCode, error.kind).toBe(status);
      expect(ERROR_CODES[code as keyof typeof ERROR_CODES].status, code).toBe(status);
      expect(res.json(), error.kind).toEqual({ success: false, error: { code, message: GENERIC_5XX } });
    }
  });

  it('in development: the same English sentence as today (never the keys)', async () => {
    fake.dev = true;
    for (const [error, code, status, message] of KINDS) {
      m.preview.mockRejectedValueOnce(error);
      const res = await app.inject({ method: 'GET', url: `/open-finance/preview?householdId=${HH}` });
      expect(res.statusCode, error.kind).toBe(status);
      expect(res.json().error, error.kind).toMatchObject({ code, message });
      expect(res.body).not.toContain(SECRET);
    }
  });

  it('with the real client and a fake Pluggy: keys missing 503, keys refused 502, a connection Pluggy cannot read stays in the 200', async () => {
    fake.links = [linkRow('r1', ITEM_A)];

    vi.stubEnv('PLUGGY_CLIENT_SECRET', '');
    const missing = await app.inject({ method: 'GET', url: `/open-finance/links?householdId=${HH}` });
    expect(missing.statusCode).toBe(503);
    expect(missing.json().error.code).toBe('OPEN_FINANCE_NOT_CONFIGURED');

    vi.stubEnv('PLUGGY_CLIENT_SECRET', SECRET);
    fake.fetch = async (url) => (url.endsWith('/auth') ? json(401, { message: 'refused' }) : json(200, {}));
    const refused = await app.inject({ method: 'GET', url: `/open-finance/links?householdId=${HH}` });
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toEqual({ success: false, error: { code: 'OPEN_FINANCE_AUTH_FAILED', message: GENERIC_5XX } });
    expect(refused.body).not.toContain(SECRET);

    // one connection down is no refusal: the list answers 200 and the screen shows its own text for that connection
    fake.fetch = async (url) => (url.endsWith('/auth') ? json(200, { apiKey: 'chave-inventada' }) : json(500, {}));
    const down = await app.inject({ method: 'GET', url: `/open-finance/links?householdId=${HH}` });
    expect(down.statusCode).toBe(200);
    expect(down.json().data.items[0]).toMatchObject({ itemId: ITEM_A, error: 'Pluggy answered with an error (HTTP 500)' });
    expect(m.client).toHaveBeenCalled();
  });
});
