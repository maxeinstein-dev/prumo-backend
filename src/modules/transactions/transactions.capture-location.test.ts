import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

const HOUSEHOLD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_HOUSEHOLD = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const ENTRY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FIRST_PAID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

// The rows the GET reads: the entry and the captures that may have become it. Invented points only.
const store = vi.hoisted(() => ({ captures: [] as Row[] }));

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((alt) => matches(row, alt));
    // A capture confirmed as the payment of several entries: `payments` holds the ids of the entries it paid
    if (key === 'payments') return ((row.payments as string[] | undefined) ?? []).includes((cond as { some: { transactionId: string } }).some.transactionId);
    if (cond && typeof cond === 'object' && 'not' in cond) return (row[key] ?? null) !== (cond as { not: unknown }).not;
    return (row[key] ?? null) === cond;
  });

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(async () => ({})),
  requireEditor: vi.fn(async () => ({})),
  ensurePersonalHousehold: vi.fn(async () => HOUSEHOLD),
  getUserByFirebaseUid: vi.fn(),
}));
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    transaction: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        householdId: HOUSEHOLD,
        type: 'EXPENSE',
        amount: { toNumber: () => 23.75 },
        description: 'Compra teste',
        splits: [],
      })),
      // P48 01: the detail also reads the refunds of the row (none here)
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
    },
    capturedNotification: {
      findFirst: vi.fn(async ({ where, select }: { where: Row; select: Record<string, boolean> }) => {
        const row = store.captures.find((c) => matches(c, where));
        return row ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : null;
      }),
    },
  },
}));

const capture = (extra: Row): Row => ({
  householdId: HOUSEHOLD,
  transactionId: ENTRY,
  latitude: null,
  longitude: null,
  locationAccuracyM: null,
  locatedAt: null,
  locationAddress: null,
  ...extra,
});

let app: FastifyInstance;
beforeAll(async () => {
  const { errorHandler } = await import('../../shared/errors/error-handler.js');
  const { transactionRoutes } = await import('./transactions.routes.js');
  app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(transactionRoutes, { prefix: '/transactions' });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  store.captures = [];
});

const read = async () => {
  const res = await app.inject({ method: 'GET', url: `/transactions/${ENTRY}`, headers: { authorization: 'Bearer test' } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as Row;
};

describe('GET /transactions/:id answers where the phone was for an entry born from a capture (P46)', () => {
  it('an entry confirmed from a capture with a location carries that location', async () => {
    store.captures.push(capture({ latitude: -10.123456, longitude: -30.654321, locationAccuracyM: 12, locatedAt: new Date('2026-11-09T12:01:04.000Z'), locationAddress: 'Rua Ficticia, Bairro Inventado' }));
    const data = await read();
    expect(data.captureLocation).toEqual({ latitude: -10.123456, longitude: -30.654321, accuracyMeters: 12, locatedAt: '2026-11-09T12:01:04.000Z', address: 'Rua Ficticia, Bairro Inventado' });
  });

  it('an entry with no capture behind it carries no location', async () => {
    const data = await read();
    expect(data.captureLocation).toBeNull();
  });

  it('an entry from a capture without a location carries no location', async () => {
    store.captures.push(capture({}));
    const data = await read();
    expect(data.captureLocation).toBeNull();
  });

  it('a capture of another household pointing at the entry is never read', async () => {
    store.captures.push(capture({ householdId: OTHER_HOUSEHOLD, latitude: -10.5, longitude: -30.5 }));
    const data = await read();
    expect(data.captureLocation).toBeNull();
  });

  it('a capture without a location does not hide the one that has it', async () => {
    store.captures.push(capture({}), capture({ latitude: -10.25, longitude: -30.75 }));
    const data = await read();
    expect(data.captureLocation).toEqual({ latitude: -10.25, longitude: -30.75, accuracyMeters: null, locatedAt: null, address: null });
  });

  it('every entry a capture paid carries its location, not only the first one it points at', async () => {
    store.captures.push(capture({ transactionId: FIRST_PAID, payments: [FIRST_PAID, ENTRY], latitude: -10.375, longitude: -30.125 }));
    const data = await read();
    expect(data.captureLocation).toEqual({ latitude: -10.375, longitude: -30.125, accuracyMeters: null, locatedAt: null, address: null });
  });
});
