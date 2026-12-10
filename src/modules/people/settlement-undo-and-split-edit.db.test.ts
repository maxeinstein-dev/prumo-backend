import { execSync } from 'node:child_process';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P37 L2: (1) undoing a settlement can also delete the entry it is linked to, so the account and the person go back
 * to how they were before the settlement; (2) editing the amount of a split purchase recalculates the parts when the
 * split is proportional (half, percent, shares, equal) and says so when it cannot (exact). Real PostgreSQL, invented
 * data. Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL). Today is 2026-12-10.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
  getUserByFirebaseUid: vi.fn(),
}));

describe.skipIf(!adminUrl)('P37 L2: undo a settlement and edit a split purchase', () => {
  const scratch = `prumo_test_p37l2_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('../transactions/transactions.service.js');
  let settlements: typeof import('./settlements.service.js');
  let shares: typeof import('./shares.service.js');
  let people: typeof import('./people.service.js');
  let app: FastifyInstance;
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const account = await prisma.account.create({
      data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z') } as never,
    });
    const ana = await prisma.person.create({ data: { householdId, name: 'Ana Teste' } });
    const caio = await prisma.person.create({ data: { householdId, name: 'Caio Teste' } });
    const expense = (amount: number) =>
      tx.createTransaction({ householdId, accountId: account.id, type: 'EXPENSE' as never, categoryName: 'GROCERIES', amount, description: 'Compra teste', date: day('2026-12-04'), paid: true, isSplit: false } as never);
    return { householdId, accountId: account.id, anaId: ana.id, caioId: caio.id, expense };
  };
  const balanceOf = async (accountId: string) => (await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).balance.toNumber();
  const owes = async (householdId: string, personId: string) => (await people.listBalances(householdId)).find((p) => p.id === personId)!;
  const patch = async (id: string, body: Record<string, unknown>) => {
    const res = await app.inject({ method: 'PATCH', url: `/transactions/${id}`, payload: body });
    return { status: res.statusCode, data: res.json().data as Record<string, any> };
  };
  const split = (w: { householdId: string }, id: string, strategy: 'percent' | 'exact' | 'equal', entries: Array<Record<string, unknown>>) =>
    shares.putTransactionShares(w.householdId, id, { direction: 'THEY_OWE_ME', strategy, entries } as never);
  const sharesOf = async (id: string) =>
    (await prisma.transactionShare.findMany({ where: { transactionId: id }, orderBy: { createdAt: 'asc' } })).map((s) => ({ personId: s.personId, amount: s.amount.toNumber() }));

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    tx = await import('../transactions/transactions.service.js');
    settlements = await import('./settlements.service.js');
    shares = await import('./shares.service.js');
    people = await import('./people.service.js');
    const { transactionRoutes } = await import('../transactions/transactions.routes.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(transactionRoutes, { prefix: '/transactions' });
    await app.ready();
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await app?.close();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    await admin.end();
  });

  describe('undo a settlement', () => {
    const received = async (w: Awaited<ReturnType<typeof world>>) => {
      const purchase = await w.expense(120);
      await split(w, purchase.id, 'percent', [{ personId: w.anaId, percent: 50 }]);
      const before = { balance: await balanceOf(w.accountId), ana: await owes(w.householdId, w.anaId) };
      const settlement = await settlements.createSettlement(w.householdId, w.anaId, {
        householdId: w.householdId, direction: 'RECEIVED', amount: 50, date: '2026-12-08', createTransaction: { accountId: w.accountId },
      } as never);
      return { before, settlement };
    };

    it('with deleteTransaction the entry is deleted too: the account and the person are back to before the settlement', async () => {
      const w = await world();
      const { before, settlement } = await received(w);
      expect(await balanceOf(w.accountId)).toBe(before.balance + 50);

      await settlements.deleteSettlement(w.householdId, settlement.id, { deleteTransaction: true });

      expect(await prisma.settlement.count({ where: { id: settlement.id } })).toBe(0);
      expect(await prisma.transaction.count({ where: { id: settlement.transactionId! } })).toBe(0);
      expect(await balanceOf(w.accountId)).toBe(before.balance);
      expect(await owes(w.householdId, w.anaId)).toEqual(before.ana);
    });

    it('without the option nothing changes from today: the debt comes back, the entry stays on the account', async () => {
      const w = await world();
      const { before, settlement } = await received(w);

      await settlements.deleteSettlement(w.householdId, settlement.id);

      expect(await prisma.settlement.count({ where: { id: settlement.id } })).toBe(0);
      expect(await prisma.transaction.count({ where: { id: settlement.transactionId! } })).toBe(1);
      expect(await balanceOf(w.accountId)).toBe(before.balance + 50);
      expect(await owes(w.householdId, w.anaId)).toEqual(before.ana);
    });

    it('a settlement of another household is not found, and its entry is not touched', async () => {
      const w = await world();
      const other = await world();
      const { settlement } = await received(w);
      await expect(settlements.deleteSettlement(other.householdId, settlement.id, { deleteTransaction: true })).rejects.toMatchObject({ statusCode: 404 });
      expect(await prisma.transaction.count({ where: { id: settlement.transactionId! } })).toBe(1);
      expect(await prisma.settlement.count({ where: { id: settlement.id } })).toBe(1);
    });

    it('a settlement with no entry just goes away, option or not', async () => {
      const w = await world();
      const bare = await settlements.createSettlement(w.householdId, w.anaId, { householdId: w.householdId, direction: 'RECEIVED', amount: 10, date: '2026-12-08' } as never);
      await expect(settlements.deleteSettlement(w.householdId, bare.id, { deleteTransaction: true })).resolves.toBeUndefined();
      expect(await prisma.settlement.count({ where: { id: bare.id } })).toBe(0);
    });

    it('a Pix capture of the deleted entry stays CONFIRMED with no entry (it does not come back as pending)', async () => {
      const w = await world();
      const { settlement } = await received(w);
      const user = await prisma.user.create({ data: { email: 'user-l2@example.com', firebaseUid: 'firebase-l2', name: 'Usuario Teste' } as never });
      const capture = await prisma.capturedNotification.create({
        data: { householdId: w.householdId, userId: user.id, package: 'com.example.bank', text: 'Pix recebido', postedAt: new Date(), dedupKey: 'dedup-l2', status: 'CONFIRMED', transactionId: settlement.transactionId },
      });
      await settlements.deleteSettlement(w.householdId, settlement.id, { deleteTransaction: true });
      const after = await prisma.capturedNotification.findUniqueOrThrow({ where: { id: capture.id } });
      expect(after).toMatchObject({ status: 'CONFIRMED', transactionId: null });
    });
  });

  describe('edit the amount of a split purchase', () => {
    it('120 split half and half, edited to 140: the person owes 70 and my part is 70', async () => {
      const w = await world();
      const purchase = await w.expense(120);
      await split(w, purchase.id, 'percent', [{ personId: w.anaId, percent: 50 }]);

      const res = await patch(purchase.id, { amount: 140 });

      expect(res.status).toBe(200);
      expect(await sharesOf(purchase.id)).toEqual([{ personId: w.anaId, amount: 70 }]);
      expect(res.data.sharesRecalculated).toMatchObject({ myPart: 70, shares: [{ personId: w.anaId, amount: 70 }] });
      expect(res.data.sharesOutOfSync).toBeUndefined();
      expect((await owes(w.householdId, w.anaId)).balance).toBe(70);
    });

    it('a percent split (30% and 20%) follows the new amount, and lowering it below the old shares is fine', async () => {
      const w = await world();
      const purchase = await w.expense(200);
      await split(w, purchase.id, 'percent', [{ personId: w.anaId, percent: 30 }, { personId: w.caioId, percent: 20 }]);

      await patch(purchase.id, { amount: 100 });

      expect(await sharesOf(purchase.id)).toEqual([{ personId: w.anaId, amount: 30 }, { personId: w.caioId, amount: 20 }]);
    });

    it('equal split in thirds: the cents left over stay with me, the owner', async () => {
      const w = await world();
      const purchase = await w.expense(30);
      await split(w, purchase.id, 'equal', [{ personId: w.anaId }, { personId: w.caioId }]);

      const res = await patch(purchase.id, { amount: 100 });

      // 100 / 3 = 33.33 each; the odd cent is mine (33.34), not a person's
      expect(await sharesOf(purchase.id)).toEqual([{ personId: w.anaId, amount: 33.33 }, { personId: w.caioId, amount: 33.33 }]);
      expect(res.data.sharesRecalculated.myPart).toBe(33.34);
    });

    it('exact split: the parts are not recalculated, and the answer says they no longer match the total', async () => {
      const w = await world();
      const purchase = await w.expense(120);
      await split(w, purchase.id, 'exact', [{ personId: w.anaId, amount: 45 }]);

      const res = await patch(purchase.id, { amount: 140 });

      expect(res.status).toBe(200);
      expect(await sharesOf(purchase.id)).toEqual([{ personId: w.anaId, amount: 45 }]);
      expect(res.data.sharesRecalculated).toBeUndefined();
      expect(res.data.sharesOutOfSync).toMatchObject({ amount: 140, theirTotal: 45, myPart: 95 });
    });

    it('an exact split still refuses an amount below the shares', async () => {
      const w = await world();
      const purchase = await w.expense(120);
      await split(w, purchase.id, 'exact', [{ personId: w.anaId, amount: 45 }]);
      const res = await app.inject({ method: 'PATCH', url: `/transactions/${purchase.id}`, payload: { amount: 40 } });
      expect(res.statusCode).toBe(400);
    });

    it('a part already (partly) settled is not broken: the settlement stays, the balance follows the new part', async () => {
      const w = await world();
      const purchase = await w.expense(120);
      await split(w, purchase.id, 'percent', [{ personId: w.anaId, percent: 50 }]);
      await settlements.createSettlement(w.householdId, w.anaId, { householdId: w.householdId, direction: 'RECEIVED', amount: 60, date: '2026-12-08', createTransaction: { accountId: w.accountId } } as never);
      expect((await owes(w.householdId, w.anaId)).balance).toBe(0);

      await patch(purchase.id, { amount: 140 });

      expect(await prisma.settlement.count({ where: { householdId: w.householdId } })).toBe(1);
      expect((await owes(w.householdId, w.anaId)).balance).toBe(10); // 70 owed, 60 already paid
      await patch(purchase.id, { amount: 80 });
      expect((await owes(w.householdId, w.anaId)).balance).toBe(-20); // 40 owed, 60 paid: I owe the 20 back
    });

    it('a purchase with no split, or an edit that does not touch the amount, answers with no signal', async () => {
      const w = await world();
      const plain = await w.expense(50);
      expect((await patch(plain.id, { amount: 60 })).data).not.toHaveProperty('sharesRecalculated');
      const purchase = await w.expense(120);
      await split(w, purchase.id, 'percent', [{ personId: w.anaId, percent: 50 }]);
      const res = await patch(purchase.id, { description: 'Outro nome' });
      expect(res.data.sharesRecalculated).toBeUndefined();
      expect(res.data.sharesOutOfSync).toBeUndefined();
      expect(await sharesOf(purchase.id)).toEqual([{ personId: w.anaId, amount: 60 }]);
    });
  });
});
