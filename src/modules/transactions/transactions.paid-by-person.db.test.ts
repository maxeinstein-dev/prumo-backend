import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P44 L1: an expense paid by another person. The expense is the user's own (it counts as spending and in the budget),
 * but no account is touched: it has no account, and a real "I owe them" share (source 'payer') keeps what is owed to the
 * person. Real PostgreSQL through the real routes, invented data. Opt-in like the other *.db.test.ts
 * (TEST_DATABASE_ADMIN_URL).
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

describe.skipIf(!adminUrl)('P44 L1: despesa paga por outra pessoa', { timeout: 30_000 }, () => {
  const scratch = `prumo_test_p44l1_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let tx: typeof import('./transactions.service.js');
  let people: typeof import('../people/people.service.js');
  let budgets: typeof import('../budgets/budgets.service.js');
  const MONTH = '2026-12';
  const headers = { authorization: 'Bearer teste' };

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const account = await prisma.account.create({
      data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z') } as never,
    });
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
    await budgets.createBudget({ householdId, categoryName: 'UTILITIES', monthlyLimit: 500, month: new Date(2026, 11, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    return { householdId, accountId: account.id, personId: person.id };
  };

  type World = Awaited<ReturnType<typeof world>>;
  const post = (w: World, extra: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: { householdId: w.householdId, type: 'EXPENSE', categoryName: 'UTILITIES', amount: 60, description: 'Conta teste', date: '2026-12-05', paidByPersonId: w.personId, ...extra },
    });
  const patch = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/transactions/${id}`, headers, payload });
  const created = async (w: World, extra: Record<string, unknown> = {}) => {
    const res = await post(w, extra);
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as { id: string } & Record<string, unknown>;
  };
  const balanceOf = async (accountId: string) => (await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).balance.toNumber();
  const sharesOf = (transactionId: string) => prisma.transactionShare.findMany({ where: { transactionId } });
  const spending = async (householdId: string) => (await tx.getTransactionSummary({ householdId, month: MONTH } as never)).expenses;
  const budgetSpent = async (householdId: string) => {
    const summary = await budgets.getBudgetSummary({ householdId, month: MONTH } as never);
    return summary.budgets.find((b: { categoryName: string }) => b.categoryName === 'UTILITIES')!.spending;
  };
  const personBalance = async (w: World) => (await people.listBalances(w.householdId)).find((b) => b.person.id === w.personId)!;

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
    budgets = await import('../budgets/budgets.service.js');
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

  it('an expense of 60 paid by the person leaves the account alone, owes 60 to the person and counts as spending and budget', async () => {
    const w = await world();
    expect(await spending(w.householdId)).toBe(0);
    const data = await created(w);

    expect(data).toMatchObject({ accountId: null, paid: true, type: 'EXPENSE', paidByPersonId: w.personId, paidByPerson: { id: w.personId, name: 'Pessoa Teste' } });
    expect(await balanceOf(w.accountId)).toBe(1000);

    const shares = await sharesOf(data.id);
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({ personId: w.personId, direction: 'I_OWE_THEM', source: 'payer', strategy: null });
    expect(shares[0]!.amount.toNumber()).toBe(60);

    const balance = await personBalance(w);
    expect(balance).toMatchObject({ iOwe: 60, owedToMe: 0, balance: -60 });
    expect(await spending(w.householdId)).toBe(60);
    expect(await budgetSpent(w.householdId)).toBe(60);
  });

  it('shows up in the reads of a transaction (list and one) with the name of who paid', async () => {
    const w = await world();
    const data = await created(w);
    const list = (await tx.listTransactions({ householdId: w.householdId, month: MONTH, limit: 20 } as never)) as { data: Array<Record<string, unknown>> };
    expect(list.data.find((t) => t.id === data.id)).toMatchObject({ paidByPerson: { id: w.personId, name: 'Pessoa Teste' } });
    const one = await tx.getTransaction(data.id);
    expect(one).toMatchObject({ paidByPersonId: w.personId, paidByPerson: { name: 'Pessoa Teste' } });
  });

  it('the ledger of the person labels the line as paid by them (source payer) and the shares route reads it', async () => {
    const w = await world();
    const data = await created(w);
    const ledger = await app.inject({ method: 'GET', url: `/people/${w.personId}/ledger?householdId=${w.householdId}`, headers });
    expect(ledger.statusCode, ledger.body).toBe(200);
    expect(ledger.json().data).toEqual([expect.objectContaining({ kind: 'share', direction: 'I_OWE_THEM', amount: 60, source: 'payer', transactionId: data.id })]);
    const shares = await app.inject({ method: 'GET', url: `/transactions/${data.id}/shares`, headers });
    expect(shares.statusCode, shares.body).toBe(200);
    expect(shares.json().data.shares).toEqual([expect.objectContaining({ amount: 60, direction: 'I_OWE_THEM', source: 'payer' })]);
  });

  it('editing the amount to 80 takes the share to 80 and reports no split out of sync', async () => {
    const w = await world();
    const data = await created(w);
    const res = await patch(data.id, { amount: 80 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.sharesOutOfSync).toBeUndefined();
    const shares = await sharesOf(data.id);
    expect(shares).toHaveLength(1);
    expect(shares[0]!.amount.toNumber()).toBe(80);
    expect((await personBalance(w)).balance).toBe(-80);
    expect(await spending(w.householdId)).toBe(80);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  it('deleting the expense removes the share and moves no balance', async () => {
    const w = await world();
    const data = await created(w);
    const res = await app.inject({ method: 'DELETE', url: `/transactions/${data.id}`, headers });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await sharesOf(data.id)).toHaveLength(0);
    expect(await balanceOf(w.accountId)).toBe(1000);
    expect((await personBalance(w)).balance).toBe(0);
    expect(await spending(w.householdId)).toBe(0);
  });

  it('refuses to change the shares by hand, to change the account, to become an income and to add an installment', async () => {
    const w = await world();
    const data = await created(w);

    const put = await app.inject({
      method: 'PUT',
      url: `/transactions/${data.id}/shares`,
      headers,
      payload: { direction: 'THEY_OWE_ME', strategy: 'percent', entries: [{ personId: w.personId, percent: 50 }] },
    });
    expect(put.statusCode, put.body).toBe(400);
    const clear = await app.inject({ method: 'PUT', url: `/transactions/${data.id}/shares`, headers, payload: { direction: 'I_OWE_THEM', strategy: 'exact', entries: [] } });
    expect(clear.statusCode, clear.body).toBe(400);

    expect((await patch(data.id, { accountId: w.accountId })).statusCode).toBe(400);
    expect((await patch(data.id, { type: 'INCOME' })).statusCode).toBe(400);
    expect((await patch(data.id, { installmentId: 'abc', installmentNumber: 1, totalInstallments: 2 })).statusCode).toBe(400);

    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: data.id } });
    expect(row).toMatchObject({ accountId: null, type: 'EXPENSE', paid: true, paidByPersonId: w.personId });
    expect((await sharesOf(data.id)).map((s) => s.source)).toEqual(['payer']);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  it('refuses to create it with an account, as a split, as an income, for an inactive person and for a person of another household', async () => {
    const w = await world();
    const other = await world();
    const inactive = await prisma.person.create({ data: { householdId: w.householdId, name: 'Pessoa Inativa', isActive: false } });
    expect((await post(w, { accountId: w.accountId })).statusCode).toBe(400);
    expect((await post(w, { isSplit: true, splits: [{ userId: USER_ID, amount: 60 }] })).statusCode).toBe(400);
    expect((await post(w, { type: 'INCOME', categoryName: 'SALARY' })).statusCode).toBe(400);
    expect((await post(w, { paidByPersonId: inactive.id })).statusCode).toBe(400);
    expect((await post(w, { paidByPersonId: other.personId })).statusCode).toBe(404);

    expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(0);
    expect(await prisma.transactionShare.count({ where: { householdId: w.householdId } })).toBe(0);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  it('refuses the person linked to the user ("you")', async () => {
    const w = await world();
    const user = await prisma.user.create({ data: { id: USER_ID, email: `u-${USER_ID}@example.com`, firebaseUid: `fb-${USER_ID}`, displayName: 'Usuario Teste' } as never });
    const self = await prisma.person.create({ data: { householdId: w.householdId, name: 'Eu Teste', userId: user.id } });
    const res = await post(w, { paidByPersonId: self.id });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe('PERSON_IS_SELF');
    expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(0);
  });

  it('a pending one (paid=false) has no share until it is confirmed, and un-confirming takes the share away (decision 2)', async () => {
    const w = await world();
    const data = await created(w, { paid: false });
    expect(data).toMatchObject({ paid: false, accountId: null, paidByPersonId: w.personId });
    expect(await sharesOf(data.id)).toHaveLength(0);

    // editing the amount while pending creates nothing
    expect((await patch(data.id, { amount: 70 })).statusCode).toBe(200);
    expect(await sharesOf(data.id)).toHaveLength(0);

    // confirming writes the share with the amount of now
    expect((await patch(data.id, { paid: true })).statusCode).toBe(200);
    let shares = await sharesOf(data.id);
    expect(shares).toHaveLength(1);
    expect(shares[0]!.amount.toNumber()).toBe(70);
    expect(shares[0]!.source).toBe('payer');

    // un-confirming removes it again
    expect((await patch(data.id, { paid: false })).statusCode).toBe(200);
    shares = await sharesOf(data.id);
    expect(shares).toHaveLength(0);
    expect(await balanceOf(w.accountId)).toBe(1000);
  });

  it('cannot be linked to a settlement', async () => {
    const w = await world();
    const data = await created(w);
    const res = await app.inject({
      method: 'POST',
      url: `/people/${w.personId}/settlements`,
      headers,
      payload: { householdId: w.householdId, direction: 'PAID', amount: 60, date: '2026-12-08', transactionId: data.id },
    });
    expect(res.statusCode, res.body).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(await prisma.settlement.count({ where: { householdId: w.householdId } })).toBe(0);
  });

  it('a person with only a pending expense of theirs is deactivated, not deleted (the foreign key would refuse it)', async () => {
    const w = await world();
    await created(w, { paid: false });
    const res = await app.inject({ method: 'DELETE', url: `/people/${w.personId}?householdId=${w.householdId}`, headers });
    expect(res.statusCode, res.body).toBe(200);
    const person = await prisma.person.findUniqueOrThrow({ where: { id: w.personId } });
    expect(person.isActive).toBe(false);
  });

  it('the database itself refuses a payer on a row with an account or on an income, and accepts a pending one', async () => {
    const w = await world();
    const insert = (columns: { accountId?: string | null; type?: string; paid?: boolean }) =>
      pool.query(
        `INSERT INTO transactions (id, household_id, type, account_id, category_name, amount, date, paid, paid_by_person_id, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2::"TransactionType", $3, 'UTILITIES', 10, '2026-12-05', $4, $5, now(), now())`,
        [w.householdId, columns.type ?? 'EXPENSE', columns.accountId ?? null, columns.paid ?? true, w.personId],
      );
    await expect(insert({ accountId: w.accountId })).rejects.toThrow(/check/i);
    await expect(insert({ type: 'INCOME' })).rejects.toThrow(/check/i);
    await expect(insert({ paid: false })).resolves.toBeDefined();
    await expect(insert({ paid: true })).resolves.toBeDefined();
  });

  it('an ordinary expense on an account is unchanged: it moves the balance and has no payer', async () => {
    const w = await world();
    const res = await app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: { householdId: w.householdId, type: 'EXPENSE', categoryName: 'UTILITIES', amount: 60, date: '2026-12-05', accountId: w.accountId },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data).toMatchObject({ paidByPersonId: null, paidByPerson: null });
    expect(await balanceOf(w.accountId)).toBe(940);
  });
});
