import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  env: { AUTH_MODE: 'local', AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_TOKEN_TTL_HOURS: 1, AUTH_ALLOW_REGISTRATION: true, AUTH_FIREBASE_WEB_API_KEY: undefined as string | undefined },
  isLocalAuth: true,
  isProduction: false,
    isDevelopment: false,
}));

type Row = Record<string, unknown>;

// P27 L3: the device routes, on the same in-memory stand-in as captures.drafts.test.ts.
// An in-memory stand-in for the tables the drafts routes touch.
const store = vi.hoisted(() => ({
  captures: [] as Row[],
  rules: [] as Row[],
  cardRules: [] as Row[],
  accounts: [] as Row[],
  transactions: [] as Row[],
  history: [] as Row[], // past transactions read for the category hint
  invoicePayments: [] as Row[], // invoice payments already written (the query without a type filter)
  occurrences: [] as Row[], // occurrences of recurrences (the query on recurringTransactionId)
  events: [] as Row[], // occurrences not generated yet (cash-flow recurrenceEvents)
  invoices: {} as Record<string, Row>, // open invoices by `${cardId}:${month}` (calculateCreditCardInvoice)
  recurrences: [] as Row[],
  customCategories: [] as Row[],
  members: new Map<string, string>(), // `${householdId}:${userId}` -> role
  devices: [] as Row[], // device tokens (P27 L3)
  personalHousehold: { id: '' },
  beforeCreate: null as null | (() => void),
  createCalls: 0,
}));

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((alt) => matches(row, alt));
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return (cond as { in: unknown[] }).in.includes(row[key]);
      if ('lt' in cond) return typeof row[key] === 'number' && (row[key] as number) < (cond as { lt: number }).lt;
      if ('gte' in cond || 'lte' in cond) {
        const value = row[key] instanceof Date ? (row[key] as Date).getTime() : NaN;
        const { gte, lte } = cond as { gte?: Date; lte?: Date };
        return (!gte || value >= gte.getTime()) && (!lte || value <= lte.getTime());
      }
      return false;
    }
    return (row[key] ?? null) === cond;
  });

const captureOps = {
  findFirst: vi.fn(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) => {
    const row = store.captures.find((c) => matches(c, where));
    return row ? pick(row, select) : null;
  }),
  findMany: vi.fn(async ({ where, orderBy, cursor, skip, take, select }: { where: Row; orderBy: Row[]; cursor?: { id: string }; skip?: number; take: number; select?: Record<string, boolean> }) => {
    void orderBy;
    let rows = store.captures
      .filter((c) => matches(c, where))
      .sort((a, b) => (b.postedAt as Date).getTime() - (a.postedAt as Date).getTime() || String(b.id).localeCompare(String(a.id)));
    if (cursor) rows = rows.slice(rows.findIndex((r) => r.id === cursor.id) + (skip ?? 0));
    return rows.slice(0, take).map((r) => pick(r, select));
  }),
  count: vi.fn(async ({ where }: { where: Row }) => store.captures.filter((c) => matches(c, where)).length),
  updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
    const rows = store.captures.filter((c) => matches(c, where));
    rows.forEach((r) => Object.assign(r, data));
    return { count: rows.length };
  }),
};

function pick(row: Row, select?: Record<string, boolean>) {
  return select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row };
}

const ruleOps = {
  findMany: vi.fn(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) =>
    store.rules
      .filter((r) => matches(r, where))
      .sort((a, b) => String(a.package).localeCompare(String(b.package)) || String(a.kind).localeCompare(String(b.kind)))
      .map((r) => pick(r, select))),
  deleteMany: vi.fn(async ({ where }: { where: Row }) => {
    const before = store.rules.length;
    store.rules = store.rules.filter((r) => !matches(r, where));
    return { count: before - store.rules.length };
  }),
  createMany: vi.fn(async ({ data }: { data: Row[] }) => {
    store.rules.push(...data);
    return { count: data.length };
  }),
};

const cardRuleOps = {
  findMany: vi.fn(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) =>
    store.cardRules
      .filter((r) => matches(r, where))
      .sort((a, b) => String(a.package).localeCompare(String(b.package)) || String(a.cardLast4).localeCompare(String(b.cardLast4)))
      .map((r) => pick(r, select))),
  deleteMany: vi.fn(async ({ where }: { where: Row }) => {
    const before = store.cardRules.length;
    store.cardRules = store.cardRules.filter((r) => !matches(r, where));
    return { count: before - store.cardRules.length };
  }),
  createMany: vi.fn(async ({ data }: { data: Row[] }) => {
    store.cardRules.push(...data);
    return { count: data.length };
  }),
};

const prismaMock = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../shared/config/env.js', () => config);
vi.mock('../../shared/db/prisma.js', () => {
  const prisma = {
    user: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, email: 'ana@example.com', firebaseUid: null })) },
    household: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
    householdMember: {
      findUnique: vi.fn(async ({ where }: { where: { householdId_userId: { householdId: string; userId: string } } }) => {
        const { householdId, userId } = where.householdId_userId;
        const role = store.members.get(`${householdId}:${userId}`);
        return role ? { id: 'm1', householdId, userId, role } : null;
      }),
    },
    deviceToken: {
      findUnique: vi.fn(async ({ where }: { where: { tokenHash: string } }) => store.devices.find((d) => d.tokenHash === where.tokenHash) ?? null),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    capturedNotification: captureOps,
    captureAccountRule: ruleOps,
    captureCardRule: cardRuleOps,
    account: {
      count: vi.fn(async ({ where }: { where: Row }) => store.accounts.filter((a) => matches(a, where)).length),
      // the bank guess of the suggestion reads the active accounts of the household (name and type)
      findMany: vi.fn(async ({ where }: { where: Row }) => store.accounts.filter((a) => matches(a, where))),
    },
    transaction: {
      findFirst: vi.fn(async ({ where }: { where: Row }) => store.transactions.find((t) => matches(t, where)) ?? null),
      // Only the household and the type are honoured; the hint itself must cope with any order and any category.
      findMany: vi.fn(async ({ where, select }: { where: { householdId: string; type?: { in: string[] } | string; recurringTransactionId?: unknown }; select?: Record<string, boolean> }) =>
        where.recurringTransactionId
          ? store.occurrences.filter((t) => t.householdId === where.householdId)
          : typeof where.type === 'object'
          ? store.history.filter((t) => t.householdId === where.householdId && (where.type as { in: string[] }).in.includes(t.type as string)).map((t) => pick(t, select))
          : store.invoicePayments.filter((t) => t.householdId === where.householdId).map((t) => pick(t, select))),
    },
    recurringTransaction: {
      findMany: vi.fn(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) =>
        store.recurrences.filter((r) => matches(r, where)).map((r) => pick(r, select))),
    },
    category: {
      findMany: vi.fn(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) =>
        store.customCategories.filter((c) => matches(c, where)).map((c) => pick(c, select))),
    },
    $queryRaw: vi.fn(async () => []),
    // Interactive transactions: roll the rule table back when the callback throws.
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const snapshot = [...store.rules];
      const cardSnapshot = [...store.cardRules];
      try {
        return await fn(prismaMock.current);
      } catch (error) {
        store.rules = snapshot;
        store.cardRules = cardSnapshot;
        throw error;
      }
    }),
  };
  prismaMock.current = prisma;
  return { prisma };
});
vi.mock('../dashboard/cash-flow.loader.js', () => ({ recurrenceEvents: vi.fn(async () => store.events) }));
vi.mock('../households/households.service.js', () => ({
  getOrCreatePersonalHousehold: vi.fn(async () => store.personalHousehold),
}));
vi.mock('../../shared/config/firebase.js', () => ({
  getFirebaseAuth: () => ({ verifyIdToken: vi.fn().mockRejectedValue(new Error('not a Firebase token')) }),
}));

// createTransaction is replaced by a stand-in that honours what confirm relies on: the (householdId, sourceRef)
// unique constraint (P2002 for the loser) and the in-transaction hook, which runs before the row becomes visible.
vi.mock('../transactions/transactions.service.js', () => ({
  calculateCreditCardInvoice: vi.fn(async (cardId: string, month: string) => {
    const data = store.invoices[`${cardId}:${month}`];
    if (!data) throw new Error('no invoice');
    return { data };
  }),
  createTransaction: vi.fn(async (input: Row, _userId: string, hooks?: { inTransaction?: (tx: unknown, created: { id: string }) => Promise<void> }) => {
    store.createCalls += 1;
    await Promise.resolve(); // lets a concurrent confirm get past its own pre-check first
    store.beforeCreate?.();
    if (input.sourceRef && store.transactions.some((t) => t.householdId === input.householdId && t.sourceRef === input.sourceRef)) {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    }
    const row = { id: `00000000-0000-4000-8000-${String(store.transactions.length + 1).padStart(12, '0')}`, ...input };
    const before = store.captures.map((c) => ({ ...c }));
    try {
      await hooks?.inTransaction?.(prismaMock.current, row);
    } catch (error) {
      store.captures = before; // the hook failed: the database transaction rolls back
      throw error;
    }
    store.transactions.push(row);
    return row;
  }),
  // createTransfer stand-in: the same (householdId, sourceRef) unique constraint and in-transaction hook as createTransaction.
  createTransfer: vi.fn(async (input: Row, hooks?: { inTransaction?: (tx: unknown, created: { id: string }) => Promise<void> }) => {
    store.createCalls += 1;
    await Promise.resolve();
    store.beforeCreate?.();
    if (input.fromAccountId === input.toAccountId) throw Object.assign(new Error('Cannot transfer to the same account'), { statusCode: 400, code: 'TRANSFER_SAME_ACCOUNT' });
    if (input.sourceRef && store.transactions.some((t) => t.householdId === input.householdId && t.sourceRef === input.sourceRef)) {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    }
    const row = { id: `00000000-0000-4000-8000-${String(store.transactions.length + 1).padStart(12, '0')}`, type: 'TRANSFER', ...input };
    const before = store.captures.map((c) => ({ ...c }));
    try {
      await hooks?.inTransaction?.(prismaMock.current, row);
    } catch (error) {
      store.captures = before;
      throw error;
    }
    store.transactions.push(row);
    return row;
  }),
  getTransactionWithHousehold: vi.fn(async (id: string, householdId: string) => {
    const row = store.transactions.find((t) => t.id === id && t.householdId === householdId);
    if (!row) throw Object.assign(new Error('Transaction not found'), { statusCode: 404, code: 'TRANSACTION_NOT_FOUND' });
    return { ...row };
  }),
}));

const { captureRoutes, buildSuggestion } = await import('./index.js');
const { PARSER_VERSION } = await import('./parsers/index.js');
const { generateDeviceToken, hashDeviceToken } = await import('../devices/index.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { signJwt } = await import('../auth/local.service.js');
const { createTransaction } = await import('../transactions/transactions.service.js');

const USER_ID = '6f1c1f0e-8a49-4c53-9c06-3f0a1d1c2b11';
const VIEWER_ID = '7a2d2f1f-9b5a-4d64-8d17-4a1b2e2d3c22';
const OUTSIDER_ID = '8b3e3a2a-0c6b-4e75-9e28-5b2c3f3e4d33';
const PERSONAL_ID = 'bb9d2a52-0f0e-4a3e-a0f5-6d6a1b2c3d4e';
const OTHER_HOUSEHOLD_ID = 'cc0e3b63-1a1f-4b4f-b1a6-7e7b2c3d4e5f';
const ACCOUNT_ID = 'dd1f4c74-2b2a-4c5a-8c7b-8f8c3d4e5f60';
const CARD_ID = 'ee205d85-3c3b-4d6b-9d8c-9a9d4e5f6071';
const FOREIGN_ACCOUNT_ID = 'ff316e96-4d4c-4e7c-8e9d-ab0e5f607182';
const PKG = 'com.example.bank';

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(captureRoutes, { prefix: '/captures' });
});
afterAll(() => app.close());

const capId = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
function addCapture(n: number, over: Row = {}): Row {
  const row: Row = {
    id: capId(n), householdId: PERSONAL_ID, userId: USER_ID, package: PKG, title: 'Compra aprovada', text: `Compra de R$ ${n},00 em LOJA ${n}`,
    postedAt: new Date(Date.UTC(2026, 10, 9, 12, n)), dedupKey: `key${n}`.padEnd(40, '0'), status: 'PENDING', parsed: null, transactionId: null, ...over,
  };
  store.captures.push(row);
  return row;
}

beforeEach(() => {
  store.captures = [];
  store.rules = [];
  store.cardRules = [];
  store.transactions = [];
  store.history = [];
  store.invoicePayments = [];
  store.occurrences = [];
  store.events = [];
  store.invoices = {};
  store.recurrences = [];
  store.customCategories = [];
  store.members.clear();
  store.devices = [];
  store.beforeCreate = null;
  store.createCalls = 0;
  store.personalHousehold = { id: PERSONAL_ID };
  store.accounts = [
    { id: ACCOUNT_ID, householdId: PERSONAL_ID, isActive: true },
    { id: CARD_ID, householdId: PERSONAL_ID, isActive: true },
    { id: FOREIGN_ACCOUNT_ID, householdId: OTHER_HOUSEHOLD_ID, isActive: true },
  ];
  store.members.set(`${PERSONAL_ID}:${USER_ID}`, 'OWNER');
  store.members.set(`${PERSONAL_ID}:${VIEWER_ID}`, 'VIEWER');
  store.members.set(`${OTHER_HOUSEHOLD_ID}:${OUTSIDER_ID}`, 'OWNER');
  vi.clearAllMocks();
});

const as = (id = USER_ID) => ({ authorization: `Bearer ${signJwt(id, 'ana@example.com')}` });
const confirmBody = (over: Row = {}) => ({
  type: 'EXPENSE', accountId: CARD_ID, categoryName: 'FOOD', amount: 12.5, description: 'Loja de teste', date: '2026-11-09', ...over,
});
const get = (url: string, headers = as()) => app.inject({ method: 'GET', url, headers });
const postTo = (url: string, payload?: unknown, headers = as()) => app.inject({ method: 'POST', url, headers, payload: payload as object });
const put = (payload: unknown, headers = as(), url = '/captures/account-rules') => app.inject({ method: 'PUT', url, headers, payload: payload as object });
const confirm = (n: number, body: Row = confirmBody(), headers = as()) => postTo(`/captures/${capId(n)}/confirm`, body, headers);


// ---- P27 L3: the buttons of the phone notice ------------------------------------------------------------------------

/** A device token of `userId` in `householdId`; returns the Authorization header. */
function device(userId = USER_ID, householdId = PERSONAL_ID, over: Row = {}) {
  const token = generateDeviceToken();
  store.devices.push({ id: `dev-${store.devices.length + 1}`, tokenHash: hashDeviceToken(token), userId, householdId, revokedAt: null, lastUsedAt: new Date(), ...over });
  return { authorization: `Bearer ${token}` };
}

/** A dedup key in the real shape (40 hex characters). */
const hexKey = (n: number) => n.toString(16).padStart(40, 'a');

/** A card purchase the server reads in full: the card rule gives the account, the history of the place the category. */
function completeCapture(n: number, over: Row = {}): Row {
  store.cardRules.push({ householdId: PERSONAL_ID, package: PKG, cardLast4: '1234', accountId: CARD_ID });
  store.history.push({ householdId: PERSONAL_ID, type: 'EXPENSE', description: 'PADARIA EXEMPLO', categoryName: 'FOOD', date: new Date(Date.UTC(2026, 9, 1)), createdAt: new Date(Date.UTC(2026, 9, 1)) });
  return addCapture(n, {
    dedupKey: hexKey(n),
    parserVersion: PARSER_VERSION,
    parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 1250, merchant: 'PADARIA EXEMPLO', description: 'PADARIA EXEMPLO', cardLast4: '1234' },
    ...over,
  });
}

const deviceConfirm = (dedupKey: unknown, headers: { authorization: string }, extra: Row = {}) =>
  postTo('/captures/device/confirm', { dedupKey, ...extra }, headers);
const deviceDismiss = (dedupKey: unknown, headers: { authorization: string }, extra: Row = {}) =>
  postTo('/captures/device/dismiss', { dedupKey, ...extra }, headers);

describe('POST /captures/device/confirm', () => {
  it('confirms with the server suggestion only: account of the card, category of the place, local day, paid', async () => {
    const cap = completeCapture(1, { postedAt: new Date('2026-11-10T01:30:00.000Z') });
    const res = await deviceConfirm(cap.dedupKey, device());
    expect(res.statusCode).toBe(201);
    expect(store.transactions).toHaveLength(1);
    expect(store.transactions[0]).toMatchObject({ householdId: PERSONAL_ID, type: 'EXPENSE', accountId: CARD_ID, categoryName: 'FOOD', amount: 12.5, paid: true, description: 'PADARIA EXEMPLO' });
    // 22:30 in São Paulo on the 9th (01:30 UTC on the 10th)
    expect(JSON.stringify(store.transactions[0]!.date)).toContain('2026-11-09');
    expect(cap.status).toBe('CONFIRMED');
  });

  it('with no rule at all, a card purchase from the Nubank app confirms on the only Nubank card of the household', async () => {
    store.accounts = store.accounts.map((a) => (a.id === CARD_ID ? { ...a, name: 'Nubank Cartão', type: 'CREDIT' } : a));
    store.history.push({ householdId: PERSONAL_ID, type: 'EXPENSE', description: 'PADARIA EXEMPLO', categoryName: 'FOOD', date: new Date(Date.UTC(2026, 9, 1)), createdAt: new Date(Date.UTC(2026, 9, 1)) });
    const cap = addCapture(11, {
      dedupKey: hexKey(11),
      package: 'com.nu.production',
      parserVersion: PARSER_VERSION,
      parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 1250, merchant: 'PADARIA EXEMPLO', description: 'PADARIA EXEMPLO', cardLast4: '5678' },
    });
    const res = await deviceConfirm(cap.dedupKey, device());
    expect(res.statusCode).toBe(201);
    expect(store.transactions[0]).toMatchObject({ accountId: CARD_ID, categoryName: 'FOOD' });
  });

  it('refuses any field besides the dedup key: the phone can never choose amount, account or category', async () => {
    const cap = completeCapture(2);
    for (const extra of [{ amount: 9999 }, { accountId: FOREIGN_ACCOUNT_ID }, { categoryName: 'TRAVEL' }, { date: '2026-01-01' }]) {
      expect((await deviceConfirm(cap.dedupKey, device(), extra)).statusCode).toBe(400);
    }
    expect(store.createCalls).toBe(0);
    expect(cap.status).toBe('PENDING');
  });

  it('answers 409 "incomplete" when the suggestion lacks a field, and creates nothing', async () => {
    const cap = addCapture(3, { dedupKey: hexKey(3), parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 1250, merchant: 'LUGAR NOVO EXEMPLO', cardLast4: '9999' } });
    const res = await deviceConfirm(cap.dedupKey, device());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'CAPTURE_INCOMPLETE' });
    expect(store.createCalls).toBe(0);
  });

  it('answers 409 "over limit" above R$ 5.000, and creates nothing', async () => {
    const cap = completeCapture(8, { parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 500001, merchant: 'PADARIA EXEMPLO', description: 'PADARIA EXEMPLO', cardLast4: '1234' } });
    const res = await deviceConfirm(cap.dedupKey, device());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'CAPTURE_OVER_LIMIT' });
    expect(store.createCalls).toBe(0);
  });

  it('answers 409 "bill payment" for an outflow with the value of an invoice payment already written, and creates nothing', async () => {
    store.rules.push({ householdId: PERSONAL_ID, package: PKG, kind: 'PIX_OUT', accountId: ACCOUNT_ID });
    store.history.push({ householdId: PERSONAL_ID, type: 'EXPENSE', description: 'BANCO EMISSOR EXEMPLO', categoryName: 'OTHER_EXPENSES', date: new Date(Date.UTC(2026, 9, 1)), createdAt: new Date(Date.UTC(2026, 9, 1)) });
    store.invoicePayments.push({
      id: 'pay-1', householdId: PERSONAL_ID, amount: { toNumber: () => 25 }, date: new Date(Date.UTC(2026, 10, 9)), description: 'Pagamento de fatura - 2026-11',
      attachmentUrl: null, invoicePaymentAccountId: CARD_ID, invoicePaymentMonth: '2026-11',
    });
    const cap = addCapture(9, {
      dedupKey: hexKey(9), parserVersion: PARSER_VERSION,
      parsed: { kind: 'PIX_OUT', type: 'EXPENSE', amountCents: 2500, amount: 25, merchant: 'BANCO EMISSOR EXEMPLO', description: 'BANCO EMISSOR EXEMPLO' },
    });
    const res = await deviceConfirm(cap.dedupKey, device());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'CAPTURE_BILL_PAYMENT' });
    expect(store.createCalls).toBe(0);

    store.invoicePayments = [];
    // nor when an occurrence of a recurrence (pending, or already paid in the app) has the same value
    store.occurrences = [{ id: 'occ-1', householdId: PERSONAL_ID, type: 'EXPENSE', amount: { toNumber: () => 25 }, date: new Date(Date.UTC(2026, 10, 9)), paid: false, accountId: ACCOUNT_ID, recurringTransactionId: 'rec-1', description: 'Conta de luz' }];
    expect((await deviceConfirm(cap.dedupKey, device())).json().error).toMatchObject({ code: 'CAPTURE_BILL_PAYMENT' });

    store.occurrences = [];
    // nor when it is what is still owed on an open card invoice (paid at the bank's app)
    store.accounts.push({ id: 'card-open', householdId: PERSONAL_ID, isActive: true, type: 'CREDIT', name: 'Cartão Teste' });
    store.invoices = { 'card-open:2026-11': { total: 25, remainingToPay: 25, statementTotal: 25, dueDate: '2026-11-10' } };
    expect((await deviceConfirm(cap.dedupKey, device())).json().error).toMatchObject({ code: 'CAPTURE_BILL_PAYMENT' });
    store.invoices = {};
    store.accounts.pop();

    store.occurrences = []; // with no bill of that value the same outflow is confirmed in one tap
    expect((await deviceConfirm(cap.dedupKey, device())).statusCode).toBe(201);
  });

  it('a second confirm creates nothing more', async () => {
    const cap = completeCapture(4);
    const auth = device();
    expect((await deviceConfirm(cap.dedupKey, auth)).statusCode).toBe(201);
    expect((await deviceConfirm(cap.dedupKey, auth)).statusCode).toBe(200);
    expect(store.transactions).toHaveLength(1);
  });

  it('a capture already dismissed is not confirmed', async () => {
    const cap = completeCapture(5, { status: 'DISMISSED' });
    expect((await deviceConfirm(cap.dedupKey, device())).statusCode).toBe(409);
    expect(store.createCalls).toBe(0);
  });

  it('a device of another household cannot reach the capture (404), nor confirm it', async () => {
    const cap = completeCapture(6);
    expect((await deviceConfirm(cap.dedupKey, device(OUTSIDER_ID, OTHER_HOUSEHOLD_ID))).statusCode).toBe(404);
    expect(cap.status).toBe('PENDING');
  });

  it('takes only a device token: a user login, a revoked token and a viewer device are refused', async () => {
    const cap = completeCapture(7);
    expect((await deviceConfirm(cap.dedupKey, as())).statusCode).toBe(401);
    expect((await deviceConfirm(cap.dedupKey, device(USER_ID, PERSONAL_ID, { revokedAt: new Date() }))).statusCode).toBe(401);
    expect((await deviceConfirm(cap.dedupKey, device(VIEWER_ID))).statusCode).toBe(403);
    expect(store.createCalls).toBe(0);
  });

  it('refuses a dedup key out of shape', async () => {
    for (const key of ['', 'x', 'g'.repeat(40), 123]) expect((await deviceConfirm(key, device())).statusCode).toBe(400);
  });
});

describe('POST /captures/device/dismiss', () => {
  it('dismisses the capture of the device household', async () => {
    const cap = completeCapture(10);
    const res = await deviceDismiss(cap.dedupKey, device());
    expect(res.statusCode).toBe(200);
    expect(cap.status).toBe('DISMISSED');
  });

  it('cannot dismiss a confirmed capture, nor one of another household, nor with extra fields', async () => {
    const confirmed = completeCapture(11, { status: 'CONFIRMED', transactionId: 't-1' });
    expect((await deviceDismiss(confirmed.dedupKey, device())).statusCode).toBe(409);
    const other = completeCapture(12);
    expect((await deviceDismiss(other.dedupKey, device(OUTSIDER_ID, OTHER_HOUSEHOLD_ID))).statusCode).toBe(404);
    expect((await deviceDismiss(other.dedupKey, device(), { status: 'PENDING' })).statusCode).toBe(400);
    expect(other.status).toBe('PENDING');
  });
});
