import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 ticket 02: the life of a purchase with linked refunds, against a real PostgreSQL, with invented data.
 *
 * Several refunds add up to the purchase; editing the purchase cannot take it below what was refunded nor turn it into
 * something else; deleting it asks what to do with the refunds (DELETE ?refunds=delete|keep; without it, 409).
 * Bodies and query strings go through the route schemas, as in ticket 01's test.
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('the life of a purchase with linked refunds on a real database', () => {
  const scratch = `prumo_test_refundlife_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let schema: typeof import('./transactions.schema.js');
  let householdId: string;
  let cardId: string;
  let checkingId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);

  /** What POST /transactions does: parse the body, then create (linking a recurrence when it fits). */
  async function post(body: Record<string, unknown>, household = householdId) {
    const input = schema.createTransactionSchema.parse(body);
    return svc.createTransactionLinkingRecurrence({ ...input, householdId: household } as never);
  }

  /** What PATCH /transactions/:id does with the fields of this ticket. */
  async function patch(id: string, body: Record<string, unknown>) {
    const input = schema.updateTransactionSchema.parse(body);
    return svc.updateTransaction(id, householdId, input);
  }

  const purchase = (amount: number, accountId = cardId, extra: Record<string, unknown> = {}) =>
    post({ accountId, type: 'EXPENSE', categoryName: 'CLOTHING', amount, description: 'Loja Inventada', date: '2026-12-05', ...extra });

  const refundOf = (purchaseId: string, amount: number, accountId = cardId, extra: Record<string, unknown> = {}) =>
    post({ accountId, type: 'INCOME', categoryName: 'CLOTHING', amount, description: 'Estorno: Loja Inventada', date: '2026-12-08', isRefund: true, refundOfTransactionId: purchaseId, ...extra });

  const invoice = async (accountId: string, month: string) => {
    const inv = await import('./credit-card-invoice.service.js');
    const result = await inv.calculateCreditCardInvoice(accountId, month, householdId);
    return cents(result.data.total);
  };

  const newCard = async (name: string) =>
    (
      await prisma.account.create({
        data: { householdId, name, type: 'CREDIT', closingDay: 25, dueDay: 5, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;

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
    svc = await import('./transactions.service.js');
    schema = await import('./transactions.schema.js');
    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    cardId = await newCard('Cartao Teste');
    checkingId = (
      await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 } })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** What DELETE /transactions/:id does: parse the query string, then delete with the choice about the refunds. */
  async function del(id: string, query: Record<string, unknown> = {}) {
    const { refunds } = schema.deleteTransactionQuerySchema.parse(query);
    return svc.deleteTransaction(id, householdId, { refunds: refunds ?? 'ask' });
  }

  const limitOf = async (id: string) => cents((await prisma.account.findUniqueOrThrow({ where: { id } })).availableLimit);

  it('a second refund fits exactly what is left; one cent more is refused', async () => {
    const buy = await purchase(200);
    await refundOf(buy.id, 50);

    await expect(refundOf(buy.id, 150.01)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 150 } });
    await expect(refundOf(buy.id, 150)).resolves.toMatchObject({ refundOfTransactionId: buy.id });
    expect((await svc.refundDetailOf(buy.id, householdId)).refundableAmount).toBe(0);
  });

  it('the list gives refundedAmount 50 on a purchase of 200 with one refund of 50', async () => {
    const card = await newCard('Cartao Lista Dois');
    const buy = await purchase(200, card);
    await refundOf(buy.id, 50, card);

    const page = await svc.listTransactions({ householdId, accountId: card, limit: 50 } as never);
    const rows = (page as unknown as { data: Array<{ id: string; refundedAmount?: number }> }).data;
    expect(rows.find((r) => r.id === buy.id)?.refundedAmount).toBe(50);
  });

  it('the amount of the purchase cannot go below what was refunded (code with the minimum)', async () => {
    const buy = await purchase(200);
    await refundOf(buy.id, 100);
    await refundOf(buy.id, 50);

    await expect(patch(buy.id, { amount: 100 })).rejects.toMatchObject({
      code: 'TRANSACTION_PURCHASE_BELOW_REFUNDED',
      statusCode: 400,
      params: { minimum: 150 },
    });
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id: buy.id } })).amount)).toBe(20000);
    // exactly what was refunded is still accepted
    await expect(patch(buy.id, { amount: 150 })).resolves.toMatchObject({ id: buy.id });
    expect((await svc.refundDetailOf(buy.id, householdId)).refundableAmount).toBe(0);
  });

  it('a purchase with a linked refund cannot become an income', async () => {
    const buy = await purchase(80, checkingId);
    await refundOf(buy.id, 20, checkingId);

    await expect(patch(buy.id, { type: 'INCOME', categoryName: 'SALARY' })).rejects.toMatchObject({
      code: 'TRANSACTION_REFUNDED_PURCHASE_TYPE',
      statusCode: 400,
    });
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: buy.id } })).type).toBe('EXPENSE');
  });

  it('a purchase with a linked refund cannot become paid by another person', async () => {
    const buy = await purchase(60, checkingId);
    await refundOf(buy.id, 10, checkingId);
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Inventada' } });
    const { convertPayer } = await import('./payer-conversion.js');

    await expect(convertPayer(householdId, buy.id, { paidByPersonId: person.id } as never, 'user-inventado')).rejects.toMatchObject({
      code: 'TRANSACTION_REFUNDED_PURCHASE_TYPE',
    });
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: buy.id } })).paidByPersonId).toBeNull();
  });

  it('a purchase without refunds is edited as before', async () => {
    const buy = await purchase(90, checkingId);
    await expect(patch(buy.id, { amount: 10 })).resolves.toMatchObject({ id: buy.id });
    await expect(patch(buy.id, { type: 'INCOME', categoryName: 'SALARY' })).resolves.toMatchObject({ type: 'INCOME' });
  });

  it('deleting a refund frees its amount on the purchase', async () => {
    const buy = await purchase(120);
    const refund = await refundOf(buy.id, 120);

    await del(refund.id);

    expect((await svc.refundDetailOf(buy.id, householdId)).refundableAmount).toBe(120);
  });

  it('deleting a purchase with refunds without saying what to do with them is refused (409) and nothing changes', async () => {
    const buy = await purchase(200);
    await refundOf(buy.id, 50);
    await refundOf(buy.id, 30);

    await expect(del(buy.id)).rejects.toMatchObject({ code: 'TRANSACTION_PURCHASE_HAS_REFUNDS', statusCode: 409, params: { count: 2 } });
    expect(await prisma.transaction.count({ where: { OR: [{ id: buy.id }, { refundOfTransactionId: buy.id }] } })).toBe(3);
  });

  it('refunds=keep deletes the purchase and leaves the refunds loose, still refunds', async () => {
    const buy = await purchase(200);
    const a = await refundOf(buy.id, 50);

    await del(buy.id, { refunds: 'keep' });

    expect(await prisma.transaction.findUnique({ where: { id: buy.id } })).toBeNull();
    const kept = await prisma.transaction.findUniqueOrThrow({ where: { id: a.id } });
    expect(kept.refundOfTransactionId).toBeNull();
    expect(kept.isRefund).toBe(true);
  });

  it('refunds=delete deletes the purchase and its refunds, and the card is back to how it was', async () => {
    const card = await newCard('Cartao Apagar');
    const limitBefore = await limitOf(card);
    const invoiceBefore = await invoice(card, '2026-12');
    const buy = await purchase(200, card);
    const a = await refundOf(buy.id, 50, card);
    const b = await refundOf(buy.id, 30, card);

    await del(buy.id, { refunds: 'delete' });

    expect(await prisma.transaction.count({ where: { id: { in: [buy.id, a.id, b.id] } } })).toBe(0);
    expect(await limitOf(card)).toBe(limitBefore);
    expect(await invoice(card, '2026-12')).toBe(invoiceBefore);
  });

  it('refunds=delete on a bank account gives the balance back', async () => {
    const bank = (
      await prisma.account.create({ data: { householdId, name: 'Conta Apagar', type: 'CHECKING', balance: 500, totalBalance: 500, availableBalance: 500 } })
    ).id;
    const buy = await purchase(100, bank);
    await refundOf(buy.id, 40, bank);

    await del(buy.id, { refunds: 'delete' });

    expect(cents((await prisma.account.findUniqueOrThrow({ where: { id: bank } })).balance)).toBe(50000);
  });

  it('a purchase without refunds is deleted as before, with no choice needed', async () => {
    const buy = await purchase(25);
    await del(buy.id);
    expect(await prisma.transaction.findUnique({ where: { id: buy.id } })).toBeNull();
  });

  it('the query string only takes delete or keep', () => {
    expect(() => schema.deleteTransactionQuerySchema.parse({ refunds: 'other' })).toThrow();
  });
});
