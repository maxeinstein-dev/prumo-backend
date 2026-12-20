import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  env: { AUTH_MODE: 'local', AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_TOKEN_TTL_HOURS: 1, AUTH_ALLOW_REGISTRATION: true, AUTH_FIREBASE_WEB_API_KEY: undefined as string | undefined },
  isLocalAuth: true,
  isProduction: false,
    isDevelopment: false,
}));

type DeviceRow = {
  id: string; userId: string; householdId: string; name: string; tokenHash: string;
  lastUsedAt: Date | null; revokedAt: Date | null; createdAt: Date;
};
type CaptureRow = { householdId: string; userId: string; dedupKey: string; [k: string]: unknown };

// A small in-memory stand-in for the three tables the routes touch.
const store = vi.hoisted(() => ({
  devices: [] as DeviceRow[],
  captures: [] as CaptureRow[],
  members: new Map<string, string>(), // `${householdId}:${userId}` -> role
  userUpdates: 0,
  // P27 L3: what the one-tap check of a notice reads (card rules and the history of the place)
  cardRules: [] as Record<string, unknown>[],
  history: [] as Record<string, unknown>[],
  personalHousehold: { id: '' },
}));

const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Record<string, unknown>[]).some((c) => matches(row, c));
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('lt' in cond) return value instanceof Date && value.getTime() < (cond as { lt: Date }).lt.getTime();
      return false;
    }
    return value === cond;
  });

const pick = (row: Record<string, unknown>, select?: Record<string, boolean>) =>
  select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row };

vi.mock('../../shared/config/env.js', () => config);
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, email: 'ana@example.com', firebaseUid: null })),
    },
    household: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
    householdMember: {
      findUnique: vi.fn(async ({ where }: { where: { householdId_userId: { householdId: string; userId: string } } }) => {
        const { householdId, userId } = where.householdId_userId;
        const role = store.members.get(`${householdId}:${userId}`);
        return role ? { id: 'm1', householdId, userId, role } : null;
      }),
    },
    deviceToken: {
      create: vi.fn(async ({ data, select }: { data: Partial<DeviceRow>; select?: Record<string, boolean> }) => {
        const row = { id: `00000000-0000-4000-8000-${String(store.devices.length + 1).padStart(12, '0')}`, lastUsedAt: null, revokedAt: null, createdAt: new Date(), ...data } as DeviceRow;
        store.devices.push(row);
        return pick(row, select);
      }),
      findMany: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) =>
        store.devices.filter((d) => matches(d, where)).map((d) => pick(d, select))),
      findFirst: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const row = store.devices.find((d) => matches(d, where));
        return row ? pick(row, select) : null;
      }),
      findFirstOrThrow: vi.fn(async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
        const row = store.devices.find((d) => matches(d, where))!;
        return pick(row, select);
      }),
      findUnique: vi.fn(async ({ where }: { where: { tokenHash: string } }) => store.devices.find((d) => d.tokenHash === where.tokenHash) ?? null),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<DeviceRow> }) => {
        const rows = store.devices.filter((d) => matches(d, where));
        rows.forEach((d) => Object.assign(d, data));
        if ('lastUsedAt' in data) store.userUpdates += rows.length;
        return { count: rows.length };
      }),
    },
    captureAccountRule: { findMany: vi.fn(async () => []) },
    account: { findMany: vi.fn(async () => []) },
    captureCardRule: {
      findMany: vi.fn(async ({ where }: { where: { householdId: string } }) => store.cardRules.filter((r) => r.householdId === where.householdId)),
    },
    transaction: {
      findMany: vi.fn(async ({ where }: { where: { householdId: string } }) => store.history.filter((t) => t.householdId === where.householdId)),
    },
    recurringTransaction: { findMany: vi.fn(async () => []) },
    category: { findMany: vi.fn(async () => []) },
    capturedNotification: {
      createManyAndReturn: vi.fn(async ({ data }: { data: CaptureRow[] }) => {
        const created: CaptureRow[] = [];
        for (const row of data) {
          if (store.captures.some((c) => c.householdId === row.householdId && c.dedupKey === row.dedupKey)) continue;
          const stored = { id: `00000000-0000-4000-9000-${String(store.captures.length + 1).padStart(12, '0')}`, ...row };
          store.captures.push(stored);
          created.push(stored);
        }
        return created.map((r) => ({ dedupKey: r.dedupKey }));
      }),
      // The duplicate pass reads a window of the household's captures and dismisses a pending e-mail by id; the one-tap
      // check of the notices (P27 L3) reads the new captures by dedup key.
      findMany: vi.fn(async ({ where, select }: { where: { householdId: string; status?: string; dedupKey?: { in: string[] }; postedAt?: { gte: Date; lte: Date } }; select?: Record<string, boolean> }) =>
        store.captures
          .filter((c) => c.householdId === where.householdId
            && (!where.status || c.status === where.status)
            && (!where.dedupKey || where.dedupKey.in.includes(c.dedupKey))
            && (!where.postedAt || ((c.postedAt as Date).getTime() >= where.postedAt.gte.getTime() && (c.postedAt as Date).getTime() <= where.postedAt.lte.getTime())))
          .map((c) => pick({ id: c.id ?? '', ...c }, select))),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = store.captures.filter((c) => matches(c, where));
        rows.forEach((c) => Object.assign(c, data));
        return { count: rows.length };
      }),
      // P50 10: the backlog of the Caixa answered with the intake (a stored row without createdAt entered just now)
      aggregate: vi.fn(async ({ where }: { where: { householdId: string; status: string } }) => {
        const rows = store.captures.filter((c) => c.householdId === where.householdId && c.status === where.status);
        const times = rows.map((c) => (c.createdAt instanceof Date ? c.createdAt : new Date()).getTime());
        return { _count: { _all: rows.length }, _min: { createdAt: times.length ? new Date(Math.min(...times)) : null } };
      }),
    },
  },
}));
vi.mock('../households/households.service.js', () => ({
  getOrCreatePersonalHousehold: vi.fn(async () => store.personalHousehold),
}));
vi.mock('../../shared/config/firebase.js', () => ({
  getFirebaseAuth: () => ({ verifyIdToken: vi.fn().mockRejectedValue(new Error('not a Firebase token')) }),
}));

// The payment routes only delegate: their service has its own tests (captures.confirm-payment.test.ts).
const capturePayment = vi.hoisted(() => ({
  options: vi.fn(async () => ({ eligible: true, day: '2026-12-02', amount: 10, candidates: [], suggestion: null })),
  confirm: vi.fn(async () => ({ created: true, capture: { id: 'c', status: 'CONFIRMED', transactionId: 't' }, transactionIds: ['t'], transaction: { id: 't' } })),
}));
vi.mock('./captures.payment.js', () => ({
  capturePaymentOptions: capturePayment.options,
  confirmCapturePayment: capturePayment.confirm,
}));

const { deviceRoutes } = await import('../devices/index.js');
const { captureRoutes, capturesRateLimit } = await import('./index.js');
const { generateDeviceToken, hashDeviceToken } = await import('../devices/index.js');
const { computeDedupKey } = await import('./captures.service.js');
const { PARSER_VERSION } = await import('./parsers/index.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { signJwt } = await import('../auth/local.service.js');
const { authRoutes } = await import('../auth/index.js');

const USER_ID = '6f1c1f0e-8a49-4c53-9c06-3f0a1d1c2b11';
const OTHER_USER_ID = '7a2d2f1f-9b5a-4d64-8d17-4a1b2e2d3c22';
const PERSONAL_ID = 'bb9d2a52-0f0e-4a3e-a0f5-6d6a1b2c3d4e';
const SHARED_ID = 'cc0e3b63-1a1f-4b4f-b1a6-7e7b2c3d4e5f';

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(deviceRoutes, { prefix: '/devices' });
  await app.register(captureRoutes, { prefix: '/captures' });
});
afterAll(() => app.close());

beforeEach(() => {
  store.devices.length = 0;
  store.captures.length = 0;
  store.members.clear();
  store.userUpdates = 0;
  store.cardRules = [];
  store.history = [];
  store.personalHousehold = { id: PERSONAL_ID };
  store.members.set(`${PERSONAL_ID}:${USER_ID}`, 'OWNER');
  store.members.set(`${SHARED_ID}:${USER_ID}`, 'EDITOR');
  vi.clearAllMocks();
});

const userJwt = (id = USER_ID) => ({ authorization: `Bearer ${signJwt(id, 'ana@example.com')}` });
const deviceAuth = (token: string) => ({ authorization: `Bearer ${token}` });
const item = (over: Record<string, unknown> = {}) => ({
  package: 'com.example.bank',
  title: 'Compra aprovada',
  text: 'Compra de R$ 10,00 em LOJA TESTE',
  postedAt: '2026-11-09T14:03:21.000Z',
  ...over,
});

async function createDevice(payload: Record<string, unknown> = { name: 'Pixel de teste' }, headers = userJwt()) {
  return app.inject({ method: 'POST', url: '/devices', headers, payload });
}
async function newToken(payload: Record<string, unknown> = { name: 'Pixel de teste' }): Promise<string> {
  const res = await createDevice(payload);
  expect(res.statusCode).toBe(201);
  return res.json().data.token as string;
}
const post = (token: string, payload: unknown) =>
  app.inject({ method: 'POST', url: '/captures', headers: deviceAuth(token), payload: payload as object });

describe('POST /devices', () => {
  it('returns the plain token once and stores only its SHA-256, in the personal household by default', async () => {
    const res = await createDevice();

    expect(res.statusCode).toBe(201);
    const { data } = res.json();
    expect(data.token).toMatch(/^rdt_[A-Za-z0-9_-]{43}$/);
    expect(data).toMatchObject({ name: 'Pixel de teste', householdId: PERSONAL_ID, lastUsedAt: null, revokedAt: null });
    expect(res.body).not.toContain('tokenHash');
    expect(store.devices).toHaveLength(1);
    expect(store.devices[0]!.tokenHash).toBe(createHash('sha256').update(data.token).digest('hex'));
    expect(store.devices[0]!.userId).toBe(USER_ID);
    expect(JSON.stringify(store.devices)).not.toContain(data.token);
  });

  it('issues a different token every time', async () => {
    expect(await newToken()).not.toBe(await newToken());
  });

  it('accepts a householdId where the caller is EDITOR', async () => {
    const res = await createDevice({ name: 'Tablet', householdId: SHARED_ID });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.householdId).toBe(SHARED_ID);
  });

  it('refuses a VIEWER (403) and a non-member (403)', async () => {
    store.members.set(`${SHARED_ID}:${USER_ID}`, 'VIEWER');
    expect((await createDevice({ name: 'Tablet', householdId: SHARED_ID })).statusCode).toBe(403);
    expect((await createDevice({ name: 'Tablet', householdId: 'dd1f4c74-2b2a-4c5a-8c7b-8f8c3d4e5f60' })).statusCode).toBe(403);
    expect(store.devices).toHaveLength(0);
  });

  it('validates the name and needs a user login', async () => {
    expect((await createDevice({ name: '   ' })).statusCode).toBe(400);
    expect((await createDevice({ name: 'x'.repeat(101) })).statusCode).toBe(400);
    expect((await createDevice({ name: 'ok' }, {} as never)).statusCode).toBe(401);
  });

  it('is not available to a device token', async () => {
    const token = await newToken();
    const res = await createDevice({ name: 'outro' }, deviceAuth(token) as never);
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /devices and DELETE /devices/:id', () => {
  it('lists only the caller devices, never the hash or the token', async () => {
    const token = await newToken();
    store.devices.push({ id: '00000000-0000-4000-8000-0000000000aa', userId: OTHER_USER_ID, householdId: PERSONAL_ID, name: 'De outra pessoa', tokenHash: 'h'.repeat(64), lastUsedAt: null, revokedAt: null, createdAt: new Date() });

    const res = await app.inject({ method: 'GET', url: '/devices', headers: userJwt() });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toHaveLength(1);
    expect(res.json().data[0].name).toBe('Pixel de teste');
    expect(res.body).not.toContain('tokenHash');
    expect(res.body).not.toContain(token);
    expect(res.body).not.toContain(hashDeviceToken(token));
  });

  it('revokes, idempotently keeping the first revocation time', async () => {
    const token = await newToken();
    const id = store.devices[0]!.id;

    const first = await app.inject({ method: 'DELETE', url: `/devices/${id}`, headers: userJwt() });
    expect(first.statusCode).toBe(200);
    const revokedAt = first.json().data.revokedAt;
    expect(revokedAt).toEqual(expect.any(String));

    const second = await app.inject({ method: 'DELETE', url: `/devices/${id}`, headers: userJwt() });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.revokedAt).toBe(revokedAt);

    expect((await post(token, { items: [item()] })).statusCode).toBe(401);
  });

  it("answers 404 for someone else's device and 400 for a malformed id", async () => {
    await newToken();
    const id = store.devices[0]!.id;
    expect((await app.inject({ method: 'DELETE', url: `/devices/${id}`, headers: userJwt(OTHER_USER_ID) })).statusCode).toBe(404);
    expect(store.devices[0]!.revokedAt).toBeNull();
    expect((await app.inject({ method: 'DELETE', url: '/devices/not-a-uuid', headers: userJwt() })).statusCode).toBe(400);
  });
});

describe('device token hook (POST /captures)', () => {
  it('accepts a valid token and stamps last_used_at', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item()] });
    expect(res.statusCode).toBe(200);
    expect(store.devices[0]!.lastUsedAt).toBeInstanceOf(Date);
  });

  it('refreshes last_used_at at most once a minute', async () => {
    const token = await newToken();
    await post(token, { items: [item({ text: 'um' })] });
    await post(token, { items: [item({ text: 'dois' })] });
    await post(token, { items: [item({ text: 'tres' })] });
    expect(store.userUpdates).toBe(1);

    store.devices[0]!.lastUsedAt = new Date(Date.now() - 61_000);
    await post(token, { items: [item({ text: 'quatro' })] });
    expect(store.userUpdates).toBe(2);
  });

  it('still captures when the last_used_at write fails', async () => {
    const token = await newToken();
    const { prisma } = await import('../../shared/db/prisma.js');
    vi.mocked(prisma.deviceToken.updateMany).mockRejectedValueOnce(new Error('db down'));
    expect((await post(token, { items: [item()] })).statusCode).toBe(200);
  });

  it('rejects a missing header, a wrong scheme, garbage and an unknown token with 401', async () => {
    const unknown = generateDeviceToken();
    for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer nonsense' }, deviceAuth(unknown), deviceAuth('rdt_short')]) {
      const res = await app.inject({ method: 'POST', url: '/captures', headers, payload: { items: [item()] } });
      expect(res.statusCode).toBe(401);
    }
    expect(store.captures).toHaveLength(0);
  });

  it('rejects a revoked token with 401', async () => {
    const token = await newToken();
    store.devices[0]!.revokedAt = new Date();
    expect((await post(token, { items: [item()] })).statusCode).toBe(401);
  });

  it('rejects a user JWT with 401', async () => {
    const res = await app.inject({ method: 'POST', url: '/captures', headers: userJwt(), payload: { items: [item()] } });
    expect(res.statusCode).toBe(401);
    expect(store.captures).toHaveLength(0);
  });

  it('keeps the JWT middleware refusing rdt_ tokens, even a valid one', async () => {
    const token = await newToken();
    for (const [method, url] of [['GET', '/devices'], ['GET', '/auth/me']] as const) {
      const res = await app.inject({ method, url, headers: deviceAuth(token) });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('INVALID_TOKEN');
    }
  });

  it('answers 403 when the owner was removed from the household or downgraded to VIEWER', async () => {
    const token = await newToken({ name: 'Tablet', householdId: SHARED_ID });

    store.members.set(`${SHARED_ID}:${USER_ID}`, 'VIEWER');
    expect((await post(token, { items: [item()] })).statusCode).toBe(403);

    store.members.delete(`${SHARED_ID}:${USER_ID}`);
    expect((await post(token, { items: [item()] })).statusCode).toBe(403);

    store.members.set(`${SHARED_ID}:${USER_ID}`, 'OWNER');
    expect((await post(token, { items: [item()] })).statusCode).toBe(200);
    expect(store.captures).toHaveLength(1);
  });
});

describe('POST /captures validation', () => {
  it.each([
    ['no items', { items: [] }],
    ['items missing', {}],
    ['51 items', { items: Array.from({ length: 51 }, (_, i) => item({ text: `n${i}` })) }],
    ['package over 150', { items: [item({ package: 'p'.repeat(151) })] }],
    ['empty package', { items: [item({ package: '' })] }],
    ['title over 300', { items: [item({ title: 't'.repeat(301) })] }],
    ['text over 2000', { items: [item({ text: 'x'.repeat(2001) })] }],
    ['empty text', { items: [item({ text: '' })] }],
    ['NUL in text', { items: [item({ text: 'a\u0000b' })] }],
    ['NUL in title', { items: [item({ title: 'a\u0000b' })] }],
    ['NUL in package', { items: [item({ package: 'a\u0000b' })] }],
    ['postedAt not a date', { items: [item({ postedAt: 'ontem' })] }],
    ['postedAt without zone', { items: [item({ postedAt: '2026-11-09T14:03:21' })] }],
    ['postedAt date only', { items: [item({ postedAt: '2026-11-09' })] }],
    ['postedAt missing', { items: [{ package: 'p', text: 't' }] }],
  ])('400 for %s, storing nothing', async (_label, payload) => {
    const token = await newToken();
    const res = await post(token, payload);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
    expect(store.captures).toHaveLength(0);
  });

  it('one bad item rejects the whole batch', async () => {
    const token = await newToken();
    expect((await post(token, { items: [item(), item({ text: '' })] })).statusCode).toBe(400);
    expect(store.captures).toHaveLength(0);
  });

  it('accepts the limits: 50 items, 150/300/2000 characters, no title, offset dates', async () => {
    const token = await newToken();
    const edge = item({ package: 'p'.repeat(150), title: 't'.repeat(300), text: 'x'.repeat(2000), postedAt: '2026-11-09T11:03:21-03:00' });
    const res = await post(token, { items: [edge, ...Array.from({ length: 48 }, (_, i) => item({ text: `n${i}` })), item({ title: undefined, text: 'sem titulo' })] });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.results).toHaveLength(50);
    expect(store.captures).toHaveLength(50);
    expect(store.captures.at(-1)).toMatchObject({ title: null, status: 'PENDING' });
  });
});

describe('POST /captures storage and dedup', () => {
  it('stores the raw text as PENDING with no parsed data and answers in input order', async () => {
    const token = await newToken();
    const a = item({ text: 'primeira' });
    const b = item({ text: 'segunda', title: null });

    const res = await post(token, { items: [a, b] });

    expect(res.statusCode).toBe(200);
    const { results } = res.json().data;
    expect(res.json().success).toBe(true);
    expect(results).toEqual([
      { dedupKey: computeDedupKey({ ...a, postedAt: new Date(a.postedAt as string) } as never), status: 'created' },
      { dedupKey: computeDedupKey({ ...b, postedAt: new Date(b.postedAt as string) } as never), status: 'created' },
    ]);
    expect(store.captures[0]).toMatchObject({ package: 'com.example.bank', title: 'Compra aprovada', text: 'primeira', status: 'PENDING' });
    expect(store.captures[0]!.parsed).toBeUndefined();
    expect(store.captures[1]).toMatchObject({ title: null });
  });

  it('marks a repeated item inside one batch as duplicate and stores it once', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item(), item({ text: 'outra' }), item()] });

    const statuses = res.json().data.results.map((r: { status: string }) => r.status);
    expect(statuses).toEqual(['created', 'created', 'duplicate']);
    expect(res.json().data.results[0].dedupKey).toBe(res.json().data.results[2].dedupKey);
    expect(store.captures).toHaveLength(2);
  });

  it('answers 200 with all duplicates when the same batch is sent again', async () => {
    const token = await newToken();
    const payload = { items: [item({ text: 'a' }), item({ text: 'b' })] };
    const first = await post(token, payload);
    const second = await post(token, payload);

    expect(second.statusCode).toBe(200);
    expect(second.json().data.results.map((r: { status: string }) => r.status)).toEqual(['duplicate', 'duplicate']);
    expect(second.json().data.results.map((r: { dedupKey: string }) => r.dedupKey)).toEqual(first.json().data.results.map((r: { dedupKey: string }) => r.dedupKey));
    expect(store.captures).toHaveLength(2);
  });

  it('truncates postedAt to the minute: same minute is a duplicate, the next minute is new', async () => {
    const token = await newToken();
    const r1 = await post(token, { items: [item({ postedAt: '2026-11-09T14:03:05.000Z' })] });
    const r2 = await post(token, { items: [item({ postedAt: '2026-11-09T14:03:59.999Z' })] });
    const r3 = await post(token, { items: [item({ postedAt: '2026-11-09T14:04:00.000Z' })] });

    expect(r1.json().data.results[0].status).toBe('created');
    expect(r2.json().data.results[0]).toEqual({ dedupKey: r1.json().data.results[0].dedupKey, status: 'duplicate' });
    expect(r3.json().data.results[0].status).toBe('created');
    expect(store.captures).toHaveLength(2);
  });

  it('treats the same instant in another zone as the same notification', async () => {
    const token = await newToken();
    await post(token, { items: [item({ postedAt: '2026-11-09T14:03:21.000Z' })] });
    const res = await post(token, { items: [item({ postedAt: '2026-11-09T11:03:21-03:00' })] });
    expect(res.json().data.results[0].status).toBe('duplicate');
  });

  it('computes sha1(package|minute ISO|title|text) and treats a missing title as empty', () => {
    const postedAt = new Date('2026-11-09T14:03:21.000Z');
    const expected = createHash('sha1').update('com.example.bank|2026-11-09T14:03:00.000Z||texto').digest('hex');
    expect(computeDedupKey({ package: 'com.example.bank', postedAt, text: 'texto' })).toBe(expected);
    expect(computeDedupKey({ package: 'com.example.bank', title: null, postedAt, text: 'texto' })).toBe(expected);
    expect(computeDedupKey({ package: 'com.example.bank', title: 'T', postedAt, text: 'texto' })).not.toBe(expected);
    expect(expected).toHaveLength(40);
  });

  it('takes household and user from the token, ignoring the body', async () => {
    const token = await newToken({ name: 'Tablet', householdId: SHARED_ID });
    const res = await post(token, {
      householdId: PERSONAL_ID,
      userId: OTHER_USER_ID,
      items: [{ ...item(), householdId: PERSONAL_ID, userId: OTHER_USER_ID }],
    });

    expect(res.statusCode).toBe(200);
    expect(store.captures[0]).toMatchObject({ householdId: SHARED_ID, userId: USER_ID });
  });

  it('dedups per household: the same notification in two households is stored twice', async () => {
    const personal = await newToken();
    const shared = await newToken({ name: 'Tablet', householdId: SHARED_ID });
    await post(personal, { items: [item()] });
    const res = await post(shared, { items: [item()] });
    expect(res.json().data.results[0].status).toBe('created');
    expect(store.captures.map((c) => c.householdId).sort()).toEqual([PERSONAL_ID, SHARED_ID].sort());
  });
});

describe('POST /captures reads the notification', () => {
  const NU = 'com.nu.production';
  const purchase = { package: NU, title: 'Compra no crédito aprovada', text: 'Compra de R$ 37,50 APROVADA em PADARIA ZETA para o cartão com final 1234.' };

  it('stores what the parser understood, with the parser version, and keeps the capture PENDING', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item(purchase)] });

    expect(res.statusCode).toBe(200);
    expect(store.captures[0]).toMatchObject({
      status: 'PENDING',
      parserVersion: PARSER_VERSION,
      parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amount: 37.5, description: 'PADARIA ZETA' },
    });
  });

  it('stores a notice (limit, promotion) as DISMISSED, so the user can restore it', async () => {
    const token = await newToken();
    await post(token, { items: [
      item({ package: NU, title: 'Seu novo limite está valendo', text: 'Agora você pode enviar até R$ 80.000,00 via Pix, TED e boleto de dia.' }),
      item({ package: NU, title: 'Promoção', text: 'Ganhe um cupom agora.' }),
    ] });

    expect(store.captures).toHaveLength(2);
    for (const capture of store.captures) {
      expect(capture).toMatchObject({ status: 'DISMISSED', parserVersion: PARSER_VERSION, parsed: { kind: 'IGNORE', ignore: true } });
    }
  });

  it('stores the cents, the card ending and the warning of a reading', async () => {
    const token = await newToken();
    await post(token, { items: [item(purchase), item({ package: 'com.mercadopago.wallet', title: 'Seu dinheiro já está disponível', text: 'Você depositou R$ 10,00 via Pix e o valor já está rendendo na sua conta.' })] });

    expect(store.captures[0]).toMatchObject({ parsed: { amountCents: 3750, cardLast4: '1234' } });
    expect(store.captures[1]).toMatchObject({ status: 'PENDING', parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 1000, warning: 'POSSIBLE_OWN_TRANSFER' } });
  });

  it('answers a notice for a new spending it understood, so the phone can warn the user (P01 D3)', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item(purchase)] });

    const [first] = res.json().data.results;
    expect(first.notice).toEqual({ kind: 'CARD_PURCHASE', amountCents: 3750, merchant: 'PADARIA ZETA', complete: false });
  });

  it('the notice says when one tap can confirm it: the account of the card and the category of the place are known (P27 L3)', async () => {
    const token = await newToken();
    store.cardRules.push({ householdId: PERSONAL_ID, package: NU, cardLast4: '1234', accountId: 'dd1f4c74-2b2a-4c5a-8c7b-8f8c3d4e5f60' });
    store.history.push({ householdId: PERSONAL_ID, type: 'EXPENSE', description: 'PADARIA ZETA', categoryName: 'FOOD', date: new Date('2026-10-01T12:00:00Z'), createdAt: new Date('2026-10-01T12:00:00Z') });
    const res = await post(token, { items: [item(purchase)] });
    expect(res.json().data.results[0].notice).toEqual({ kind: 'CARD_PURCHASE', amountCents: 3750, merchant: 'PADARIA ZETA', complete: true });
  });

  it('a failure of the one-tap check never fails the intake: the capture is stored and the notice goes out incomplete', async () => {
    const { prisma } = await import('../../shared/db/prisma.js');
    vi.mocked(prisma.captureCardRule.findMany).mockRejectedValueOnce(new Error('db hiccup'));
    const token = await newToken();
    const res = await post(token, { items: [item(purchase)] });
    expect(res.statusCode).toBe(200);
    expect(store.captures).toHaveLength(1);
    expect(res.json().data.results[0]).toMatchObject({ status: 'created', notice: { amountCents: 3750, complete: false } });
  });

  it('a notice of another household never reads this one: the card rule of another household does not complete it', async () => {
    const token = await newToken();
    store.cardRules.push({ householdId: SHARED_ID, package: NU, cardLast4: '1234', accountId: 'dd1f4c74-2b2a-4c5a-8c7b-8f8c3d4e5f60' });
    store.history.push({ householdId: SHARED_ID, type: 'EXPENSE', description: 'PADARIA ZETA', categoryName: 'FOOD', date: new Date('2026-10-01T12:00:00Z'), createdAt: new Date('2026-10-01T12:00:00Z') });
    const res = await post(token, { items: [item(purchase)] });
    expect(res.json().data.results[0].notice.complete).toBe(false);
  });

  it('answers no notice for a duplicate, an income, a notice or a text it did not understand (P01 D3)', async () => {
    const token = await newToken();
    await post(token, { items: [item(purchase)] });
    const res = await post(token, { items: [
      item(purchase),
      item({ package: 'com.mercadopago.wallet', title: 'Seu dinheiro já está disponível', text: 'Você depositou R$ 10,00 via Pix e o valor já está rendendo na sua conta.' }),
      item({ package: NU, title: 'Promoção', text: 'Ganhe um cupom agora.' }),
      item({ package: NU, title: 'Novidade', text: 'Você ganhou R$ 20,00 de cashback.' }),
    ] });

    const results = res.json().data.results;
    expect(results.map((r: { status: string }) => r.status)).toEqual(['duplicate', 'created', 'created', 'created']);
    for (const result of results) expect(result).not.toHaveProperty('notice');
  });

  it('answers 200 and keeps the capture PENDING without parsed when the text is not understood, marking the version that tried', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item({ package: NU, title: 'Novidade', text: 'Você ganhou R$ 20,00 de cashback.' })] });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.results[0].status).toBe('created');
    expect(store.captures[0]).toMatchObject({ status: 'PENDING', parserVersion: PARSER_VERSION });
    expect(store.captures[0]!.parsed).toBeUndefined();
  });
});

describe('POST /captures keeps where the phone was (P46)', () => {
  const NU = 'com.nu.production';
  const purchase = { package: NU, title: 'Compra no crédito aprovada', text: 'Compra de R$ 37,50 APROVADA em PADARIA ZETA para o cartão com final 1234.' };
  const income = { package: 'com.mercadopago.wallet', title: 'Seu dinheiro já está disponível', text: 'Você depositou R$ 10,00 via Pix e o valor já está rendendo na sua conta.' };
  // A fictitious point (the middle of the Atlantic): never a real place.
  const location = { latitude: -10.123456, longitude: -30.654321, accuracyMeters: 12.4, locatedAt: '2026-11-09T14:03:25.000Z' };

  it('stores the location of an outflow next to the capture', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item({ ...purchase, location })] });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.results[0].status).toBe('created');
    expect(store.captures[0]).toMatchObject({
      latitude: -10.123456,
      longitude: -30.654321,
      locationAccuracyM: 12,
      locatedAt: new Date('2026-11-09T14:03:25.000Z'),
    });
  });

  it('drops the location of an income and of a text no reader understood', async () => {
    const token = await newToken();
    await post(token, { items: [
      item({ ...income, location }),
      item({ package: NU, title: 'Novidade', text: 'Texto que nenhum leitor entende.', location }),
    ] });

    expect(store.captures).toHaveLength(2);
    for (const row of store.captures) {
      expect(row.latitude ?? null).toBeNull();
      expect(row.longitude ?? null).toBeNull();
      expect(row.locationAccuracyM ?? null).toBeNull();
      expect(row.locatedAt ?? null).toBeNull();
    }
  });

  it('a Pix sent keeps its location like a purchase; a Pix received does not (ticket 03)', async () => {
    const token = await newToken();
    await post(token, { items: [
      item({ package: 'com.mercadopago.wallet', title: 'Seu Pix foi enviado', text: 'O Pix de R$ 10.00 foi feito para ZELINDA FICTICIA DA TROVOADA, CPF: ∗∗∗.123.456-∗∗.', location }),
      item({ package: NU, title: 'Transferência recebida', text: 'Você recebeu uma transferência de R$ 15,00 de Fulano Ficticio.', location }),
    ] });

    expect(store.captures).toHaveLength(2);
    const [sent, received] = store.captures;
    expect(sent).toMatchObject({ latitude: -10.123456, longitude: -30.654321 });
    // Understood as an income (not dropped for being unreadable): the place goes away because it is not an outflow
    expect(received).toMatchObject({ parsed: { type: 'INCOME' } });
    expect(received!.latitude ?? null).toBeNull();
    expect(received!.longitude ?? null).toBeNull();
  });

  it('the location is not part of the notification identity: with or without it, the same notice is a duplicate', async () => {
    const token = await newToken();
    const first = await post(token, { items: [item(purchase)] });
    const again = await post(token, { items: [item({ ...purchase, location })] });

    expect(again.json().data.results[0]).toEqual({ dedupKey: first.json().data.results[0].dedupKey, status: 'duplicate' });
    expect(store.captures).toHaveLength(1);
  });

  it('a broken location never costs the capture: a point off the globe, a bad accuracy or time are dropped, the notice is kept', async () => {
    const token = await newToken();
    const bad = [
      { ...location, latitude: 90.5 },
      { ...location, longitude: -180.5 },
      { ...location, accuracyMeters: -1 },
      { ...location, locatedAt: '2026-11-09T14:03:25' },
      { longitude: location.longitude },
      'nowhere',
    ];
    const res = await post(token, { items: bad.map((loc, i) => item({ ...purchase, text: `${purchase.text} #${i}`, location: loc })) });

    expect(res.statusCode).toBe(200);
    expect(res.json().data.results.map((r: { status: string }) => r.status)).toEqual(bad.map(() => 'created'));
    for (const row of store.captures) expect(row.latitude ?? null).toBeNull();
  });

  it('keeps the short address the phone resolved next to the point (ticket 02)', async () => {
    const token = await newToken();
    await post(token, { items: [item({ ...purchase, location: { ...location, address: ' Rua Ficticia, Bairro Inventado ' } })] });

    expect(store.captures[0]).toMatchObject({ latitude: -10.123456, locationAddress: 'Rua Ficticia, Bairro Inventado' });
  });

  it('a bad address never costs the point: too long, blank or not text is dropped and the point is kept (ticket 02)', async () => {
    const token = await newToken();
    const bad: unknown[] = ['R'.repeat(121), '   ', 42];
    // Three purchases told apart by the amount (a suffix would make the text unreadable, dropping the point for another reason)
    await post(token, { items: bad.map((address, i) => item({ ...purchase, text: purchase.text.replace('37,50', `37,5${i}`), location: { ...location, address } })) });

    expect(store.captures).toHaveLength(3);
    for (const row of store.captures) {
      expect(row.latitude).toBe(-10.123456);
      expect(row.locationAddress ?? null).toBeNull();
    }
  });

  it('keeps a point that came without accuracy or reading time (the phone may not know them)', async () => {
    const token = await newToken();
    await post(token, { items: [item({ ...purchase, location: { latitude: location.latitude, longitude: location.longitude } })] });

    expect(store.captures[0]).toMatchObject({ latitude: -10.123456, longitude: -30.654321 });
    expect(store.captures[0]!.locationAccuracyM ?? null).toBeNull();
    expect(store.captures[0]!.locatedAt ?? null).toBeNull();
  });

  it('a phone that sends no location gets the same answer as before', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item(purchase)] });

    expect(res.statusCode).toBe(200);
    expect(store.captures[0]!.latitude ?? null).toBeNull();
  });
});

describe('POST /captures rate limit', () => {
  it('is 120 per minute per token (hash), falling back to the IP', async () => {
    const limited = Fastify();
    limited.setErrorHandler(errorHandler);
    await limited.register(rateLimit, { max: 1000, timeWindow: 60000, keyGenerator: (r) => r.ip });
    await limited.register(captureRoutes, { prefix: '/captures' });

    expect(capturesRateLimit.rateLimit.max).toBe(120);
    const tokenA = generateDeviceToken();
    const tokenB = generateDeviceToken();
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) {
      const res = await limited.inject({ method: 'POST', url: '/captures', headers: deviceAuth(tokenA), payload: { items: [item()] } });
      statuses.push(res.statusCode);
    }
    // Unknown tokens answer 401 until the bucket is full, then 429.
    expect(statuses.slice(0, 120).every((s) => s === 401)).toBe(true);
    expect(statuses[120]).toBe(429);

    const other = await limited.inject({ method: 'POST', url: '/captures', headers: deviceAuth(tokenB), payload: { items: [item()] } });
    expect(other.statusCode).toBe(401);
    await limited.close();
  }, 30000);
});

describe('POST /captures: Gmail senders and duplicate e-mails', () => {
  const GM = 'com.google.android.gm';
  const MP = 'com.mercadopago.wallet';
  const googlePay = (over: Record<string, unknown> = {}) =>
    item({ package: GM, title: 'Google Pay', text: 'Seu Pix de R$10,00 no Google Pay foi realizado com sucesso.', postedAt: '2026-11-15T12:03:00.000Z', ...over });
  const mpSent = (over: Record<string, unknown> = {}) =>
    item({ package: MP, title: 'Seu Pix foi enviado', text: 'O Pix de R$ 10.00 foi feito para ZELINDA FICTICIA, CPF: ∗∗∗.123.456-∗∗.', postedAt: '2026-11-15T12:00:00.000Z', ...over });

  it('never stores an e-mail from a sender that is not a bank: it answers ignored', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item({ package: GM, title: 'Zelinda Trovoada', text: 'Oi, tudo bem? O almoço de domingo...' }), googlePay()] });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.results.map((r: { status: string }) => r.status)).toEqual(['ignored', 'created']);
    expect(store.captures).toHaveLength(1);
    expect(JSON.stringify(store.captures)).not.toContain('almoço');
  });

  it('never stores an e-mail of a listed sender that no reader understands (promotion, invoice, statement)', async () => {
    const token = await newToken();
    const res = await post(token, { items: [
      item({ package: GM, title: 'Mercado Pago', text: 'Sua fatura fechou. Saldo disponível R$ 1.234,56. CPF ***.123.456-**' }),
      item({ package: GM, title: 'Google Pay', text: 'Novidades do Google Pay: até R$ 50,00 de volta.' }),
      item({ package: GM, title: 'PagBank', text: 'Você recebeu um Pix de R$ 10,00.' }),
      googlePay(),
    ] });
    expect(res.json().data.results.map((r: { status: string }) => r.status)).toEqual(['ignored', 'ignored', 'ignored', 'created']);
    expect(store.captures).toHaveLength(1);
    expect(JSON.stringify(store.captures)).not.toContain('fatura');
  });

  it('dismisses the Google Pay e-mail that repeats the Mercado Pago outflow, in one batch or in two, in either order', async () => {
    const token = await newToken();
    await post(token, { items: [mpSent(), googlePay()] });
    const app1 = store.captures.find((c) => c.package === MP)!;
    const mail1 = store.captures.find((c) => c.package === GM)!;
    expect(app1.status).toBe('PENDING');
    expect(mail1).toMatchObject({ status: 'DISMISSED', parsed: { kind: 'WALLET_PIX_OUT', duplicateOf: app1.id } });

    store.captures.length = 0;
    await post(token, { items: [googlePay()] });
    expect(store.captures[0]!.status).toBe('PENDING');
    await post(token, { items: [mpSent()] });
    expect(store.captures.find((c) => c.package === GM)).toMatchObject({ status: 'DISMISSED', parsed: { duplicateOf: store.captures.find((c) => c.package === MP)!.id } });
  });

  it('when the e-mail was already confirmed, dismisses the app notification that arrives later, with no notice', async () => {
    const token = await newToken();
    await post(token, { items: [googlePay()] });
    const mail = store.captures.find((c) => c.package === GM)!;
    mail.status = 'CONFIRMED'; // the user confirmed the e-mail before the app notification arrived

    const res = await post(token, { items: [mpSent({ postedAt: '2026-11-15T12:04:00.000Z' })] });
    const app1 = store.captures.find((c) => c.package === MP)!;
    expect(app1).toMatchObject({ status: 'DISMISSED', parsed: { kind: 'PIX_OUT', duplicateOf: mail.id } });
    expect(res.json().data.results[0]).toEqual({ dedupKey: expect.any(String), status: 'created' });
  });

  it('keeps the e-mail of a second Pix of the same amount when the app notification already took the first e-mail (15/11)', async () => {
    const token = await newToken();
    await post(token, { items: [googlePay({ postedAt: '2026-11-15T20:27:20.000Z' })] });
    await post(token, { items: [mpSent({ postedAt: '2026-11-15T20:27:34.000Z' })] });
    await post(token, { items: [googlePay({ postedAt: '2026-11-15T20:30:04.000Z' })] });
    const mails = store.captures.filter((c) => c.package === GM).map((c) => [(c.postedAt as Date).toISOString().slice(11, 19), c.status]);
    expect(mails).toEqual([['20:27:20', 'DISMISSED'], ['20:30:04', 'PENDING']]);
  });

  it('raises one phone notice per Pix: the app notification after a pending e-mail stays, silent', async () => {
    const token = await newToken();
    const first = await post(token, { items: [googlePay()] });
    expect(first.json().data.results[0].notice).toMatchObject({ kind: 'WALLET_PIX_OUT' });

    const second = await post(token, { items: [mpSent({ postedAt: '2026-11-15T12:04:00.000Z' })] });
    expect(store.captures.find((c) => c.package === GM)!.status).toBe('DISMISSED');
    expect(store.captures.find((c) => c.package === MP)!.status).toBe('PENDING');
    expect(second.json().data.results[0].notice).toBeUndefined();
  });

  it('a Pix sent from the app in the same batch as its e-mail keeps its notice', async () => {
    const token = await newToken();
    const res = await post(token, { items: [mpSent(), googlePay()] });
    expect(res.json().data.results[0].notice).toMatchObject({ kind: 'PIX_OUT' });
    expect(res.json().data.results[1].notice).toBeUndefined();
  });

  it('does not dismiss again an e-mail the user restored when an unrelated outflow arrives later', async () => {
    const token = await newToken();
    await post(token, { items: [mpSent(), googlePay()] });
    const mail = store.captures.find((c) => c.package === GM)!;
    expect(mail.status).toBe('DISMISSED');
    mail.status = 'PENDING'; // the user restored it

    await post(token, { items: [mpSent({ text: 'O Pix de R$ 25.00 foi feito para JOAO FICTICIO.', postedAt: '2026-11-15T12:05:00.000Z' })] });
    expect(mail.status).toBe('PENDING');
  });

  it('keeps an e-mail of another amount, of more than five minutes later, or of another household', async () => {
    const token = await newToken();
    await post(token, { items: [mpSent(), googlePay({ text: 'Seu Pix de R$11,00 no Google Pay foi realizado com sucesso.' }), googlePay({ postedAt: '2026-11-15T12:11:00.000Z' })] });
    expect(store.captures.filter((c) => c.package === GM).map((c) => c.status)).toEqual(['PENDING', 'PENDING']);

    store.captures.length = 0;
    await post(token, { items: [mpSent()] });
    const shared = await newToken({ name: 'Outro', householdId: SHARED_ID });
    await post(shared, { items: [googlePay()] });
    expect(store.captures.find((c) => c.package === GM)!.status).toBe('PENDING');
  });
});

describe('payment of bills by a capture (user JWT)', () => {
  const CAPTURE_ID = '9e8d7c6b-5a49-4382-9716-0f1e2d3c4b5a';
  const RECURRING_ID = 'ab1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
  const BANK_ID = 'bc2d3e4f-5a6b-4c7d-9e8f-0a1b2c3d4e5f';
  const PAYMENT_ID = 'cd3e4f5a-6b7c-4d8e-8f9a-1b2c3d4e5f60';
  const url = (path: string, query = '') => `/captures/${CAPTURE_ID}/${path}${query}`;

  it('GET /captures/:id/payment-options answers the options of the personal household', async () => {
    const res = await app.inject({ method: 'GET', url: url('payment-options'), headers: userJwt() });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ eligible: true, day: '2026-12-02' });
    expect(capturePayment.options).toHaveBeenCalledWith(PERSONAL_ID, CAPTURE_ID);
  });

  it('GET options of a household the caller is not a member of is a 403', async () => {
    const res = await app.inject({ method: 'GET', url: url('payment-options', '?householdId=dd1f4c74-2b2a-4c5a-8c7b-8f8c3d4e5f60'), headers: userJwt() });
    expect(res.statusCode).toBe(403);
    expect(capturePayment.options).not.toHaveBeenCalled();
  });

  it('POST /captures/:id/confirm-payment writes (201) or only links rows already paid (200)', async () => {
    const pay = await app.inject({
      method: 'POST', url: url('confirm-payment'), headers: userJwt(),
      payload: { sourceAccountId: BANK_ID, date: '2026-12-02', items: [{ kind: 'recurrence', recurringId: RECURRING_ID, amount: 10 }] },
    });
    expect(pay.statusCode).toBe(201);
    expect(capturePayment.confirm).toHaveBeenCalledWith({ householdId: PERSONAL_ID, userId: USER_ID }, CAPTURE_ID, expect.objectContaining({ items: [expect.objectContaining({ kind: 'recurrence' })] }));

    capturePayment.confirm.mockResolvedValueOnce({ created: false, capture: { id: 'c', status: 'CONFIRMED', transactionId: PAYMENT_ID }, transactionIds: [PAYMENT_ID], transaction: { id: PAYMENT_ID } } as never);
    const link = await app.inject({ method: 'POST', url: url('confirm-payment'), headers: userJwt(), payload: { date: '2026-12-02', items: [{ kind: 'existing', transactionId: PAYMENT_ID }] } });
    expect(link.statusCode).toBe(200);
    expect(link.json().data).toMatchObject({ transactionIds: [PAYMENT_ID] });
  });

  it('refuses a body without items (400) and a VIEWER (403)', async () => {
    expect((await app.inject({ method: 'POST', url: url('confirm-payment'), headers: userJwt(), payload: { date: '2026-12-02', items: [] } })).statusCode).toBe(400);
    store.members.set(`${SHARED_ID}:${USER_ID}`, 'VIEWER');
    const viewer = await app.inject({ method: 'POST', url: url('confirm-payment', `?householdId=${SHARED_ID}`), headers: userJwt(), payload: { date: '2026-12-02', items: [{ kind: 'existing', transactionId: PAYMENT_ID }] } });
    expect(viewer.statusCode).toBe(403);
    expect(capturePayment.confirm).not.toHaveBeenCalled();
  });
});

describe('POST /captures answers the backlog of the Caixa (P50 10)', () => {
  const waiting = (n: number, householdId: string, createdAt = new Date()) => {
    for (let i = 0; i < n; i++) {
      store.captures.push({ householdId, userId: USER_ID, dedupKey: `old-${householdId}-${i}`, status: 'PENDING', createdAt });
    }
  };

  it('with the Caixa over the limit the answer brings backlog.overLimit true, so the phone can warn', async () => {
    const token = await newToken();
    waiting(9, PERSONAL_ID);
    const res = await post(token, { items: [item()] });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.backlog).toEqual({ pending: 10, oldestWaitingDays: 0, overLimit: true });
  });

  it('below the limit the backlog says overLimit false, so the phone takes the warning away', async () => {
    const token = await newToken();
    const res = await post(token, { items: [item()] });
    expect(res.json().data.backlog).toEqual({ pending: 1, oldestWaitingDays: 0, overLimit: false });
  });

  it('counts only the household of the token', async () => {
    const token = await newToken();
    waiting(12, SHARED_ID);
    const res = await post(token, { items: [item()] });
    expect(res.json().data.backlog.pending).toBe(1);
  });

  it('a failure reading the backlog never fails the intake: the answer goes out without it', async () => {
    const { prisma } = await import('../../shared/db/prisma.js');
    vi.mocked(prisma.capturedNotification.aggregate).mockRejectedValueOnce(new Error('db hiccup'));
    const token = await newToken();
    const res = await post(token, { items: [item()] });
    expect(res.statusCode).toBe(200);
    expect(store.captures).toHaveLength(1);
    expect(res.json().data.results[0].status).toBe('created');
    expect(res.json().data.backlog).toBeUndefined();
  });
});
