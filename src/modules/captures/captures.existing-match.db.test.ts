import { execSync } from 'node:child_process';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P38 L1, on a real PostgreSQL: a capture that looks like a transaction already in the books (same amount, same
 * account, a day up to three away) is offered the transaction ("parece com ..."), and "same one: link it" links the
 * capture to it WITHOUT writing a second transaction. "Lembrar o final 4321 neste cartão" saves a card rule, so the
 * next capture of that card ending comes with its account. Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (node ../../tools/with-smoke-pg.mjs npx vitest run ...).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

const config = vi.hoisted(() => ({
  env: { AUTH_MODE: 'local', AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_TOKEN_TTL_HOURS: 1, AUTH_ALLOW_REGISTRATION: true, AUTH_FIREBASE_WEB_API_KEY: undefined as string | undefined },
  isLocalAuth: true,
  isProduction: false,
  isDevelopment: false,
}));
const login = vi.hoisted(() => ({ userId: '' }));

vi.mock('../../shared/config/env.js', () => config);
// The login is a stand-in (the user the test sets); the household membership and the roles are the real ones.
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { authUser?: unknown }) => {
    request.authUser = { uid: login.userId, email: 'pessoa.teste@example.test', emailVerified: true };
  },
  getAuthUser: (request: { authUser?: unknown }) => request.authUser,
}));
vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('capture meets a transaction already in the books (P38 L1), on a real database', () => {
  const scratch = `prumo_test_capmatch_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  const NUBANK = 'com.nu.production';

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./captures.service.js');
  let match: typeof import('./capture-existing-match.js');
  let app: FastifyInstance;
  let householdId: string;
  let otherHouseholdId: string;
  let userId: string;
  let checking: string;
  let otherAccount: string;
  let card: string;
  let otherCard: string;
  let foreignAccount: string;
  let seq = 0;

  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const tx = (data: { amount: number; date: string; accountId?: string; type?: 'EXPENSE' | 'INCOME'; description?: string; householdId?: string }) =>
    prisma.transaction.create({
      data: {
        householdId: data.householdId ?? householdId,
        accountId: data.accountId ?? checking,
        type: data.type ?? 'EXPENSE',
        categoryName: 'FOOD',
        amount: data.amount,
        description: data.description ?? 'Pizzaria Teste',
        date: day(data.date),
        paid: true,
      },
    });
  const capture = (parsed: Record<string, unknown> = {}, over: { status?: 'PENDING' | 'DISMISSED' } = {}) => {
    seq += 1;
    return prisma.capturedNotification.create({
      data: {
        householdId,
        userId,
        package: NUBANK,
        text: `Compra aprovada ${seq}`,
        postedAt: new Date('2026-12-01T15:00:00.000Z'),
        dedupKey: String(seq).padStart(40, 'a'),
        status: over.status ?? 'PENDING',
        parserVersion: 1,
        parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 7318, merchant: 'Pizzaria Teste', ...parsed },
      },
    });
  };

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const scratchUrl = new URL(adminUrl!);
    scratchUrl.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: scratchUrl.toString() } });
    process.env.DATABASE_URL = scratchUrl.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    service = await import('./captures.service.js');
    match = await import('./capture-existing-match.js');
    const { captureRoutes } = await import('./captures.routes.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await app.register(captureRoutes, { prefix: '/captures' });
    await app.ready();

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    otherHouseholdId = (await prisma.household.create({ data: { name: 'Outra Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.teste@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    const account = (name: string, type: 'CHECKING' | 'CREDIT', hh = householdId) =>
      prisma.account.create({ data: { householdId: hh, name, type, balance: 0, totalBalance: 0, availableBalance: 0 } }).then((a) => a.id);
    checking = await account('Conta Teste', 'CHECKING');
    otherAccount = await account('Outra Conta Teste', 'CHECKING');
    card = await account('Cartão Teste', 'CREDIT');
    otherCard = await account('Outro Cartão Teste', 'CREDIT');
    foreignAccount = await account('Conta de Fora', 'CHECKING', otherHouseholdId);
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const find = (over: Partial<{ accountId: string; amount: number; date: string; type: 'EXPENSE' | 'INCOME' }> = {}) =>
    match.findPossibleMatches(householdId, { accountId: checking, amount: 73.18, date: '2026-12-01', type: 'EXPENSE', ...over });

  describe('findPossibleMatches', () => {
    it('a capture of 73,18 with a transaction of 73,18 on the same account and day returns the possible pair', async () => {
      const pizza = await tx({ amount: 73.18, date: '2026-12-01' });
      const found = await find();
      expect(found).toEqual([expect.objectContaining({ id: pizza.id, description: 'Pizzaria Teste', date: '2026-12-01', amount: 73.18, type: 'EXPENSE', accountId: checking })]);
    });

    it('takes a day up to three away, not four; the closest day comes first', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const far = await tx({ amount: 73.18, date: '2026-12-04', description: 'Três dias' });
      await tx({ amount: 73.18, date: '2026-12-05', description: 'Quatro dias' });
      const near = await tx({ amount: 73.18, date: '2026-11-30', description: 'Um dia' });
      expect((await find()).map((m) => m.id)).toEqual([near.id, far.id]);
    });

    it('is not fooled by another amount, account, type or household', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      await tx({ amount: 73.19, date: '2026-12-01' });
      await tx({ amount: 73.18, date: '2026-12-01', accountId: otherAccount });
      await tx({ amount: 73.18, date: '2026-12-01', type: 'INCOME' });
      await prisma.transaction.create({ data: { householdId: otherHouseholdId, accountId: foreignAccount, type: 'EXPENSE', categoryName: 'FOOD', amount: 73.18, date: day('2026-12-01'), paid: true } });
      expect(await find()).toEqual([]);
      // the same search on the other household does find its own row, and only that one
      expect((await match.findPossibleMatches(otherHouseholdId, { accountId: foreignAccount, amount: 73.18, date: '2026-12-01', type: 'EXPENSE' }))).toHaveLength(1);
    });

    it('does not offer a transaction a capture already became', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const taken = await tx({ amount: 73.18, date: '2026-12-01' });
      await prisma.capturedNotification.update({ where: { id: (await capture()).id }, data: { status: 'CONFIRMED', transactionId: taken.id } });
      expect(await find()).toEqual([]);
    });

    it('does not offer a purchase in installments (each part has the same value) nor a refund', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      await prisma.transaction.create({ data: { householdId, accountId: checking, type: 'EXPENSE', categoryName: 'FOOD', amount: 73.18, description: 'Parcela', date: day('2026-12-01'), paid: true, installmentId: 'inst-1', installmentNumber: 1, totalInstallments: 3 } });
      await prisma.transaction.create({ data: { householdId, accountId: checking, type: 'INCOME', categoryName: 'FOOD', amount: 73.18, description: 'Estorno', date: day('2026-12-01'), paid: true, isRefund: true } });
      expect(await find()).toEqual([]);
      expect(await find({ type: 'INCOME' })).toEqual([]);
    });

    it('with many candidates in the window the closest one still comes first', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      // The database returns rows in no promised order: with many candidates the closest one must not depend on it
      await prisma.transaction.createMany({
        data: Array.from({ length: 1500 }, (_, i) => ({ householdId, accountId: checking, type: 'EXPENSE' as const, categoryName: 'FOOD', amount: 73.18, description: `Longe ${i}`, date: day(i % 2 === 0 ? '2026-11-28' : '2026-12-04'), paid: true })),
      });
      const exact = await tx({ amount: 73.18, date: '2026-12-01', description: 'Exato' });
      expect((await find())[0]!.id).toBe(exact.id);
    });
    it('does not offer an expense a person paid (P44 L5): no money left the account, so a Pix cannot be its pair', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
      await prisma.transaction.create({ data: { householdId, accountId: null, paidByPersonId: person.id, type: 'EXPENSE', categoryName: 'FOOD', amount: 73.18, description: 'Conta paga por ela', date: day('2026-12-01'), paid: true } });
      // the search of a link names no account: the rule alone must keep the row out
      const rows = await prisma.transaction.findMany({ where: match.sameEntryWhere(householdId, { amount: 73.18, date: '2026-12-01', type: 'EXPENSE' }) });
      expect(rows).toEqual([]);
      expect(await find()).toEqual([]);
    });
  });

  describe('linkCaptureToTransaction', () => {
    const scope = () => ({ householdId, userId });

    it('links the capture to the existing transaction and writes no second one', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const pizza = await tx({ amount: 73.18, date: '2026-12-01' });
      const draft = await capture();
      const result = await service.linkCaptureToTransaction(scope(), draft.id, pizza.id);
      expect(result).toMatchObject({ created: false, capture: { id: draft.id, status: 'CONFIRMED', transactionId: pizza.id } });
      expect(await prisma.transaction.count({ where: { householdId } })).toBe(1);
      expect(await prisma.capturedNotification.findUnique({ where: { id: draft.id } })).toMatchObject({ status: 'CONFIRMED', transactionId: pizza.id });
      // asking again is not an error and changes nothing
      expect(await service.linkCaptureToTransaction(scope(), draft.id, pizza.id)).toMatchObject({ created: false, capture: { transactionId: pizza.id } });
    });

    it('two captures racing for the same transaction: one links, the other is a 409', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const pizza = await tx({ amount: 73.18, date: '2026-12-01' });
      const [a, b] = [await capture(), await capture()];
      const settled = await Promise.allSettled([
        service.linkCaptureToTransaction(scope(), a.id, pizza.id),
        service.linkCaptureToTransaction(scope(), b.id, pizza.id),
      ]);
      expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
      const lost = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toMatchObject({ statusCode: 409 });
      expect(await prisma.capturedNotification.count({ where: { transactionId: pizza.id } })).toBe(1);
    });

    it('refuses a transaction of another household (404), a dismissed capture (409) and a transfer (400)', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const foreign = await prisma.transaction.create({ data: { householdId: otherHouseholdId, accountId: foreignAccount, type: 'EXPENSE', categoryName: 'FOOD', amount: 73.18, date: day('2026-12-01'), paid: true } });
      const draft = await capture();
      await expect(service.linkCaptureToTransaction(scope(), draft.id, foreign.id)).rejects.toMatchObject({ statusCode: 404 });
      const pizza = await tx({ amount: 73.18, date: '2026-12-01' });
      const dismissed = await capture({}, { status: 'DISMISSED' });
      await expect(service.linkCaptureToTransaction(scope(), dismissed.id, pizza.id)).rejects.toMatchObject({ statusCode: 409 });
      const transfer = await prisma.transaction.create({ data: { householdId, type: 'TRANSFER', fromAccountId: checking, toAccountId: otherAccount, amount: 73.18, date: day('2026-12-01'), paid: true } });
      await expect(service.linkCaptureToTransaction(scope(), draft.id, transfer.id)).rejects.toMatchObject({ statusCode: 400 });
      expect(await prisma.capturedNotification.findUnique({ where: { id: draft.id } })).toMatchObject({ status: 'PENDING', transactionId: null });
    });

    it('refuses a purchase in installments and a refund (400)', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const part = await prisma.transaction.create({ data: { householdId, accountId: checking, type: 'EXPENSE', categoryName: 'FOOD', amount: 73.18, date: day('2026-12-01'), paid: true, installmentId: 'inst-2', installmentNumber: 2, totalInstallments: 3 } });
      const refund = await prisma.transaction.create({ data: { householdId, accountId: checking, type: 'INCOME', categoryName: 'FOOD', amount: 73.18, date: day('2026-12-01'), paid: true, isRefund: true } });
      const draft = await capture();
      await expect(service.linkCaptureToTransaction(scope(), draft.id, part.id)).rejects.toMatchObject({ statusCode: 400 });
      const incomeDraft = await capture({ type: 'INCOME' });
      await expect(service.linkCaptureToTransaction(scope(), incomeDraft.id, refund.id)).rejects.toMatchObject({ statusCode: 400 });
      expect(await prisma.capturedNotification.count({ where: { transactionId: { not: null }, id: { in: [draft.id, incomeDraft.id] } } })).toBe(0);
    });

    it('checks the pair: another amount, another type or a day more than three away is a 409 and the capture stays pending', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const draft = await capture();
      const other = [
        await tx({ amount: 73.19, date: '2026-12-01' }),
        await tx({ amount: 73.18, date: '2026-12-01', type: 'INCOME' }),
        await tx({ amount: 73.18, date: '2026-12-05' }),
      ];
      for (const row of other) {
        await expect(service.linkCaptureToTransaction(scope(), draft.id, row.id)).rejects.toMatchObject({ statusCode: 409 });
      }
      expect(await prisma.capturedNotification.findUnique({ where: { id: draft.id } })).toMatchObject({ status: 'PENDING', transactionId: null });
      // three days away is still the same purchase
      const near = await tx({ amount: 73.18, date: '2026-12-04' });
      expect(await service.linkCaptureToTransaction(scope(), draft.id, near.id)).toMatchObject({ capture: { transactionId: near.id } });
    });

    it('refuses (409) an expense a person paid: the capture stays pending (P44 L5)', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const person = await prisma.person.findFirstOrThrow({ where: { householdId, name: 'Pessoa Teste' } });
      const paidByHer = await prisma.transaction.create({ data: { householdId, accountId: null, paidByPersonId: person.id, type: 'EXPENSE', categoryName: 'FOOD', amount: 73.18, description: 'Conta paga por ela', date: day('2026-12-01'), paid: true } });
      const draft = await capture();
      await expect(service.linkCaptureToTransaction(scope(), draft.id, paidByHer.id)).rejects.toMatchObject({ statusCode: 409 });
      expect(await prisma.capturedNotification.findUnique({ where: { id: draft.id } })).toMatchObject({ status: 'PENDING', transactionId: null });
    });

    it('refuses (409) a transaction that already belongs to a confirmed capture or is the payment a capture confirmed', async () => {
      await prisma.transaction.deleteMany({ where: { householdId } });
      const owned = await tx({ amount: 73.18, date: '2026-12-01' });
      await prisma.capturedNotification.update({ where: { id: (await capture()).id }, data: { status: 'CONFIRMED', transactionId: owned.id } });
      const paid = await tx({ amount: 73.18, date: '2026-12-01' });
      const payer = await capture();
      await prisma.capturePayment.create({ data: { householdId, captureId: payer.id, transactionId: paid.id } });
      const draft = await capture();
      await expect(service.linkCaptureToTransaction(scope(), draft.id, owned.id)).rejects.toMatchObject({ statusCode: 409 });
      await expect(service.linkCaptureToTransaction(scope(), draft.id, paid.id)).rejects.toMatchObject({ statusCode: 409 });
      expect(await prisma.capturedNotification.findUnique({ where: { id: draft.id } })).toMatchObject({ status: 'PENDING' });
    });
  });

  describe('rememberCardRule', () => {
    it('the next capture of the remembered card ending comes with its account', async () => {
      const first = await capture({ cardLast4: '4321' });
      const before = (await service.listCaptures(householdId, { status: 'PENDING', limit: 100 })).data.find((c) => c.id === first.id)!;
      expect(before.suggestion.accountId).toBeNull();

      await service.rememberCardRule(householdId, { package: NUBANK, cardLast4: '4321', accountId: card });

      const second = await capture({ cardLast4: '4321' });
      const listed = (await service.listCaptures(householdId, { status: 'PENDING', limit: 100 })).data;
      expect(listed.find((c) => c.id === second.id)!.suggestion.accountId).toBe(card);
      // a card ending nobody taught stays without an account
      const other = await capture({ cardLast4: '9999' });
      expect((await service.listCaptures(householdId, { status: 'PENDING', limit: 100 })).data.find((c) => c.id === other.id)!.suggestion.accountId).toBeNull();
    });

    it('teaching the same ending again changes the account instead of failing, and keeps the other rules', async () => {
      await service.replaceCardRules(householdId, [{ package: NUBANK, cardLast4: '2468', accountId: card }]);
      await service.rememberCardRule(householdId, { package: NUBANK, cardLast4: '4321', accountId: card });
      const rules = await service.rememberCardRule(householdId, { package: NUBANK, cardLast4: '4321', accountId: otherCard });
      expect(rules).toEqual([
        { package: NUBANK, cardLast4: '2468', accountId: card },
        { package: NUBANK, cardLast4: '4321', accountId: otherCard },
      ]);
    });

    it('refuses an account of another household (404) and writes nothing', async () => {
      await expect(service.rememberCardRule(householdId, { package: NUBANK, cardLast4: '5555', accountId: foreignAccount })).rejects.toMatchObject({ statusCode: 404 });
      expect((await service.listCardRules(householdId)).some((r) => r.cardLast4 === '5555')).toBe(false);
    });
  });

  describe('routes', () => {
    it('GET /captures/possible-matches and POST /captures/:id/link, then POST /captures/card-rules', async () => {
      login.userId = userId;
      await prisma.transaction.deleteMany({ where: { householdId } });
      const pizza = await tx({ amount: 73.18, date: '2026-12-01' });
      const draft = await capture();

      const search = await app.inject({ method: 'GET', url: `/captures/possible-matches?accountId=${checking}&amount=73.18&date=2026-12-01&type=EXPENSE&householdId=${householdId}` });
      expect(search.statusCode).toBe(200);
      expect(search.json().data).toEqual([expect.objectContaining({ id: pizza.id, date: '2026-12-01', amount: 73.18 })]);

      const linked = await app.inject({ method: 'POST', url: `/captures/${draft.id}/link?householdId=${householdId}`, payload: { transactionId: pizza.id } });
      expect(linked.statusCode).toBe(200);
      expect(linked.json().data).toMatchObject({ created: false, capture: { id: draft.id, status: 'CONFIRMED', transactionId: pizza.id }, transaction: { id: pizza.id } });
      expect(await prisma.transaction.count({ where: { householdId } })).toBe(1);

      const remembered = await app.inject({ method: 'POST', url: `/captures/card-rules?householdId=${householdId}`, payload: { package: NUBANK, cardLast4: '7777', accountId: card } });
      expect(remembered.statusCode).toBe(200);
      expect(remembered.json().data).toEqual(expect.arrayContaining([{ package: NUBANK, cardLast4: '7777', accountId: card }]));
    });

    it('a viewer may search but not link nor teach a card', async () => {
      const viewer = (await prisma.user.create({ data: { email: 'leitora.teste@example.test' } })).id;
      await prisma.householdMember.create({ data: { householdId, userId: viewer, role: 'VIEWER' } });
      login.userId = viewer;
      const pizza = await tx({ amount: 54.07, date: '2026-12-02' });
      const draft = await capture();
      const search = await app.inject({ method: 'GET', url: `/captures/possible-matches?accountId=${checking}&amount=54.07&date=2026-12-02&type=EXPENSE&householdId=${householdId}` });
      expect(search.statusCode).toBe(200);
      const link = await app.inject({ method: 'POST', url: `/captures/${draft.id}/link?householdId=${householdId}`, payload: { transactionId: pizza.id } });
      expect(link.statusCode).toBe(403);
      const rule = await app.inject({ method: 'POST', url: `/captures/card-rules?householdId=${householdId}`, payload: { package: NUBANK, cardLast4: '8888', accountId: card } });
      expect(rule.statusCode).toBe(403);
      login.userId = userId;
    });
  });
});
