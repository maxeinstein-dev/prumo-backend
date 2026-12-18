import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P44 L2: `PUT /transactions/:id/payer` converts an expense that already exists: "I paid" -> "a person paid" (the account
 * gets the money back and the person is owed), the way back (the account is debited again), and a change of person.
 * Real PostgreSQL through the real routes, invented data. Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

const USER_ID = randomUUID();

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-test', email: 'teste@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(async () => ({ userId: USER_ID })),
  requireHouseholdMember: vi.fn(async () => ({ userId: USER_ID })),
  ensurePersonalHousehold: vi.fn(),
  getUserByFirebaseUid: vi.fn(async () => ({ id: USER_ID, locale: 'pt-BR' })),
}));

describe.skipIf(!adminUrl)('P44 L2: converter quem pagou uma despesa que já existe', { timeout: 30_000 }, () => {
  const scratch = `prumo_test_p44l2_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let tx: typeof import('./transactions.service.js');
  let people: typeof import('../people/people.service.js');
  const MONTH = '2026-12';
  const headers = { authorization: 'Bearer teste' };

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const mk = (name: string, extra: Record<string, unknown> = {}) =>
      prisma.account.create({
        data: { householdId, name, type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z'), ...extra } as never,
      });
    const account = await mk('Conta Teste');
    const other = await mk('Outra Conta');
    const card = await mk('Cartao Teste', { type: 'CREDIT', creditLimit: 5000, availableLimit: 5000 });
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
    const person2 = await prisma.person.create({ data: { householdId, name: 'Segunda Pessoa' } });
    return { householdId, accountId: account.id, otherAccountId: other.id, cardId: card.id, personId: person.id, person2Id: person2.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** An ordinary paid expense of 40 on the account (balance 1000 -> 960). */
  const expense = async (w: World, extra: Record<string, unknown> = {}) => {
    const res = await app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: { householdId: w.householdId, type: 'EXPENSE', categoryName: 'UTILITIES', amount: 40, description: 'Conta teste', date: '2026-12-05', accountId: w.accountId, ...extra },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as { id: string } & Record<string, unknown>;
  };
  const payer = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: `/transactions/${id}/payer`, headers, payload });
  const balanceOf = async (accountId: string) => (await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).balance.toNumber();
  const availableOf = async (accountId: string) => (await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).availableBalance.toNumber();
  const sharesOf = (transactionId: string) => prisma.transactionShare.findMany({ where: { transactionId } });
  const rowOf = (id: string) => prisma.transaction.findUniqueOrThrow({ where: { id } });
  const personBalance = async (w: World, personId = w.personId) => (await people.listBalances(w.householdId)).find((b) => b.person.id === personId)!;
  const spending = async (householdId: string) => (await tx.getTransactionSummary({ householdId, month: MONTH } as never)).expenses;

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    tx = await import('./transactions.service.js');
    people = await import('../people/people.service.js');
    await prisma.user.create({ data: { id: USER_ID, email: `u-${USER_ID}@example.com`, firebaseUid: `fb-${USER_ID}`, displayName: 'Usuario Teste' } as never });
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    const { transactionRoutes } = await import('./transactions.routes.js');
    const { peopleRoutes, transactionSharesRoutes } = await import('../people/people.routes.js');
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(transactionRoutes, { prefix: '/transactions' });
    await app.register(transactionSharesRoutes, { prefix: '/transactions' });
    await app.register(peopleRoutes, { prefix: '/people' });
    await app.ready();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`);
    await admin.end();
  });

  it('me -> person: the account gets the 40 back (960 -> 1000), the person is owed 40, the spending stays', async () => {
    const w = await world();
    const t = await expense(w);
    expect(await balanceOf(w.accountId)).toBe(960);
    expect(await spending(w.householdId)).toBe(40);

    const res = await payer(t.id, { paidByPersonId: w.personId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ changed: true, transaction: { id: t.id, accountId: null, paid: true, paidByPersonId: w.personId } });

    expect(await balanceOf(w.accountId)).toBe(1000);
    expect(await availableOf(w.accountId)).toBe(1000);
    expect(await rowOf(t.id)).toMatchObject({ accountId: null, paid: true, paidByPersonId: w.personId, type: 'EXPENSE' });
    const shares = await sharesOf(t.id);
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({ personId: w.personId, direction: 'I_OWE_THEM', source: 'payer', strategy: null });
    expect(shares[0]!.amount.toNumber()).toBe(40);
    expect(await personBalance(w)).toMatchObject({ iOwe: 40, balance: -40 });
    expect(await spending(w.householdId)).toBe(40);
  });

  it('person -> me: the account is debited again (1000 -> 960) and the share goes away', async () => {
    const w = await world();
    const t = await expense(w, { accountId: undefined, paidByPersonId: w.personId });
    expect(await balanceOf(w.accountId)).toBe(1000);

    const res = await payer(t.id, { paidByPersonId: null, accountId: w.accountId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ changed: true, transaction: { id: t.id, accountId: w.accountId, paidByPersonId: null } });

    expect(await balanceOf(w.accountId)).toBe(960);
    expect(await availableOf(w.accountId)).toBe(960);
    expect(await rowOf(t.id)).toMatchObject({ accountId: w.accountId, paid: true, paidByPersonId: null });
    expect(await sharesOf(t.id)).toHaveLength(0);
    expect((await personBalance(w)).balance).toBe(0);
    expect(await spending(w.householdId)).toBe(40);
  });

  it('person -> me needs an account, an ordinary one: not a card, not one that does not exist', async () => {
    const w = await world();
    const t = await expense(w, { accountId: undefined, paidByPersonId: w.personId });
    const noAccount = await payer(t.id, { paidByPersonId: null });
    expect(noAccount.statusCode).toBe(400);
    expect(noAccount.json().error.code).toBe('PAYER_ACCOUNT_REQUIRED');
    const toCard = await payer(t.id, { paidByPersonId: null, accountId: w.cardId });
    expect(toCard.statusCode).toBe(400);
    expect(toCard.json().error.code).toBe('PAYER_BACK_TO_CARD');
    expect((await payer(t.id, { paidByPersonId: null, accountId: randomUUID() })).statusCode).toBeGreaterThanOrEqual(400);
    expect(await rowOf(t.id)).toMatchObject({ accountId: null, paidByPersonId: w.personId });
    expect(await sharesOf(t.id)).toHaveLength(1);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  it('me -> person refuses an account sent along (the conversion decides the account)', async () => {
    const w = await world();
    const t = await expense(w);
    const res = await payer(t.id, { paidByPersonId: w.personId, accountId: w.accountId });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PAYER_NO_ACCOUNT');
    expect(await balanceOf(w.accountId)).toBe(960);
  });

  it('changing the person moves the share and keeps the balances of the accounts', async () => {
    const w = await world();
    const t = await expense(w, { accountId: undefined, paidByPersonId: w.personId });
    const res = await payer(t.id, { paidByPersonId: w.person2Id });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.changed).toBe(true);

    expect(await rowOf(t.id)).toMatchObject({ accountId: null, paidByPersonId: w.person2Id });
    const shares = await sharesOf(t.id);
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({ personId: w.person2Id, direction: 'I_OWE_THEM', source: 'payer' });
    expect(shares[0]!.amount.toNumber()).toBe(40);
    expect((await personBalance(w)).balance).toBe(0);
    expect((await personBalance(w, w.person2Id)).balance).toBe(-40);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  it('is idempotent: the same person again answers 200, changes nothing and gives the money back once', async () => {
    const w = await world();
    const t = await expense(w);
    expect((await payer(t.id, { paidByPersonId: w.personId })).statusCode).toBe(200);
    const again = await payer(t.id, { paidByPersonId: w.personId });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().data.changed).toBe(false);
    expect(await balanceOf(w.accountId)).toBe(1000);
    expect(await sharesOf(t.id)).toHaveLength(1);

    // already "I paid" with the same account: nothing either
    const mine = await expense(w);
    expect(await balanceOf(w.accountId)).toBe(960);
    const same = await payer(mine.id, { paidByPersonId: null, accountId: w.accountId });
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json().data.changed).toBe(false);
    expect(await balanceOf(w.accountId)).toBe(960);
  });

  it('two simultaneous conversions give the money back once, in both directions', async () => {
    const w = await world();
    const t = await expense(w);
    const results = await Promise.all([payer(t.id, { paidByPersonId: w.personId }), payer(t.id, { paidByPersonId: w.personId })]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(results.map((r) => r.json().data.changed).sort()).toEqual([false, true]);
    expect(await balanceOf(w.accountId)).toBe(1000);
    expect(await sharesOf(t.id)).toHaveLength(1);

    const back = await Promise.all([payer(t.id, { paidByPersonId: null, accountId: w.accountId }), payer(t.id, { paidByPersonId: null, accountId: w.accountId })]);
    expect(back.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(back.map((r) => r.json().data.changed).sort()).toEqual([false, true]);
    expect(await balanceOf(w.accountId)).toBe(960);
    expect(await sharesOf(t.id)).toHaveLength(0);
  });

  it('dryRun shows the change by account and the share that would be created, and writes nothing', async () => {
    const w = await world();
    const t = await expense(w);
    const res = await payer(t.id, { paidByPersonId: w.personId, dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({
      dryRun: true,
      changed: true,
      accounts: [{ accountId: w.accountId, name: 'Conta Teste', before: 960, after: 1000 }],
      share: { personId: w.personId, direction: 'I_OWE_THEM', amount: 40 },
    });
    expect(await balanceOf(w.accountId)).toBe(960);
    expect(await rowOf(t.id)).toMatchObject({ accountId: w.accountId, paidByPersonId: null });
    expect(await sharesOf(t.id)).toHaveLength(0);

    const mine = await expense(w, { accountId: undefined, paidByPersonId: w.personId });
    const back = await payer(mine.id, { paidByPersonId: null, accountId: w.otherAccountId, dryRun: true });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().data).toMatchObject({ dryRun: true, accounts: [{ accountId: w.otherAccountId, before: 1000, after: 960 }], share: null });
    expect(await balanceOf(w.otherAccountId)).toBe(1000);
    expect(await sharesOf(mine.id)).toHaveLength(1);
  });

  it('dryRun of the same person is "nothing changes"', async () => {
    const w = await world();
    const t = await expense(w, { accountId: undefined, paidByPersonId: w.personId });
    const res = await payer(t.id, { paidByPersonId: w.personId, dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ dryRun: true, changed: false, accounts: [] });
  });

  it('a pending one (paid=false): converting moves no balance and creates no share, and coming back moves none either', async () => {
    const w = await world();
    const t = await expense(w, { paid: false });
    expect(await balanceOf(w.accountId)).toBe(1000);

    const res = await payer(t.id, { paidByPersonId: w.personId });
    expect(res.statusCode, res.body).toBe(200);
    expect(await rowOf(t.id)).toMatchObject({ accountId: null, paid: false, paidByPersonId: w.personId });
    expect(await sharesOf(t.id)).toHaveLength(0);
    expect(await balanceOf(w.accountId)).toBe(1000);

    const back = await payer(t.id, { paidByPersonId: null, accountId: w.accountId });
    expect(back.statusCode, back.body).toBe(200);
    expect(await rowOf(t.id)).toMatchObject({ accountId: w.accountId, paid: false, paidByPersonId: null });
    expect(await sharesOf(t.id)).toHaveLength(0);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  describe('refusals (the row and the balances stay as they were)', () => {
    const settle = async (w: World, id: string) => {
      const row = await rowOf(id);
      await prisma.settlement.create({ data: { householdId: w.householdId, personId: w.personId, direction: 'PAID', amount: 40, date: row.date, transactionId: id } });
    };
    const capture = async (w: World, id: string) =>
      prisma.capturedNotification.create({
        data: { householdId: w.householdId, userId: USER_ID, package: 'com.banco.teste', text: 'Pix de teste', postedAt: new Date('2026-12-05T12:00:00Z'), dedupKey: randomUUID().slice(0, 30), transactionId: id },
      });

    const cases: Array<[string, number, string, (w: World, id: string) => Promise<void>]> = [
      ['a row from the bank (OFX sourceRef)', 409, 'PAYER_FROM_BANK', async (_w, id) => void (await prisma.transaction.update({ where: { id }, data: { sourceRef: 'ofx:teste:abc' } }))],
      ['a row from the bank (Pluggy sourceRef)', 409, 'PAYER_FROM_BANK', async (_w, id) => void (await prisma.transaction.update({ where: { id }, data: { sourceRef: 'pluggy:teste:abc' } }))],
      ['a row from a notification (notif: sourceRef)', 409, 'PAYER_FROM_BANK', async (_w, id) => void (await prisma.transaction.update({ where: { id }, data: { sourceRef: 'notif:teste:abc' } }))],
      ['a row with an external ref', 409, 'PAYER_FROM_BANK', async (w, id) => void (await prisma.transactionExternalRef.create({ data: { householdId: w.householdId, transactionId: id, ref: 'ofx-card:teste' } }))],
      ['a row with a confirmed capture payment', 409, 'PAYER_FROM_BANK', async (w, id) => {
        const cap = await capture(w, id);
        await prisma.capturePayment.create({ data: { householdId: w.householdId, captureId: cap.id, transactionId: id } });
      }],
      ['a row a capture created', 409, 'PAYER_FROM_BANK', async (w, id) => void (await capture(w, id))],
      ['a row linked to a settlement', 409, 'PAYER_LINKED_TO_SETTLEMENT', async (w, id) => settle(w, id)],
      ['a row with a split among people', 409, 'PAYER_HAS_SPLIT', async (w, id) => {
        await prisma.transactionShare.create({ data: { householdId: w.householdId, transactionId: id, personId: w.person2Id, direction: 'THEY_OWE_ME', amount: 10, source: 'manual', strategy: 'exact' } });
      }],
      ['a row split among members', 409, 'PAYER_HAS_SPLIT', async (_w, id) => void (await prisma.transaction.update({ where: { id }, data: { isSplit: true } }))],
      ['an installment', 400, 'PAYER_INSTALLMENT', async (_w, id) => void (await prisma.transaction.update({ where: { id }, data: { installmentId: 'serie-teste', installmentNumber: 1, totalInstallments: 3 } }))],
      ['the payment of an invoice', 400, 'PAYER_INVOICE_PAYMENT', async (w, id) => void (await prisma.transaction.update({ where: { id }, data: { invoicePaymentAccountId: w.cardId, invoicePaymentMonth: '2026-12' } }))],
    ];
    for (const [label, status, code, prepare] of cases) {
      it(`me -> person refuses ${label}`, async () => {
        const w = await world();
        const t = await expense(w);
        await prepare(w, t.id);
        const before = await rowOf(t.id);
        const sharesBefore = (await sharesOf(t.id)).length;

        const res = await payer(t.id, { paidByPersonId: w.personId });
        expect(res.statusCode, res.body).toBe(status);
        expect(res.json().error.code).toBe(code);
        expect(await balanceOf(w.accountId)).toBe(960);
        expect(await rowOf(t.id)).toMatchObject({ accountId: before.accountId, paid: before.paid, paidByPersonId: null });
        expect(await sharesOf(t.id)).toHaveLength(sharesBefore);
        // the dry run refuses for the same reason
        expect((await payer(t.id, { paidByPersonId: w.personId, dryRun: true })).statusCode).toBe(status);
      });
    }

    it('me -> person refuses a card purchase, an income, an inactive person, "you" and a person of another household', async () => {
      const w = await world();
      const other = await world();
      const onCard = await expense(w, { accountId: w.cardId });
      const t = await expense(w);
      const cardRes = await payer(onCard.id, { paidByPersonId: w.personId });
      expect(cardRes.statusCode).toBe(400);
      expect(cardRes.json().error.code).toBe('PAYER_CARD_PURCHASE');

      const income = await app.inject({
        method: 'POST',
        url: '/transactions',
        headers,
        payload: { householdId: w.householdId, type: 'INCOME', categoryName: 'SALARY', amount: 50, date: '2026-12-05', accountId: w.accountId },
      });
      expect(income.statusCode, income.body).toBe(201);
      const incomeRes = await payer(income.json().data.id, { paidByPersonId: w.personId });
      expect(incomeRes.statusCode).toBe(400);
      expect(incomeRes.json().error.code).toBe('PAYER_ONLY_EXPENSE');

      const inactive = await prisma.person.create({ data: { householdId: w.householdId, name: 'Pessoa Inativa', isActive: false } });
      const inactiveRes = await payer(t.id, { paidByPersonId: inactive.id });
      expect(inactiveRes.statusCode).toBe(400);
      // the app shows the name from params, never the English sentence
      expect(inactiveRes.json().error).toMatchObject({ code: 'PAYER_PERSON_INACTIVE', params: { name: 'Pessoa Inativa' } });
      const self = await prisma.person.create({ data: { householdId: w.householdId, name: 'Eu Teste', userId: USER_ID } });
      const selfRes = await payer(t.id, { paidByPersonId: self.id });
      expect(selfRes.statusCode, selfRes.body).toBe(400);
      expect(selfRes.json().error.code).toBe('PERSON_IS_SELF');
      expect((await payer(t.id, { paidByPersonId: other.personId })).statusCode).toBe(404);
      expect((await payer(randomUUID(), { paidByPersonId: w.personId })).statusCode).toBe(404);

      expect(await rowOf(t.id)).toMatchObject({ accountId: w.accountId, paidByPersonId: null });
      expect(await balanceOf(w.accountId)).toBe(1010); // 1000 - 40 (`t`) + 50 (the income); the card purchase is on the card
    });

    it('changing the person refuses an inactive one and keeps the share', async () => {
      const w = await world();
      const t = await expense(w, { accountId: undefined, paidByPersonId: w.personId });
      const inactive = await prisma.person.create({ data: { householdId: w.householdId, name: 'Pessoa Inativa', isActive: false } });
      expect((await payer(t.id, { paidByPersonId: inactive.id })).statusCode).toBe(400);
      expect((await sharesOf(t.id)).map((s) => s.personId)).toEqual([w.personId]);
    });

    it('the body is checked: a payer must be an id or null', async () => {
      const w = await world();
      const t = await expense(w);
      expect((await payer(t.id, { paidByPersonId: 'abc' })).statusCode).toBe(400);
      expect((await payer(t.id, {})).statusCode).toBe(400);
    });
  });
});
