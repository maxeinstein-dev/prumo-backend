import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 ticket 03: the refund of a purchase in installments, against a real PostgreSQL, with invented data.
 *
 * "Estornar" on any installment refunds the WHOLE purchase: the ceiling is the sum of the series (only the installments
 * that exist, for a history imported from the middle) and counts the refunds linked to any installment of it. The refund
 * is one row, on its own date, in the invoice of that date; no installment changes. Deleting the series (all, or from
 * number N on) asks what to do with the refunds linked to the installments that go, like the single delete of ticket 02.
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

describe.skipIf(!adminUrl)('the refund of a purchase in installments on a real database', () => {
  const scratch = `prumo_test_refundinst_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let schema: typeof import('./transactions.schema.js');
  let householdId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);
  /** A purchase day as the API receives it: local midnight (localDateSchema). */
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 0, 0, 0, 0);
  const MONTHS = ['2026-12', '2027-01', '2027-02', '2027-03', '2027-04'];

  /** What POST /transactions does: parse the body, then create (linking a recurrence when it fits). */
  async function post(body: Record<string, unknown>) {
    const input = schema.createTransactionSchema.parse(body);
    return svc.createTransactionLinkingRecurrence({ ...input, householdId } as never);
  }
  async function patch(id: string, body: Record<string, unknown>) {
    return svc.updateTransaction(id, householdId, schema.updateTransactionSchema.parse(body));
  }
  /** What DELETE /transactions/installments/:installmentId does: parse the query string, then delete the series. */
  async function delSeries(installmentId: string, query: Record<string, unknown> = {}) {
    const { fromNumber, refunds } = schema.deleteInstallmentSeriesQuerySchema.parse(query) as { fromNumber?: number; refunds?: 'delete' | 'keep' };
    return svc.deleteInstallmentSeries(installmentId, householdId, { fromNumber, refunds: refunds ?? 'ask' } as never);
  }

  async function newCard(name: string) {
    return (
      await prisma.account.create({
        data: { householdId, name, type: 'CREDIT', closingDay: 3, dueDay: 10, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;
  }

  /** 300,00 in 3x on 07/12: installments on 07/12, 07/01 and 07/02 (invoices of January, February and March). */
  async function buy(cardId: string, amount = 300, installments = 3) {
    const plan = await svc.createInstallmentPurchase({ householdId, accountId: cardId, categoryName: 'CLOTHING', amount, installments, date: day(2026, 12, 7), description: 'Loja Inventada' } as never);
    return { installmentId: plan.installmentId, ids: plan.transactionIds as string[] };
  }

  const refundOf = (cardId: string, purchaseId: string, amount: number, date = '2027-01-10') =>
    post({ accountId: cardId, type: 'INCOME', categoryName: 'CLOTHING', amount, description: 'Estorno: Loja Inventada', date, isRefund: true, refundOfTransactionId: purchaseId });

  /** Which invoice (YYYY-MM) each row of the card falls in, read from the real invoice of the card. */
  async function invoiceOfEachRow(cardId: string) {
    const invoice = await import('./credit-card-invoice.service.js');
    const byId: Record<string, string[]> = {};
    for (const month of MONTHS) {
      const result = await invoice.calculateCreditCardInvoice(cardId, month, householdId, { limit: 100 });
      for (const row of result.data.invoiceTransactions as Array<{ id: string }>) (byId[row.id] ??= []).push(month);
    }
    return byId;
  }

  async function snapshot(ids: string[]) {
    const rows = await prisma.transaction.findMany({ where: { id: { in: ids } }, orderBy: { installmentNumber: 'asc' } });
    return rows.map((r) => ({ id: r.id, amount: cents(r.amount), date: r.date.toISOString(), n: r.installmentNumber }));
  }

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
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a refund of the whole 300,00 linked to installment 2 is accepted; one cent more is refused; no installment changes', async () => {
    const card = await newCard('Cartao Inteira');
    const { ids } = await buy(card);
    const before = await snapshot(ids);
    const invoicesBefore = await invoiceOfEachRow(card);

    const refund = await refundOf(card, ids[1]!, 300);
    expect(refund).toMatchObject({ refundOfTransactionId: ids[1] });
    await expect(refundOf(card, ids[2]!, 0.01)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 0 } });

    expect(await snapshot(ids)).toEqual(before);
    const invoicesAfter = await invoiceOfEachRow(card);
    for (const id of ids) expect(invoicesAfter[id]).toEqual(invoicesBefore[id]);
    expect(invoicesBefore[ids[0]!]).toEqual(['2027-01']);
    expect(invoicesBefore[ids[1]!]).toEqual(['2027-02']);
    expect(invoicesBefore[ids[2]!]).toEqual(['2027-03']);
    // dated 10/01, after the closing of the 3rd: the February invoice
    expect(invoicesAfter[refund.id]).toEqual(['2027-02']);
  });

  it('a refund dated before the closing falls in the invoice of that month', async () => {
    const card = await newCard('Cartao Antes');
    const { ids } = await buy(card);
    const refund = await refundOf(card, ids[2]!, 50, '2027-01-02');
    expect((await invoiceOfEachRow(card))[refund.id]).toEqual(['2027-01']);
  });

  it('refunds linked to different installments add up to the same ceiling', async () => {
    const card = await newCard('Cartao Teto');
    const { ids } = await buy(card);
    await refundOf(card, ids[0]!, 100);
    await expect(refundOf(card, ids[2]!, 200.01)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 200 } });
    await expect(refundOf(card, ids[2]!, 200)).resolves.toMatchObject({ refundOfTransactionId: ids[2] });
  });

  it('editing a refund counts the refunds of the other installments', async () => {
    const card = await newCard('Cartao Edita');
    const { ids } = await buy(card);
    await refundOf(card, ids[0]!, 200);
    const second = await refundOf(card, ids[1]!, 50);
    await expect(patch(second.id, { amount: 100.01 })).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 100 } });
    await expect(patch(second.id, { amount: 100 })).resolves.toBeTruthy();
  });

  it('the detail of any installment says what was refunded of the whole purchase, with every refund of the series', async () => {
    const card = await newCard('Cartao Detalhe');
    const { ids } = await buy(card);
    const a = await refundOf(card, ids[0]!, 40);
    const b = await refundOf(card, ids[2]!, 60);
    for (const id of ids) {
      const detail = await svc.refundDetailOf(id, householdId);
      expect(detail).toMatchObject({ refundedAmount: 100, refundableAmount: 200, purchaseTotal: 300 });
      expect(detail.refunds.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    }
    // the refund still points at the installment it was made from
    expect((await svc.refundDetailOf(b.id, householdId)).refundOf?.id).toBe(ids[2]);
  });

  it('the list gives every installment the refunded amount and what is left of the whole purchase', async () => {
    const card = await newCard('Cartao Lista');
    const { ids } = await buy(card);
    await refundOf(card, ids[1]!, 120);
    const single = await post({ accountId: card, type: 'EXPENSE', categoryName: 'CLOTHING', amount: 80, description: 'Avulsa Inventada', date: '2026-12-09' });

    const page = await svc.listTransactions({ householdId, accountId: card, limit: 50 } as never);
    const rows = (page as unknown as { data: Array<{ id: string; refundedAmount?: number; refundableAmount?: number; purchaseTotal?: number }> }).data;
    for (const id of ids) expect(rows.find((r) => r.id === id)).toMatchObject({ refundedAmount: 120, refundableAmount: 180, purchaseTotal: 300 });
    expect(rows.find((r) => r.id === single.id)).toMatchObject({ refundedAmount: 0, refundableAmount: 80, purchaseTotal: 80 });
  });

  it('an incomplete series (imported from the middle): the ceiling is the sum of the installments that exist', async () => {
    const card = await newCard('Cartao Incompleta');
    const installmentId = 'imp:serie-inventada-03';
    const rows = [];
    for (const n of [2, 3]) {
      rows.push(
        await prisma.transaction.create({
          data: { householdId, type: 'EXPENSE', accountId: card, categoryName: 'CLOTHING', amount: 100, description: 'Loja Importada', date: day(2027, n - 1, 7), paid: true, installmentId, installmentNumber: n, totalInstallments: 3 },
        }),
      );
    }
    await expect(refundOf(card, rows[0]!.id, 200.01)).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 200 } });
    await expect(refundOf(card, rows[0]!.id, 200)).resolves.toBeTruthy();
    expect((await svc.refundDetailOf(rows[1]!.id, householdId)).purchaseTotal).toBe(200);
  });

  it('lowering an installment below what is left of the refunded purchase is refused', async () => {
    const card = await newCard('Cartao Baixa');
    const { ids } = await buy(card);
    await refundOf(card, ids[1]!, 250);
    // the series would add up to 240,00 with 250,00 refunded: installment 1 cannot go below 50,00
    await expect(patch(ids[0]!, { amount: 40 })).rejects.toMatchObject({ code: 'TRANSACTION_PURCHASE_BELOW_REFUNDED', params: { minimum: 50 } });
    await expect(patch(ids[0]!, { amount: 50 })).resolves.toBeTruthy();
  });

  it('deleting the series with refunds asks; keep leaves them loose, delete takes them along and gives the card back', async () => {
    const card = await newCard('Cartao Apaga');
    const cardState = async () => {
      const acc = await prisma.account.findUniqueOrThrow({ where: { id: card } });
      return { balance: cents(acc.balance), limit: cents(acc.availableLimit) };
    };
    const empty = await cardState();

    const first = await buy(card);
    const refund = await refundOf(card, first.ids[1]!, 100);
    await expect(delSeries(first.installmentId)).rejects.toMatchObject({ code: 'TRANSACTION_PURCHASE_HAS_REFUNDS', params: { count: 1 } });
    expect(await prisma.transaction.count({ where: { installmentId: first.installmentId } })).toBe(3);

    await delSeries(first.installmentId, { refunds: 'keep' });
    const kept = await prisma.transaction.findUniqueOrThrow({ where: { id: refund.id } });
    expect(kept).toMatchObject({ refundOfTransactionId: null, isRefund: true });
    await svc.deleteTransaction(refund.id, householdId);
    expect(await cardState()).toEqual(empty);

    const second = await buy(card);
    const r2 = await refundOf(card, second.ids[0]!, 30);
    const r3 = await refundOf(card, second.ids[2]!, 20);
    await delSeries(second.installmentId, { refunds: 'delete' });
    expect(await prisma.transaction.count({ where: { id: { in: [...second.ids, r2.id, r3.id] } } })).toBe(0);
    expect(await cardState()).toEqual(empty);
  });

  it('"from number 2 on" only asks about the refunds of the installments that go', async () => {
    const card = await newCard('Cartao Proximas');
    const { installmentId, ids } = await buy(card);
    const onFirst = await refundOf(card, ids[0]!, 30);
    await delSeries(installmentId, { fromNumber: 2 });
    expect(await prisma.transaction.count({ where: { installmentId } })).toBe(1);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: onFirst.id } })).refundOfTransactionId).toBe(ids[0]);

    const other = await buy(card);
    await refundOf(card, other.ids[2]!, 10);
    await expect(delSeries(other.installmentId, { fromNumber: 2 })).rejects.toMatchObject({ code: 'TRANSACTION_PURCHASE_HAS_REFUNDS', params: { count: 1 } });
  });
});
