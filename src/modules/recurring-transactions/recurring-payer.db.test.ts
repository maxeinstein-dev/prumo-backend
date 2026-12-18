import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P44 L4: the recurrence with a payer. The payer is only the DEFAULT of the recurrence: its occurrence is born PENDING
 * (a reminder), with no account, no share and no balance change; the baixa (`POST /transactions/:id/settle-payer`) says who
 * really paid that month: the person (the share "I owe" is born, no balance moves) or me (the account is debited by the
 * whole bill once and the person owes me a part). Also: adoption, manual link, cash flow, payNow and the validations.
 * Real PostgreSQL, invented data. Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL). Run with TZ=America/Sao_Paulo.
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

const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);

describe.skipIf(!adminUrl)('P44 L4: recorrencia com pagador', { timeout: 60_000 }, () => {
  const scratch = `prumo_test_p44l4_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let service: typeof import('./recurring-transactions.service.js');
  let schema: typeof import('./recurring-transactions.schema.js');
  let occurrence: typeof import('./recurring-occurrence.js');
  let budgets: typeof import('../budgets/budgets.service.js');
  let people: typeof import('../people/people.service.js');
  let cashFlow: typeof import('../dashboard/cash-flow.loader.js');
  const headers = { authorization: 'Bearer teste' };

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const mk = (name: string, extra: Record<string, unknown> = {}) =>
      prisma.account.create({ data: { householdId, name, type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z'), ...extra } as never });
    const account = await mk('Conta Teste');
    const card = await mk('Cartao Teste', { type: 'CREDIT', creditLimit: 5000, availableLimit: 5000 });
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
    const person2 = await prisma.person.create({ data: { householdId, name: 'Segunda Pessoa' } });
    const inactive = await prisma.person.create({ data: { householdId, name: 'Pessoa Inativa', isActive: false } });
    const me = await prisma.person.create({ data: { householdId, name: 'Eu Mesmo', userId: USER_ID } });
    await budgets.createBudget({ householdId, categoryName: 'UTILITIES', monthlyLimit: 500, month: new Date(2026, 11, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    return { householdId, accountId: account.id, cardId: card.id, personId: person.id, person2Id: person2.id, inactiveId: inactive.id, meId: me.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** A monthly recurrence of 60 (the user's half); `paidByPersonId` is its default payer. */
  const recurrence = (w: World, extra: Record<string, unknown> = {}) =>
    prisma.recurringTransaction.create({
      data: {
        householdId: w.householdId,
        accountId: w.accountId,
        categoryName: 'UTILITIES',
        amount: 60,
        description: 'Conta Agua Teste',
        frequency: 'MONTHLY',
        startDate: utc('2026-11-08'),
        nextRunAt: utc('2026-12-08'),
        paidByPersonId: w.personId,
        ...extra,
      } as never,
    });
  /** What the job does for a due occurrence. */
  const runJob = (recurringId: string, w: World, day: string) =>
    service.executeRecurringTransaction(recurringId, w.householdId, { date: utc(day), paid: false, expectedNextRunAt: utc(day) });
  const createInput = (w: World, extra: Record<string, unknown> = {}) =>
    schema.createRecurringTransactionSchema.parse({
      householdId: w.householdId,
      accountId: w.accountId,
      categoryName: 'UTILITIES',
      amount: 60,
      description: 'Conta Luz Teste',
      frequency: 'MONTHLY',
      startDate: '2026-11-08',
      nextRunAt: '2027-02-08',
      paidByPersonId: w.personId,
      ...extra,
    });
  const settle = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/transactions/${id}/settle-payer`, headers, payload });
  const patch = (id: string, payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/transactions/${id}`, headers, payload });
  const balanceOf = async (accountId: string) => (await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).balance.toNumber();
  const sharesOf = (transactionId: string) => prisma.transactionShare.findMany({ where: { transactionId } });
  const rowOf = (id: string) => prisma.transaction.findUniqueOrThrow({ where: { id } });
  /** My own spending of the category in the month (what the budget counts: the part of others is not mine). */
  const spending = async (householdId: string, month = '2026-12') => {
    const summary = await budgets.getBudgetSummary({ householdId, month } as never);
    return summary.budgets.find((b: { categoryName: string }) => b.categoryName === 'UTILITIES')?.ownSpent ?? 0;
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
    service = await import('./recurring-transactions.service.js');
    schema = await import('./recurring-transactions.schema.js');
    occurrence = await import('./recurring-occurrence.js');
    budgets = await import('../budgets/budgets.service.js');
    people = await import('../people/people.service.js');
    cashFlow = await import('../dashboard/cash-flow.loader.js');
    await prisma.user.create({ data: { id: USER_ID, email: `u-${USER_ID}@example.com`, firebaseUid: `fb-${USER_ID}`, displayName: 'Usuario Teste' } as never });
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    const { transactionRoutes } = await import('../transactions/transactions.routes.js');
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

  describe('the occurrence is born pending', () => {
    it('the job creates it with no account, paid = false, the payer, no share and no balance change', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction, skipped } = await runJob(rec.id, w, '2026-12-08');
      expect(skipped).toBe(false);
      const row = await rowOf(transaction.id);
      expect(row).toMatchObject({ accountId: null, paid: false, paidByPersonId: w.personId, recurringTransactionId: rec.id, type: 'EXPENSE' });
      expect(row.amount.toNumber()).toBe(60);
      expect(await sharesOf(row.id)).toHaveLength(0);
      expect(await balanceOf(w.accountId)).toBe(1000);
    });

    it('editing the amount before confirming creates no share; confirming creates it; un-confirming takes it away', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await runJob(rec.id, w, '2026-12-08');

      expect((await patch(transaction.id, { amount: 70 })).statusCode).toBe(200);
      expect(await sharesOf(transaction.id)).toHaveLength(0);

      expect((await patch(transaction.id, { paid: true })).statusCode).toBe(200);
      const shares = await sharesOf(transaction.id);
      expect(shares).toHaveLength(1);
      expect(shares[0]).toMatchObject({ personId: w.personId, direction: 'I_OWE_THEM', source: 'payer' });
      expect(shares[0]!.amount.toNumber()).toBe(70);
      expect(await balanceOf(w.accountId)).toBe(1000);

      expect((await patch(transaction.id, { paid: false })).statusCode).toBe(200);
      expect(await sharesOf(transaction.id)).toHaveLength(0);
      expect(await balanceOf(w.accountId)).toBe(1000);
    });

    it('does not go to the cash flow as an exit of the reference account (pending entry nor projected occurrence)', async () => {
      const w = await world();
      const rec = await recurrence(w, { nextRunAt: utc('2026-12-20') });
      const plainRec = await recurrence(w, { nextRunAt: utc('2026-12-21'), paidByPersonId: null, description: 'Conta Comum Teste' });
      const today = utc('2026-12-14');
      const events = async () => (await cashFlow.loadCashFlow({ householdId: w.householdId, days: 40, today })).days.flatMap((d) => d.events);
      let all = await events();
      expect(all.filter((e) => e.description === 'Conta Agua Teste')).toEqual([]);
      expect(all.filter((e) => e.description === 'Conta Comum Teste').length).toBeGreaterThan(0);

      // generated and still pending: it has no account, so it is no exit of the account either
      await runJob(rec.id, w, '2026-12-20');
      all = await events();
      expect(all.filter((e) => e.description === 'Conta Agua Teste')).toEqual([]);
      expect(plainRec.id).toBeTruthy();
    });
  });

  describe('the baixa: who paid this month', () => {
    it('(a) the person paid: confirms with her part, no account; the share "I owe" is born and no balance moves', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await runJob(rec.id, w, '2026-12-08');

      const res = await settle(transaction.id, { payer: 'person', amount: 55 });
      expect(res.statusCode, res.body).toBe(200);
      const row = await rowOf(transaction.id);
      expect(row).toMatchObject({ accountId: null, paid: true, paidByPersonId: w.personId });
      expect(row.amount.toNumber()).toBe(55);
      const shares = await sharesOf(transaction.id);
      expect(shares).toHaveLength(1);
      expect(shares[0]).toMatchObject({ personId: w.personId, direction: 'I_OWE_THEM', source: 'payer' });
      expect(shares[0]!.amount.toNumber()).toBe(55);
      expect(await balanceOf(w.accountId)).toBe(1000);
      expect(await personBalance(w)).toMatchObject({ iOwe: 55, owedToMe: 0, balance: -55 });
      expect(await spending(w.householdId)).toBe(55);
    });

    it('(b) I paid: the account is debited by the WHOLE bill once, the person owes me 50%, my own spending is half and there is no "I owe"', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await runJob(rec.id, w, '2026-12-08');

      const res = await settle(transaction.id, { payer: 'me', amount: 120, accountId: w.accountId, theyOweMePercent: 50 });
      expect(res.statusCode, res.body).toBe(200);
      const row = await rowOf(transaction.id);
      expect(row).toMatchObject({ accountId: w.accountId, paid: true, paidByPersonId: null });
      expect(row.amount.toNumber()).toBe(120);
      expect(await balanceOf(w.accountId)).toBe(880);

      const shares = await sharesOf(transaction.id);
      expect(shares).toHaveLength(1);
      expect(shares[0]).toMatchObject({ personId: w.personId, direction: 'THEY_OWE_ME' });
      expect(shares[0]!.amount.toNumber()).toBe(60);
      expect(shares.some((s) => s.direction === 'I_OWE_THEM')).toBe(false);
      expect(await personBalance(w)).toMatchObject({ iOwe: 0, owedToMe: 60, balance: 60 });
      expect(await spending(w.householdId)).toBe(60);
    });

    it('(b) repeating the baixa debits nothing twice, also when two arrive at the same time', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await runJob(rec.id, w, '2026-12-08');
      const body = { payer: 'me', amount: 120, accountId: w.accountId };

      const [first, second] = await Promise.all([settle(transaction.id, body), settle(transaction.id, body)]);
      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect([first.json().data.changed, second.json().data.changed].sort()).toEqual([false, true]);
      const third = await settle(transaction.id, body);
      expect(third.statusCode).toBe(200);
      expect(third.json().data.changed).toBe(false);
      expect(await balanceOf(w.accountId)).toBe(880);
      expect(await sharesOf(transaction.id)).toHaveLength(1);
    });

    it('(a) repeating does not change the share or the amount either', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await runJob(rec.id, w, '2026-12-08');
      await settle(transaction.id, { payer: 'person', amount: 55 });
      const again = await settle(transaction.id, { payer: 'person', amount: 99 });
      expect(again.statusCode).toBe(200);
      expect(again.json().data.changed).toBe(false);
      expect((await rowOf(transaction.id)).amount.toNumber()).toBe(55);
      expect(await sharesOf(transaction.id)).toHaveLength(1);
    });

    it('the next occurrence is born pending with the default payer, whatever was chosen this month', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const first = await runJob(rec.id, w, '2026-12-08');
      await settle(first.transaction.id, { payer: 'me', amount: 120, accountId: w.accountId });

      const next = await runJob(rec.id, w, '2027-01-08');
      expect(next.skipped).toBe(false);
      const row = await rowOf(next.transaction.id);
      expect(row).toMatchObject({ accountId: null, paid: false, paidByPersonId: w.personId });
      expect(await sharesOf(row.id)).toHaveLength(0);
      expect(await balanceOf(w.accountId)).toBe(880); // only the first baixa moved money
    });

    it('refuses what is not a pending expense with a payer, a missing account, a card, an unknown id', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await runJob(rec.id, w, '2026-12-08');
      expect((await settle(transaction.id, { payer: 'me', amount: 120 })).statusCode).toBe(400); // no account
      const onCard = await settle(transaction.id, { payer: 'me', amount: 120, accountId: w.cardId });
      expect(onCard.statusCode).toBe(400); // card
      expect(onCard.json().error.code).toBe('PAYER_SETTLE_ON_CARD');
      expect((await settle(transaction.id, { payer: 'person', amount: 0 })).statusCode).toBe(400);
      expect((await settle(transaction.id, { payer: 'person', accountId: w.accountId, amount: 10 })).statusCode).toBe(400); // person pays: no account
      expect((await settle(randomUUID(), { payer: 'person', amount: 10 })).statusCode).toBe(404);
      const plain = await prisma.transaction.create({ data: { householdId: w.householdId, type: 'EXPENSE', accountId: w.accountId, categoryName: 'UTILITIES', amount: 10, paid: false, date: utc('2026-12-02') } });
      const noPayer = await settle(plain.id, { payer: 'me', amount: 10, accountId: w.accountId });
      expect(noPayer.statusCode).toBe(400); // never had a payer
      expect(noPayer.json().error.code).toBe('PAYER_NOTHING_TO_SETTLE');
      expect(await balanceOf(w.accountId)).toBe(1000);
    });
  });

  describe('adoption of an entry that already exists', () => {
    const entry = (w: World, extra: Record<string, unknown> = {}) =>
      prisma.transaction.create({
        data: { householdId: w.householdId, type: 'EXPENSE', accountId: null, categoryName: 'UTILITIES', amount: 60, description: 'Conta Agua Teste', date: utc('2026-12-07'), paid: false, ...extra } as never,
      });

    it('a common recurrence does not adopt a row with a payer (nor a row of another person), and creates its own occurrence', async () => {
      const w = await world();
      const rec = await recurrence(w, { paidByPersonId: null });
      const paidByHer = await entry(w, { paidByPersonId: w.personId, paid: true });
      const result = await runJob(rec.id, w, '2026-12-08');
      expect(result.skipped).toBe(false);
      expect((await rowOf(paidByHer.id)).recurringTransactionId).toBeNull();
    });

    it('a recurrence with a payer adopts only a row of the same payer', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const other = await entry(w, { paidByPersonId: w.person2Id, paid: true });
      const accountRow = await entry(w, { accountId: w.accountId, paid: true });
      const noAccountNoPayer = await entry(w);
      const created = await runJob(rec.id, w, '2026-12-08');
      expect(created.skipped).toBe(false);
      for (const row of [other, accountRow, noAccountNoPayer]) expect((await rowOf(row.id)).recurringTransactionId).toBeNull();

      const rec2 = await recurrence(w, { description: 'Conta Gas Teste' });
      const same = await entry(w, { description: 'Conta Gas Teste', paidByPersonId: w.personId, paid: true });
      const adopted = await runJob(rec2.id, w, '2026-12-08');
      expect(adopted.skipped).toBe(true);
      expect((await rowOf(same.id)).recurringTransactionId).toBe(rec2.id);
    });

    it('the manual link of an incompatible pair is refused with 409, in both directions, and links nothing', async () => {
      const w = await world();
      const payerRec = await recurrence(w);
      const plainRec = await recurrence(w, { paidByPersonId: null, description: 'Conta Comum Teste' });
      const accountRow = await entry(w, { accountId: w.accountId, paid: true });
      const payerRow = await entry(w, { description: 'Conta Comum Teste', paidByPersonId: w.personId, paid: true });

      await expect(occurrence.linkExistingToOccurrence(payerRec.id, w.householdId, { transactionId: accountRow.id })).rejects.toMatchObject({ statusCode: 409 });
      await expect(occurrence.linkExistingToOccurrence(plainRec.id, w.householdId, { transactionId: payerRow.id })).rejects.toMatchObject({ statusCode: 409 });
      expect((await rowOf(accountRow.id)).recurringTransactionId).toBeNull();
      expect((await rowOf(payerRow.id)).recurringTransactionId).toBeNull();
    });

    it('the list of candidates for "Ja paguei" follows the same rule', async () => {
      const w = await world();
      const payerRec = await recurrence(w);
      const plainRow = await entry(w, { accountId: w.accountId, paid: true });
      const payerRow = await entry(w, { paidByPersonId: w.personId, paid: true });
      const candidates = (await occurrence.listOccurrenceCandidates(payerRec.id, w.householdId)).candidates.map((c) => c.transactionId);
      expect(candidates).toEqual([payerRow.id]);
      expect(candidates).not.toContain(plainRow.id);
    });
  });

  describe('pay ahead and the rule itself', () => {
    it('payNow with an account is refused (400) and creates nothing', async () => {
      const w = await world();
      const rec = await recurrence(w);
      await expect(service.payNextOccurrence(rec.id, w.householdId, { amount: 50, accountId: w.accountId, date: utc('2026-12-05') })).rejects.toMatchObject({ statusCode: 400 });
      expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(0);
    });

    it('payNow without an account is born paid by the person: no account, the share, no balance change', async () => {
      const w = await world();
      const rec = await recurrence(w);
      const { transaction } = await service.payNextOccurrence(rec.id, w.householdId, { amount: 50, date: utc('2026-12-05') });
      const row = await rowOf(transaction.id);
      expect(row).toMatchObject({ accountId: null, paid: true, paidByPersonId: w.personId });
      const shares = await sharesOf(row.id);
      expect(shares).toHaveLength(1);
      expect(shares[0]!.amount.toNumber()).toBe(50);
      expect(await balanceOf(w.accountId)).toBe(1000);
    });

    it('creating refuses a default split, a card as the reference account, an inactive person and "you"; accepts the account as reference', async () => {
      const w = await world();
      await expect(service.createRecurringTransaction(createInput(w, { defaultShares: [{ personId: w.person2Id, percent: 50 }] }), USER_ID)).rejects.toMatchObject({ statusCode: 400, code: 'RECURRING_PAYER_WITH_DEFAULT_SPLIT' });
      await expect(service.createRecurringTransaction(createInput(w, { accountId: w.cardId }), USER_ID)).rejects.toMatchObject({ statusCode: 400, code: 'RECURRING_PAYER_ON_CARD' });
      await expect(service.createRecurringTransaction(createInput(w, { paidByPersonId: w.inactiveId }), USER_ID)).rejects.toMatchObject({ statusCode: 400, code: 'PAYER_PERSON_INACTIVE' });
      await expect(service.createRecurringTransaction(createInput(w, { paidByPersonId: w.meId }), USER_ID)).rejects.toMatchObject({ statusCode: 400 });
      await expect(service.createRecurringTransaction(createInput(w, { paidByPersonId: randomUUID() }), USER_ID)).rejects.toMatchObject({ statusCode: 404 });
      const ok = await service.createRecurringTransaction(createInput(w), USER_ID);
      expect(ok).toMatchObject({ paidByPersonId: w.personId, accountId: w.accountId });
      expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(0);
    });

    it('updating sets, changes and clears the payer (only for the next occurrences) and keeps the rules', async () => {
      const w = await world();
      const plain = await recurrence(w, { paidByPersonId: null, nextRunAt: utc('2027-02-08') });
      const set = await service.updateRecurringTransaction(plain.id, w.householdId, schema.updateRecurringTransactionSchema.parse({ paidByPersonId: w.personId }), USER_ID);
      expect(set).toMatchObject({ paidByPersonId: w.personId });
      const changed = await service.updateRecurringTransaction(plain.id, w.householdId, schema.updateRecurringTransactionSchema.parse({ paidByPersonId: w.person2Id }), USER_ID);
      expect(changed).toMatchObject({ paidByPersonId: w.person2Id });
      const cleared = await service.updateRecurringTransaction(plain.id, w.householdId, schema.updateRecurringTransactionSchema.parse({ paidByPersonId: null }), USER_ID);
      expect(cleared).toMatchObject({ paidByPersonId: null });

      await expect(service.updateRecurringTransaction(plain.id, w.householdId, schema.updateRecurringTransactionSchema.parse({ paidByPersonId: w.personId, defaultShares: [{ personId: w.person2Id, percent: 50 }] }), USER_ID)).rejects.toMatchObject({ statusCode: 400 });
      await expect(service.updateRecurringTransaction(plain.id, w.householdId, schema.updateRecurringTransactionSchema.parse({ paidByPersonId: w.personId, accountId: w.cardId }), USER_ID)).rejects.toMatchObject({ statusCode: 400 });
      const withPayer = await recurrence(w, { nextRunAt: utc('2027-02-08') });
      await expect(service.updateRecurringTransaction(withPayer.id, w.householdId, schema.updateRecurringTransactionSchema.parse({ defaultShares: [{ personId: w.person2Id, percent: 50 }] }), USER_ID)).rejects.toMatchObject({ statusCode: 400 });
    });

    it('lists and reads the recurrence with the payer', async () => {
      const w = await world();
      const rec = await recurrence(w, { nextRunAt: utc('2027-02-08') });
      const [listed] = await service.listRecurringTransactions({ householdId: w.householdId } as never);
      expect(listed).toMatchObject({ paidByPersonId: w.personId, paidByPerson: { id: w.personId, name: 'Pessoa Teste' } });
      expect(await service.getRecurringTransaction(rec.id)).toMatchObject({ paidByPersonId: w.personId });
    });
  });
});
