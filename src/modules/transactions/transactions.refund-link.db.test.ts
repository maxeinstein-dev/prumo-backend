import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 ticket 01: a refund created from the purchase ("Estornar" in the statement) is linked to it, against a real
 * PostgreSQL, with invented data.
 *
 * It goes the way the add sheet does: the body is parsed by the route schema and handed to the service the route calls
 * (createTransactionLinkingRecurrence); the detail is what GET /transactions/:id adds (refundDetailOf). The refund is an
 * INCOME row marked isRefund with `refundOfTransactionId`; the server keeps the sum of the refunds of a purchase within
 * its amount, in cents, and refuses a target that is not a plain purchase of the same household.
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

describe.skipIf(!adminUrl)('refund linked to the purchase on a real database', () => {
  const scratch = `prumo_test_refundlink_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let schema: typeof import('./transactions.schema.js');
  let householdId: string;
  let otherHouseholdId: string;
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
    otherHouseholdId = (await prisma.household.create({ data: { name: 'Outra Casa' } })).id;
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

  it('a refund of the whole purchase is created linked to it, and the purchase reads it back', async () => {
    const buy = await purchase(120);

    const refund = await refundOf(buy.id, 120);

    expect(refund).toMatchObject({ type: 'INCOME', isRefund: true, refundOfTransactionId: buy.id });
    const detail = await svc.refundDetailOf(buy.id, householdId);
    expect(detail.refundedAmount).toBe(120);
    expect(detail.refunds).toEqual([expect.objectContaining({ id: refund.id, amount: 120, date: '2026-12-08' })]);
    expect(detail.refundableAmount).toBe(0);
    const back = await svc.refundDetailOf(refund.id, householdId);
    expect(back.refundOf).toMatchObject({ id: buy.id, amount: 120, description: 'Loja Inventada' });
    // a refund is not a purchase: nothing to refund on it
    expect(back.refundableAmount).toBe(0);
  });

  it('a partial refund on a bank account is accepted and leaves the rest to refund', async () => {
    const buy = await purchase(80, checkingId);

    await refundOf(buy.id, 30, checkingId);

    const detail = await svc.refundDetailOf(buy.id, householdId);
    expect(detail.refundedAmount).toBe(30);
    expect(detail.refundableAmount).toBe(50);
  });

  it('a refund over what is left of the purchase is refused with the code and how much can still be refunded, and writes nothing', async () => {
    const buy = await purchase(100);
    await refundOf(buy.id, 60);
    const before = await prisma.transaction.count({ where: { householdId } });

    await expect(refundOf(buy.id, 40.01)).rejects.toMatchObject({
      code: 'TRANSACTION_REFUND_OVER_PURCHASE',
      statusCode: 400,
      params: { remaining: 40 },
    });
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(before);
    // exactly what is left is still accepted
    await expect(refundOf(buy.id, 40)).resolves.toMatchObject({ refundOfTransactionId: buy.id });
  });

  it('a target of another household is refused', async () => {
    const otherCard = (
      await prisma.account.create({
        data: { householdId: otherHouseholdId, name: 'Cartao Outra', type: 'CREDIT', closingDay: 25, dueDay: 5, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;
    const foreign = await post({ accountId: otherCard, type: 'EXPENSE', categoryName: 'CLOTHING', amount: 50, description: 'Loja Inventada', date: '2026-12-05' }, otherHouseholdId);

    await expect(refundOf(foreign.id, 10)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_TARGET_NOT_FOUND', statusCode: 400 });
  });

  it('a target that is not a plain purchase is refused: an income, another refund, a payment of an invoice', async () => {
    const income = await post({ accountId: checkingId, type: 'INCOME', categoryName: 'SALARY', amount: 300, description: 'Renda', date: '2026-12-05' });
    await expect(refundOf(income.id, 10, checkingId)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_TARGET_NOT_PURCHASE', statusCode: 400 });

    const buy = await purchase(50);
    const first = await refundOf(buy.id, 10);
    await expect(refundOf(first.id, 5)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_TARGET_NOT_PURCHASE' });

    const payment = await prisma.transaction.create({
      data: {
        householdId, type: 'EXPENSE', accountId: checkingId, categoryName: 'OTHER_EXPENSES', amount: 50, date: new Date('2026-12-06'),
        invoicePaymentAccountId: cardId, invoicePaymentMonth: '2026-12', attachmentUrl: `invoice_pay:${cardId}:2026-11`,
      },
    });
    await expect(refundOf(payment.id, 5, checkingId)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_TARGET_NOT_PURCHASE' });
    // the screen is told there is nothing to refund on it
    expect((await svc.refundDetailOf(payment.id, householdId)).refundableAmount).toBe(0);
  });

  it('a link on a row that is not a refund is refused', async () => {
    const buy = await purchase(50);

    await expect(
      post({ accountId: cardId, type: 'INCOME', categoryName: 'CLOTHING', amount: 10, description: 'x', date: '2026-12-08', refundOfTransactionId: buy.id }),
    ).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_LINK_NOT_REFUND', statusCode: 400 });
  });

  it('a client that does not send the field writes and reads as before', async () => {
    const buy = await purchase(70);
    const loose = await post({ accountId: cardId, type: 'INCOME', categoryName: 'CLOTHING', amount: 20, description: 'devolucao', date: '2026-12-08', isRefund: true });

    expect(loose.refundOfTransactionId).toBeNull();
    const detail = await svc.refundDetailOf(buy.id, householdId);
    expect(detail.refundedAmount).toBe(0);
    expect(detail.refunds).toEqual([]);
    const old = await svc.refundDetailOf(loose.id, householdId);
    expect(old.refundOf).toBeNull();
  });

  it('the invoice of the card and the spending of the category are the same as with a loose refund of the same amount', async () => {
    const linkedCard = await newCard('Cartao Ligado');
    const looseCard = await newCard('Cartao Solto');
    const linkedBuy = await post({ accountId: linkedCard, type: 'EXPENSE', categoryName: 'PHARMACY', amount: 90, description: 'Farmacia', date: '2026-12-05' });
    await post({ accountId: looseCard, type: 'EXPENSE', categoryName: 'PHARMACY', amount: 90, description: 'Farmacia', date: '2026-12-05' });

    await post({ accountId: linkedCard, type: 'INCOME', categoryName: 'PHARMACY', amount: 35, description: 'Estorno', date: '2026-12-08', isRefund: true, refundOfTransactionId: linkedBuy.id });
    await post({ accountId: looseCard, type: 'INCOME', categoryName: 'PHARMACY', amount: 35, description: 'Estorno', date: '2026-12-08', isRefund: true });

    expect(await invoice(linkedCard, '2026-12')).toBe(await invoice(looseCard, '2026-12'));
    const [linked, loose] = await Promise.all(
      [linkedCard, looseCard].map((id) => prisma.account.findUniqueOrThrow({ where: { id } }).then((a) => cents(a.availableLimit))),
    );
    expect(linked).toBe(loose);
    const spending = await svc.getSpendingByCategory({ householdId, month: '2026-12' } as never);
    const pharmacy = spending.find((c) => c.categoryName === 'PHARMACY');
    // two purchases of 90 and two refunds of 35, linked or not: 110 either way
    expect(cents(pharmacy?.total)).toBe(11000);
  });

  it('PATCH links a loose refund, keeps the ceiling on a new amount and null undoes the link', async () => {
    const buy = await purchase(60);
    const loose = await post({ accountId: cardId, type: 'INCOME', categoryName: 'CLOTHING', amount: 20, description: 'devolucao', date: '2026-12-08', isRefund: true });

    await patch(loose.id, { refundOfTransactionId: buy.id });
    expect((await svc.refundDetailOf(buy.id, householdId)).refundedAmount).toBe(20);

    await expect(patch(loose.id, { amount: 60.01 })).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 60 } });

    await patch(loose.id, { refundOfTransactionId: null });
    expect((await svc.refundDetailOf(buy.id, householdId)).refundedAmount).toBe(0);
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: loose.id } });
    expect(row.isRefund).toBe(true);
  });

  it('the statement list says how much of each purchase was refunded', async () => {
    const listCard = await newCard('Cartao Lista');
    const buy = await post({ accountId: listCard, type: 'EXPENSE', categoryName: 'CLOTHING', amount: 200, description: 'Loja Lista', date: '2026-12-05' });
    await refundOf(buy.id, 50, listCard);

    const page = await svc.listTransactions({ householdId, accountId: listCard, limit: 50 } as never);
    const rows = (page as unknown as { data: Array<{ id: string; type: string; refundedAmount?: number; refundableAmount?: number }> }).data;
    expect(rows.find((r) => r.id === buy.id)).toMatchObject({ refundedAmount: 50, refundableAmount: 150 });
    // the refund itself carries neither
    const refundRow = rows.find((r) => r.type === 'INCOME');
    expect(refundRow?.refundableAmount).toBeUndefined();
  });
});
