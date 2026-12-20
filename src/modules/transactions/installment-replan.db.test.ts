import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P48 04: a purchase made in cash on the card becomes a purchase in installments (PUT /transactions/:id/installment-plan),
 * against a real PostgreSQL, with invented data.
 *
 * The original row BECOMES installment 1 (same id, same date, everything linked to it stays), installments 2..N are
 * born by the one rule of P31, the total does not change, so the card balance and limit end where they were. `preview`
 * writes nothing. A paid invoice that would change is refused unless the user confirmed it (ticket 06).
 *
 * Card closes on the 3rd and is due on the 10th: the invoice "2027-01" is 3 Dec..2 Jan, "2027-02" is 3 Jan..2 Feb,
 * "2027-03" is 3 Feb..2 Mar. Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('a purchase in cash on the card becomes installments, on a real database', () => {
  const scratch = `prumo_test_replan_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let replan: typeof import('./installment-replan.service.js');
  let schema: typeof import('./transactions.schema.js');
  let householdId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);
  /** A purchase day as the API receives it: local midnight (localDateSchema). */
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 0, 0, 0, 0);
  const MONTHS = ['2026-10', '2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05'];

  async function newCard(name: string) {
    return (
      await prisma.account.create({
        data: { householdId, name, type: 'CREDIT', closingDay: 3, dueDay: 10, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;
  }

  async function cardState(cardId: string) {
    const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
    return { balance: cents(card.balance), total: cents(card.totalBalance), available: cents(card.availableBalance), limit: cents(card.availableLimit) };
  }

  /** What POST /transactions does: parse the body, then create. */
  async function post(body: Record<string, unknown>) {
    const input = schema.createTransactionSchema.parse(body);
    return svc.createTransactionLinkingRecurrence({ ...input, householdId } as never);
  }

  /** A purchase in cash of `amount` on 07/12/2026 (invoice of January). */
  const buyInCash = (cardId: string, amount = 300, extra: Record<string, unknown> = {}) =>
    post({ accountId: cardId, type: 'EXPENSE', categoryName: 'CLOTHING', amount, description: 'Loja Inventada', notes: 'nota inventada', date: '2026-12-07', ...extra });

  /** What PUT /transactions/:id/installment-plan does: parse the body, then replan. */
  async function put(transactionId: string, body: Record<string, unknown>) {
    const input = schema.installmentPlanSchema.parse(body);
    return replan.replanInstallments(transactionId, householdId, input);
  }

  async function invoiceOfEachRow(cardId: string) {
    const invoice = await import('./credit-card-invoice.service.js');
    const byId: Record<string, string[]> = {};
    for (const month of MONTHS) {
      const result = await invoice.calculateCreditCardInvoice(cardId, month, householdId, { limit: 100 });
      for (const row of result.data.invoiceTransactions as Array<{ id: string }>) (byId[row.id] ??= []).push(month);
    }
    return byId;
  }

  async function statementTotal(cardId: string, month: string) {
    const invoice = await import('./credit-card-invoice.service.js');
    return cents((await invoice.calculateCreditCardInvoice(cardId, month, householdId, { limit: 1 })).data.statementTotal);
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
    replan = await import('./installment-replan.service.js');
    schema = await import('./transactions.schema.js');
    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('300,00 in cash on 07/12 becomes 3x of 100,00: the original row is 1/3, one installment per invoice, balance and limit equal', async () => {
    const card = await newCard('Cartao Tres');
    const purchase = await buyInCash(card);
    const before = await cardState(card);

    const result = await put(purchase.id, { installments: 3 });
    expect(result.preview).toBe(false);
    expect(result.rows).toEqual([
      { number: 1, amount: 100, date: '2026-12-07', invoiceMonth: '2027-01', invoiceState: expect.any(String) },
      { number: 2, amount: 100, date: '2027-01-07', invoiceMonth: '2027-02', invoiceState: expect.any(String) },
      { number: 3, amount: 100, date: '2027-02-07', invoiceMonth: '2027-03', invoiceState: expect.any(String) },
    ]);
    expect(result.paidInvoices).toEqual([]);

    const original = await prisma.transaction.findUniqueOrThrow({ where: { id: purchase.id } });
    expect(cents(original.amount)).toBe(10000);
    expect(original.installmentNumber).toBe(1);
    expect(original.totalInstallments).toBe(3);
    expect(original.installmentId).toMatch(/^inst:[0-9a-f-]{36}$/);
    expect(original.date.toISOString().slice(0, 10)).toBe('2026-12-07');

    const series = await prisma.transaction.findMany({ where: { installmentId: original.installmentId }, orderBy: { installmentNumber: 'asc' } });
    expect(series.map((r) => [r.installmentNumber, cents(r.amount), r.totalInstallments])).toEqual([[1, 10000, 3], [2, 10000, 3], [3, 10000, 3]]);
    expect(series[0]!.id).toBe(purchase.id);
    expect(result.transactionIds).toEqual(series.map((r) => r.id));
    // installments 2..N inherit description, category and notes
    for (const row of series) expect([row.description, row.categoryName, row.notes, row.type, row.accountId]).toEqual(['Loja Inventada', 'CLOTHING', 'nota inventada', 'EXPENSE', card]);

    const byId = await invoiceOfEachRow(card);
    expect(series.map((r) => byId[r.id])).toEqual([['2027-01'], ['2027-02'], ['2027-03']]);
    for (const month of ['2027-01', '2027-02', '2027-03']) expect(await statementTotal(card, month)).toBe(10000);

    expect(await cardState(card)).toEqual(before);
  });

  it('100,00 in 3x: 33,34 + 33,33 + 33,33 and the total is kept to the cent', async () => {
    const card = await newCard('Cartao Centavos');
    const purchase = await buyInCash(card, 100);
    const before = await cardState(card);
    const result = await put(purchase.id, { installments: 3 });
    expect(result.rows.map((r: { amount: number }) => cents(r.amount))).toEqual([3334, 3333, 3333]);
    const series = await prisma.transaction.findMany({ where: { installmentId: result.installmentId! } });
    expect(series.reduce((sum, r) => sum + cents(r.amount), 0)).toBe(10000);
    expect(await cardState(card)).toEqual(before);
  });

  it('preview answers the plan and writes nothing', async () => {
    const card = await newCard('Cartao Previa');
    const purchase = await buyInCash(card);
    const count = await prisma.transaction.count({ where: { householdId } });
    const before = await cardState(card);

    const result = await put(purchase.id, { installments: 3, preview: true });
    expect(result.preview).toBe(true);
    expect(result.installmentId).toBeNull();
    expect(result.rows.map((r: { amount: number }) => r.amount)).toEqual([100, 100, 100]);

    expect(await prisma.transaction.count({ where: { householdId } })).toBe(count);
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: purchase.id } });
    expect([cents(row.amount), row.installmentId, row.installmentNumber]).toEqual([30000, null, null]);
    expect(await cardState(card)).toEqual(before);
  });

  it('the bank line, the sourceRef and a linked refund stay on the original row; the new ones take the future references', async () => {
    const card = await newCard('Cartao Vinculos');
    const purchase = await buyInCash(card, 300, { sourceRef: 'notif:inventada01' });
    await prisma.transactionExternalRef.create({ data: { householdId, transactionId: purchase.id, ref: 'ofx:inventada:0000aaaa' } });
    const refund = await post({ accountId: card, type: 'INCOME', categoryName: 'CLOTHING', amount: 40, description: 'Estorno: Loja Inventada', date: '2026-12-15', isRefund: true, refundOfTransactionId: purchase.id });

    const result = await put(purchase.id, { installments: 3 });

    const original = await prisma.transaction.findUniqueOrThrow({ where: { id: purchase.id }, include: { externalRefs: true } });
    expect(original.sourceRef).toBe('notif:inventada01');
    expect(original.externalRefs.map((r) => r.ref)).toEqual(['ofx:inventada:0000aaaa']);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: refund.id } })).refundOfTransactionId).toBe(purchase.id);

    const others = await prisma.transaction.findMany({ where: { installmentId: result.installmentId!, NOT: { id: purchase.id } }, orderBy: { installmentNumber: 'asc' } });
    expect(others.map((r) => r.sourceRef)).toEqual(['notif:inventada01:f1', 'notif:inventada01:f2']);

    // the ceiling of the refunds is still the whole purchase (P48 03: the series)
    await expect(
      post({ accountId: card, type: 'INCOME', categoryName: 'CLOTHING', amount: 260.01, description: 'Estorno: Loja Inventada', date: '2026-12-16', isRefund: true, refundOfTransactionId: others[0]!.id }),
    ).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 260 } });
  });

  it('a purchase typed by hand gives installments without a reference', async () => {
    const card = await newCard('Cartao Manual');
    const purchase = await buyInCash(card);
    const result = await put(purchase.id, { installments: 2 });
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId! } });
    expect(rows.map((r) => r.sourceRef)).toEqual([null, null]);
  });

  it('a proportional split with a person is replicated on every installment; an exact split is refused', async () => {
    const card = await newCard('Cartao Divisao');
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Inventada' } });
    const purchase = await buyInCash(card);
    await prisma.transactionShare.create({ data: { householdId, transactionId: purchase.id, personId: person.id, amount: 150, direction: 'THEY_OWE_ME', strategy: 'percent' } });

    const result = await put(purchase.id, { installments: 3 });
    const shares = await prisma.transactionShare.findMany({ where: { transaction: { installmentId: result.installmentId! } }, include: { transaction: true } });
    expect(shares.map((s) => [s.transaction.installmentNumber, cents(s.amount), s.strategy, s.personId]).sort()).toEqual([
      [1, 5000, 'percent', person.id],
      [2, 5000, 'percent', person.id],
      [3, 5000, 'percent', person.id],
    ]);

    const exact = await buyInCash(card, 200);
    await prisma.transactionShare.create({ data: { householdId, transactionId: exact.id, personId: person.id, amount: 70, direction: 'THEY_OWE_ME', strategy: 'exact' } });
    const count = await prisma.transaction.count({ where: { householdId } });
    await expect(put(exact.id, { installments: 2 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_SPLIT_NOT_PROPORTIONAL', statusCode: 409 });
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(count);
  });

  it('refuses what is not a plain purchase in cash on a card, with its own code and nothing written', async () => {
    const card = await newCard('Cartao Recusas');
    const bank = await prisma.account.create({ data: { householdId, name: 'Conta Inventada', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 } });
    const onBank = await post({ accountId: bank.id, type: 'EXPENSE', categoryName: 'CLOTHING', amount: 90, description: 'Compra Conta', date: '2026-12-07' });
    const income = await post({ accountId: card, type: 'INCOME', categoryName: 'SALARY', amount: 90, description: 'Receita Inventada', date: '2026-12-07' });
    const refund = await post({ accountId: card, type: 'INCOME', categoryName: 'CLOTHING', amount: 10, description: 'Estorno solto', date: '2026-12-07', isRefund: true });
    const tiny = await buyInCash(card, 0.02);
    const already = await svc.createInstallmentPurchase({ householdId, accountId: card, categoryName: 'CLOTHING', amount: 90, installments: 3, date: day(2026, 12, 7), description: 'Ja Parcelada' } as never);
    const count = await prisma.transaction.count({ where: { householdId } });
    const state = await cardState(card);

    await expect(put(onBank.id, { installments: 3 })).rejects.toMatchObject({ code: 'INSTALLMENT_ONLY_CARD' });
    await expect(put(income.id, { installments: 3 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_NOT_PURCHASE', statusCode: 409 });
    await expect(put(refund.id, { installments: 3 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_NOT_PURCHASE' });
    await expect(put(tiny.id, { installments: 3 })).rejects.toMatchObject({ code: 'INSTALLMENT_AMOUNT_TOO_SMALL' });
    // P48 05: the same number of installments (or "in cash" on a purchase in cash) changes nothing and writes nothing
    expect((await put(already.transactionIds[1]!, { installments: 3 })).transactionIds).toEqual(already.transactionIds);
    expect((await put(tiny.id, { installments: 1 })).transactionIds).toEqual([tiny.id]);
    await expect(put(onBank.id, { installments: 1 })).rejects.toMatchObject({ code: 'INSTALLMENT_ONLY_CARD' });
    await expect(put(onBank.id, { installments: 0 })).rejects.toMatchObject({ name: 'ZodError' });
    await expect(put(onBank.id, { installments: 121 })).rejects.toMatchObject({ name: 'ZodError' });

    const other = (await prisma.household.create({ data: { name: 'Outra Casa' } })).id;
    await expect(replan.replanInstallments(tiny.id, other, { installments: 2 })).rejects.toMatchObject({ statusCode: 404 });

    expect(await prisma.transaction.count({ where: { householdId } })).toBe(count);
    expect(await cardState(card)).toEqual(state);
  });

  it('a paid invoice that would change is refused (409) with nothing written; the preview lists it', async () => {
    const card = await newCard('Cartao Paga');
    const bank = await prisma.account.create({ data: { householdId, name: 'Conta Pagadora', type: 'CHECKING', balance: 5000, totalBalance: 5000, availableBalance: 5000 } });
    // 10/10/2026, after the closing of the 3rd: invoice of November, closed on 03/11 and paid in full
    const purchase = await post({ accountId: card, type: 'EXPENSE', categoryName: 'CLOTHING', amount: 300, description: 'Loja Paga', date: '2026-10-10' });
    const invoice = await import('./credit-card-invoice.service.js');
    await invoice.payCreditCardInvoice({ accountId: card, householdId, sourceAccountId: bank.id, month: '2026-11', amount: 300, paymentDate: day(2026, 11, 8) } as never);

    const preview = await put(purchase.id, { installments: 3, preview: true });
    expect(preview.rows[0]).toMatchObject({ invoiceMonth: '2026-11', invoiceState: 'paid' });
    expect(preview.paidInvoices).toEqual([{ month: '2026-11', before: 300, after: 100, difference: -200 }]);

    const count = await prisma.transaction.count({ where: { householdId } });
    const state = await cardState(card);
    // P48 06: the refusal carries the list, so the screen can say what changes
    await expect(put(purchase.id, { installments: 3 })).rejects.toMatchObject({
      code: 'INSTALLMENT_PLAN_PAID_INVOICE',
      statusCode: 409,
      params: { month: '2026-11', count: 1, before: 300, after: 100, difference: -200, paidInvoices: [{ month: '2026-11', before: 300, after: 100, difference: -200 }] },
    });
    await expect(put(purchase.id, { installments: 3, acknowledgePaidInvoices: false })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_PAID_INVOICE' });
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(count);
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id: purchase.id } })).amount)).toBe(30000);
    expect(await cardState(card)).toEqual(state);

    // P48 06: confirmed, it is written; the payment is untouched and November keeps 200,00 of credit (it covers the next invoices)
    const paymentsBefore = await prisma.transaction.findMany({ where: { householdId, accountId: bank.id }, select: { id: true, amount: true, date: true } });
    const result = await put(purchase.id, { installments: 3, acknowledgePaidInvoices: true });
    expect(result.transactionIds).toHaveLength(3);
    expect(result.paidInvoices).toEqual([{ month: '2026-11', before: 300, after: 100, difference: -200 }]);
    expect(await prisma.transaction.findMany({ where: { householdId, accountId: bank.id }, select: { id: true, amount: true, date: true } })).toEqual(paymentsBefore);
    const november = (await invoice.calculateCreditCardInvoice(card, '2026-11', householdId, { limit: 1 })).data;
    expect([cents(november.statementTotal), cents(november.currentPayments), cents(november.remainingToPay), november.isPaid]).toEqual([10000, 30000, 0, true]);
    // the 200,00 left of the payment covers the installments of December and January: nothing to pay there
    for (const month of ['2026-12', '2027-01']) {
      const next = (await invoice.calculateCreditCardInvoice(card, month, householdId, { limit: 1 })).data;
      expect([month, cents(next.statementTotal), cents(next.remainingToPay), next.coveredByMonths]).toEqual([month, 10000, 0, ['2026-11']]);
    }
    expect(await cardState(card)).toEqual(state);
  });

  it('06: in 3x with the first invoice paid, "in cash" and 3x -> 2x are refused without the confirmation and leave a difference to pay with it', async () => {
    const card = await newCard('Cartao Paga Serie');
    const bank = await prisma.account.create({ data: { householdId, name: 'Conta Pagadora Serie', type: 'CHECKING', balance: 5000, totalBalance: 5000, availableBalance: 5000 } });
    const invoice = await import('./credit-card-invoice.service.js');
    // 300,00 in 3x on 10/10/2026: 100,00 in the invoices of November (paid), December and January
    const cash = await svc.createInstallmentPurchase({ householdId, accountId: card, categoryName: 'CLOTHING', amount: 300, installments: 3, date: day(2026, 10, 10), description: 'Serie Paga' } as never);
    const swap = await svc.createInstallmentPurchase({ householdId, accountId: card, categoryName: 'CLOTHING', amount: 300, installments: 3, date: day(2026, 10, 10), description: 'Serie Troca' } as never);
    await invoice.payCreditCardInvoice({ accountId: card, householdId, sourceAccountId: bank.id, month: '2026-11', amount: 200, paymentDate: day(2026, 11, 8) } as never);
    const state = await cardState(card);

    const toCash = { month: '2026-11', before: 200, after: 400, difference: 200 };
    expect((await put(cash.transactionIds[1] as string, { installments: 1, preview: true })).paidInvoices).toEqual([toCash]);
    await expect(put(cash.transactionIds[1] as string, { installments: 1 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_PAID_INVOICE', params: { paidInvoices: [toCash] } });
    await expect(put(swap.transactionIds[0] as string, { installments: 2 })).rejects.toMatchObject({
      code: 'INSTALLMENT_PLAN_PAID_INVOICE',
      params: { paidInvoices: [{ month: '2026-11', before: 200, after: 250, difference: 50 }] },
    });
    expect(await prisma.transaction.count({ where: { installmentId: { in: [cash.installmentId, swap.installmentId] } } })).toBe(6);

    await put(cash.transactionIds[1] as string, { installments: 1, acknowledgePaidInvoices: true });
    await put(swap.transactionIds[0] as string, { installments: 2, acknowledgePaidInvoices: true });
    const november = (await invoice.calculateCreditCardInvoice(card, '2026-11', householdId, { limit: 1 })).data;
    // 300,00 + 150,00 in November now; the 200,00 paid stays; 250,00 left to pay
    expect([cents(november.statementTotal), cents(november.currentPayments), cents(november.remainingToPay)]).toEqual([45000, 20000, 25000]);
    expect(await cardState(card)).toEqual(state);
  });

  it('the new series is deleted like any other ("all", or "this and the next ones")', async () => {
    const card = await newCard('Cartao Excluir');
    const empty = await cardState(card);
    const purchase = await buyInCash(card);
    const result = await put(purchase.id, { installments: 3 });

    const fromSecond = await svc.deleteInstallmentSeries(result.installmentId!, householdId, { fromNumber: 2, refunds: 'ask' } as never);
    expect(fromSecond.deletedIds).toHaveLength(2);
    const left = await prisma.transaction.findMany({ where: { installmentId: result.installmentId! } });
    expect(left.map((r) => r.id)).toEqual([purchase.id]);

    await svc.deleteInstallmentSeries(result.installmentId!, householdId, { refunds: 'ask' } as never);
    expect(await prisma.transaction.count({ where: { installmentId: result.installmentId! } })).toBe(0);
    expect(await cardState(card)).toEqual(empty);
  });

  // ---- P48 05: a purchase already in installments becomes "in cash" or another number of installments ----

  /** 300,00 in 3x on 07/12/2026 (the form's way): 100,00 in the invoices of January, February and March. */
  const buyIn3x = (cardId: string, description = 'Loja Parcelada') =>
    svc.createInstallmentPurchase({ householdId, accountId: cardId, categoryName: 'CLOTHING', amount: 300, installments: 3, date: day(2026, 12, 7), description } as never);

  it('05: in 3x, "in cash" from installment 2 leaves one row of 300,00 on the purchase day, the old installment 1', async () => {
    const card = await newCard('Cartao A Vista');
    const bought = await buyIn3x(card);
    const [first, second, third] = bought.transactionIds as string[];
    const before = await cardState(card);

    const preview = await put(second!, { installments: 1, preview: true });
    expect(preview.current).toEqual({
      installments: 3,
      rows: [
        { number: 1, amount: 100, date: '2026-12-07', invoiceMonth: '2027-01' },
        { number: 2, amount: 100, date: '2027-01-07', invoiceMonth: '2027-02' },
        { number: 3, amount: 100, date: '2027-02-07', invoiceMonth: '2027-03' },
      ],
    });
    expect(preview.rows).toEqual([{ number: 1, amount: 300, date: '2026-12-07', invoiceMonth: '2027-01', invoiceState: expect.any(String) }]);
    expect(await prisma.transaction.count({ where: { id: { in: [first!, second!, third!] } } })).toBe(3);

    const result = await put(second!, { installments: 1 });
    expect(result.installmentId).toBeNull();
    expect(result.transactionIds).toEqual([first]);

    const kept = await prisma.transaction.findUniqueOrThrow({ where: { id: first! } });
    expect([cents(kept.amount), kept.installmentId, kept.installmentNumber, kept.totalInstallments]).toEqual([30000, null, null, null]);
    expect(kept.date.toISOString().slice(0, 10)).toBe('2026-12-07');
    expect(await prisma.transaction.count({ where: { id: { in: [second!, third!] } } })).toBe(0);
    expect(await prisma.transaction.count({ where: { installmentId: bought.installmentId } })).toBe(0);

    expect(await statementTotal(card, '2027-01')).toBe(30000);
    expect(await statementTotal(card, '2027-02')).toBe(0);
    expect(await statementTotal(card, '2027-03')).toBe(0);
    expect(await cardState(card)).toEqual(before);
  });

  it('05: 3x becomes 5x of 60,00 from installment 3; then 5x becomes 2x; the total, balance and limit never move', async () => {
    const card = await newCard('Cartao Cinco');
    const bought = await buyIn3x(card);
    const first = bought.transactionIds[0] as string;
    const before = await cardState(card);

    const five = await put(bought.transactionIds[2] as string, { installments: 5 });
    expect(five.current.installments).toBe(3);
    const series = await prisma.transaction.findMany({ where: { installmentId: five.installmentId! }, orderBy: { installmentNumber: 'asc' } });
    expect(series.map((r) => [r.installmentNumber, cents(r.amount), r.totalInstallments])).toEqual([[1, 6000, 5], [2, 6000, 5], [3, 6000, 5], [4, 6000, 5], [5, 6000, 5]]);
    expect(series[0]!.id).toBe(first);
    expect(series.reduce((sum, r) => sum + cents(r.amount), 0)).toBe(30000);
    expect(await prisma.transaction.count({ where: { installmentId: bought.installmentId } })).toBe(0);
    const byId = await invoiceOfEachRow(card);
    expect(series.map((r) => byId[r.id])).toEqual([['2027-01'], ['2027-02'], ['2027-03'], ['2027-04'], ['2027-05']]);
    for (const month of ['2027-01', '2027-02', '2027-03', '2027-04']) expect(await statementTotal(card, month)).toBe(6000);
    expect(await cardState(card)).toEqual(before);

    const two = await put(series[3]!.id, { installments: 2 });
    const twoRows = await prisma.transaction.findMany({ where: { installmentId: two.installmentId! }, orderBy: { installmentNumber: 'asc' } });
    expect(twoRows.map((r) => [r.installmentNumber, cents(r.amount)])).toEqual([[1, 15000], [2, 15000]]);
    expect(twoRows[0]!.id).toBe(first);
    expect(await prisma.transaction.count({ where: { installmentId: five.installmentId! } })).toBe(0);
    expect(await statementTotal(card, '2027-03')).toBe(0);
    expect(await cardState(card)).toEqual(before);
  });

  it('05: a refund linked to an installment that leaves now points at the kept row; the ceiling is still the whole purchase', async () => {
    const card = await newCard('Cartao Estorno Serie');
    const bought = await buyIn3x(card);
    const [first, , third] = bought.transactionIds as string[];
    const refund = await post({ accountId: card, type: 'INCOME', categoryName: 'CLOTHING', amount: 50, description: 'Estorno: Loja Parcelada', date: '2027-02-10', isRefund: true, refundOfTransactionId: third });
    const before = await cardState(card);

    await put(first!, { installments: 1 });
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: refund.id } })).refundOfTransactionId).toBe(first);
    expect(await cardState(card)).toEqual(before);
    await expect(
      post({ accountId: card, type: 'INCOME', categoryName: 'CLOTHING', amount: 250.01, description: 'Estorno: Loja Parcelada', date: '2027-02-11', isRefund: true, refundOfTransactionId: first }),
    ).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 250 } });
  });

  it('05: refuses an incomplete series, a linked installment and a series edited by hand, with nothing written', async () => {
    const card = await newCard('Cartao Recusa Serie');
    // imported history that starts in the middle: installments 2 and 3 of 3, no installment 1
    const half = 'inst:inventada-meio';
    const middle = [];
    for (const n of [2, 3]) {
      middle.push(
        await prisma.transaction.create({
          data: { householdId, type: 'EXPENSE', accountId: card, categoryName: 'CLOTHING', amount: 100, description: 'Historia Importada', date: day(2027, n - 1, 7), installmentId: half, installmentNumber: n, totalInstallments: 3 },
        }),
      );
    }
    const bankLine = await buyIn3x(card, 'Com Banco');
    await prisma.transactionExternalRef.create({ data: { householdId, transactionId: bankLine.transactionIds[1] as string, ref: 'ofx:inventada:0000bbbb' } });
    const settled = await buyIn3x(card, 'Com Acerto');
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Acerto' } });
    await prisma.settlement.create({ data: { householdId, personId: person.id, direction: 'RECEIVED', amount: 100, date: day(2027, 1, 7), transactionId: settled.transactionIds[2] as string } });
    const mixed = await buyIn3x(card, 'Mexida');
    await prisma.transaction.update({ where: { id: mixed.transactionIds[2] as string }, data: { categoryName: 'FOOD' } });

    const count = await prisma.transaction.count({ where: { householdId } });
    const state = await cardState(card);
    await expect(put(middle[0]!.id, { installments: 1 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_SERIES_INCOMPLETE', statusCode: 409, params: { missing: 1, total: 3 } });
    await expect(put(bankLine.transactionIds[0] as string, { installments: 1 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE', statusCode: 409, params: { number: 2, total: 3 } });
    await expect(put(bankLine.transactionIds[0] as string, { installments: 1, preview: true })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE' });
    await expect(put(settled.transactionIds[1] as string, { installments: 4 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_INSTALLMENT_SETTLEMENT', statusCode: 409, params: { number: 3, total: 3 } });
    await expect(put(mixed.transactionIds[0] as string, { installments: 2 })).rejects.toMatchObject({ code: 'INSTALLMENT_PLAN_SERIES_MIXED', statusCode: 409, params: { number: 3 } });

    expect(await prisma.transaction.count({ where: { householdId } })).toBe(count);
    const rows = await prisma.transaction.findMany({ where: { installmentId: bankLine.installmentId } });
    expect(rows.map((r) => cents(r.amount))).toEqual([10000, 10000, 10000]);
    expect(await cardState(card)).toEqual(state);
  });

  // P50 14: the installments as the bank charges them (installmentAmountCents); the total becomes N x installment.
  it('14: 57,99 in cash becomes 2x of 29,00 as the bank charges it: total 58,00, the rest of the purchase as it was, each invoice to the cent', async () => {
    const card = await newCard('Cartao Banco');
    const purchase = await buyInCash(card, 57.99, { sourceRef: 'notif:inventada14' });
    const before = await cardState(card);

    const preview = await put(purchase.id, { installments: 2, installmentAmountCents: 2900, preview: true });
    expect(preview.rows.map((r: { amount: number }) => cents(r.amount))).toEqual([2900, 2900]);
    expect([cents(preview.total), cents(preview.totalBefore), cents(preview.totalAdjustment)]).toEqual([5800, 5799, 1]);
    expect(cents(preview.totalAdjustLimit)).toBe(10);
    expect(await cardState(card)).toEqual(before);

    const result = await put(purchase.id, { installments: 2, installmentAmountCents: 2900 });
    const series = await prisma.transaction.findMany({ where: { installmentId: result.installmentId! }, orderBy: { installmentNumber: 'asc' } });
    expect(series.map((r) => [r.installmentNumber, cents(r.amount)])).toEqual([[1, 2900], [2, 2900]]);
    expect(series[0]!.id).toBe(purchase.id);
    for (const row of series) expect([row.description, row.categoryName, row.notes]).toEqual(['Loja Inventada', 'CLOTHING', 'nota inventada']);
    expect(series.map((r) => r.sourceRef)).toEqual(['notif:inventada14', 'notif:inventada14:f1']);
    expect(series[0]!.date.toISOString().slice(0, 10)).toBe('2026-12-07');
    expect(await statementTotal(card, '2027-01')).toBe(2900);
    expect(await statementTotal(card, '2027-02')).toBe(2900);
    // The card holds one cent more of debt: balance up, limit down, exactly the adjustment
    const after = await cardState(card);
    expect([after.balance - before.balance, after.total - before.total, after.available - before.available, after.limit - before.limit]).toEqual([1, 1, 1, -1]);
  });

  it('14: an adjustment over 5 cents per installment asks for a confirmation (409, nothing written), then it is written', async () => {
    const card = await newCard('Cartao Limite');
    const purchase = await buyInCash(card, 57);
    const count = await prisma.transaction.count({ where: { householdId } });
    const before = await cardState(card);

    await expect(put(purchase.id, { installments: 2, installmentAmountCents: 2900 })).rejects.toMatchObject({
      code: 'INSTALLMENT_PLAN_TOTAL_CHANGE',
      statusCode: 409,
      params: { before: 57, after: 58, difference: 1, limit: 0.1 },
    });
    // the preview answers it (the screen asks before saving)
    expect(cents((await put(purchase.id, { installments: 2, installmentAmountCents: 2900, preview: true })).totalAdjustment)).toBe(100);
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(count);
    expect(await cardState(card)).toEqual(before);

    const result = await put(purchase.id, { installments: 2, installmentAmountCents: 2900, acknowledgeTotalChange: true });
    expect(result.rows.map((r: { amount: number }) => cents(r.amount))).toEqual([2900, 2900]);
    expect((await cardState(card)).balance - before.balance).toBe(100);
  });

  it('14: a series of 29,00 + 28,99 with the same number of installments takes the bank amount; without it nothing changes', async () => {
    const card = await newCard('Cartao Mesma Serie');
    const purchase = await buyInCash(card, 57.99);
    const first = await put(purchase.id, { installments: 2 });
    expect(first.rows.map((r: { amount: number }) => cents(r.amount))).toEqual([2900, 2899]);
    const again = await put(purchase.id, { installments: 2 });
    expect(again.transactionIds).toEqual(first.transactionIds);

    const fixed = await put(purchase.id, { installments: 2, installmentAmountCents: 2900 });
    const series = await prisma.transaction.findMany({ where: { installmentId: fixed.installmentId! }, orderBy: { installmentNumber: 'asc' } });
    expect(series.map((r) => cents(r.amount))).toEqual([2900, 2900]);
    expect(series[0]!.id).toBe(purchase.id);
    // the same request again changes nothing (an apply repeated)
    const repeated = await put(purchase.id, { installments: 2, installmentAmountCents: 2900 });
    expect(repeated.transactionIds).toEqual(fixed.transactionIds);
    expect(await statementTotal(card, '2027-02')).toBe(2900);
  });

  it('14: a proportional split follows the bank amount of each installment', async () => {
    const card = await newCard('Cartao Banco Divisao');
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Banco' } });
    const purchase = await buyInCash(card, 57.99);
    await prisma.transactionShare.create({ data: { householdId, transactionId: purchase.id, personId: person.id, amount: 29, direction: 'THEY_OWE_ME', strategy: 'percent' } });
    const result = await put(purchase.id, { installments: 2, installmentAmountCents: 2900 });
    const shares = await prisma.transactionShare.findMany({ where: { transaction: { installmentId: result.installmentId! } }, include: { transaction: true } });
    expect(shares.map((s) => [s.transaction.installmentNumber, cents(s.amount)]).sort()).toEqual([[1, 1450], [2, 1450]]);
  });
});
