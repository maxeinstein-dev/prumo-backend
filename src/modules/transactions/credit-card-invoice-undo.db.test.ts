import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P30 L1: paying, undoing and deleting invoice payments against a real PostgreSQL (invented data).
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server. The suite creates a
 * scratch database, applies the migrations, runs and drops it.
 *
 * Card closes on the 5th: the invoice "2026-10" is 5 Sep..4 Oct, "2026-09" is 5 Aug..4 Sep, "2026-11" is 5 Oct..4 Nov.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('invoice payment, undo and delete on a real database', () => {
  const scratch = `prumo_test_invoiceundo_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let householdId: string;
  let sourceId: string;

  const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const cents = (value: unknown) => Math.round(Number(value) * 100);

  /** A card with a 5.000,00 limit and its purchases, made through the service like the app does. */
  async function newCard(name: string, purchases: Array<{ key: string; amount: number; date: Date; paid?: boolean }>) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay: 5, dueDay: 12, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    });
    const ids: Record<string, string> = {};
    for (const p of purchases) {
      const row = await tx.createTransaction({
        householdId,
        accountId: card.id,
        type: 'EXPENSE',
        categoryName: 'GROCERIES',
        amount: p.amount,
        description: p.key,
        date: p.date,
        paid: p.paid ?? true,
        isSplit: false,
      } as never);
      ids[p.key] = row.id;
    }
    return { cardId: card.id, ids };
  }

  async function snapshot(cardId: string) {
    const [card, source, purchases] = await Promise.all([
      prisma.account.findUniqueOrThrow({ where: { id: cardId } }),
      prisma.account.findUniqueOrThrow({ where: { id: sourceId } }),
      prisma.transaction.findMany({ where: { accountId: cardId, attachmentUrl: null }, orderBy: { description: 'asc' } }),
    ]);
    return {
      card: { balance: cents(card.balance), total: cents(card.totalBalance), available: cents(card.availableBalance), limit: cents(card.availableLimit) },
      source: { balance: cents(source.balance), total: cents(source.totalBalance), available: cents(source.availableBalance) },
      paid: Object.fromEntries(purchases.map((p) => [p.description, p.paid])),
    };
  }

  async function remaining(cardId: string, month: string) {
    const invoice = await import('./credit-card-invoice.service.js');
    const result = await invoice.calculateCreditCardInvoice(cardId, month, householdId);
    return { total: cents(result.data.total), isPaid: result.data.isPaid, payments: result.data.paymentTransactions.length };
  }

  async function pay(cardId: string, month: string, amount: number, day: number) {
    const invoice = await import('./credit-card-invoice.service.js');
    const result = await invoice.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: sourceId, month, amount, paymentDate: utc(2026, 10, day) } as never);
    return result.paymentTransaction.id;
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
    tx = await import('./transactions.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    sourceId = (
      await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 10000, totalBalance: 10000, availableBalance: 10000 } })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  // Invoice 2026-10 = 1000,00 + 700,50 + 312,53 = 2013,03. 80,00 belongs to 2026-09 (already paid) and 150,00 to 2026-11.
  const PURCHASES = [
    { key: 'aug-80', amount: 80, date: utc(2026, 8, 20) },
    { key: 'sep-1000', amount: 1000, date: utc(2026, 9, 10) },
    { key: 'sep-700-50', amount: 700.5, date: utc(2026, 9, 20) },
    { key: 'oct-312-53', amount: 312.53, date: utc(2026, 10, 1) },
    { key: 'oct-150', amount: 150, date: utc(2026, 10, 10) },
  ];

  async function twoPaymentsScenario(name: string) {
    const { cardId } = await newCard(name, PURCHASES);
    await pay(cardId, '2026-09', 80, 6); // the previous invoice, paid in full
    const before = await snapshot(cardId);
    const first = await pay(cardId, '2026-10', 300, 10);
    const afterFirst = await snapshot(cardId);
    const second = await pay(cardId, '2026-10', 1713.03, 11);
    const afterSecond = await snapshot(cardId);
    return { cardId, before, afterFirst, afterSecond, first, second };
  }

  it('undoing the second of two payments returns exactly that amount to the account, the card and the limit', async () => {
    const s = await twoPaymentsScenario('Cartao Dois Pagamentos');
    expect(await remaining(s.cardId, '2026-10')).toMatchObject({ total: 0, isPaid: true, payments: 2 });
    const invoice = await import('./credit-card-invoice.service.js');

    await invoice.undoCreditCardPayment({ accountId: s.cardId, transactionId: s.second }, householdId);

    expect(await snapshot(s.cardId)).toEqual(s.afterFirst);
    expect(await remaining(s.cardId, '2026-10')).toMatchObject({ total: 171303, isPaid: false, payments: 1 });
  });

  it('undoing both payments, one at a time, brings back the starting state to the cent', async () => {
    const s = await twoPaymentsScenario('Cartao Desfaz Tudo');
    const invoice = await import('./credit-card-invoice.service.js');

    await invoice.undoCreditCardPayment({ accountId: s.cardId, transactionId: s.second }, householdId);
    await invoice.undoCreditCardPayment({ accountId: s.cardId, transactionId: s.first }, householdId);

    expect(await snapshot(s.cardId)).toEqual(s.before);
    expect(await remaining(s.cardId, '2026-10')).toMatchObject({ total: 201303, isPaid: false, payments: 0 });
  });

  it('undoing the older of two payments leaves the newer one and its effect untouched', async () => {
    const s = await twoPaymentsScenario('Cartao Desfaz o Primeiro');
    const invoice = await import('./credit-card-invoice.service.js');

    await invoice.undoCreditCardPayment({ accountId: s.cardId, transactionId: s.first }, householdId);

    const after = await snapshot(s.cardId);
    expect(after.card.balance).toBe(s.afterSecond.card.balance + 30000);
    expect(after.source.balance).toBe(s.afterSecond.source.balance + 30000);
    expect(after.paid).toEqual(s.before.paid);
    expect(await remaining(s.cardId, '2026-10')).toMatchObject({ total: 30000, isPaid: false, payments: 1 });
  });

  it('a partial payment does not change the paid flag of any purchase', async () => {
    const { cardId } = await newCard('Cartao Parcial', [
      { key: 'in-1000', amount: 1000, date: utc(2026, 9, 10) },
      { key: 'in-500-pending', amount: 500, date: utc(2026, 9, 12), paid: false },
      { key: 'next-150-pending', amount: 150, date: utc(2026, 10, 10), paid: false },
    ]);
    const before = await snapshot(cardId);

    await pay(cardId, '2026-10', 300, 10);

    expect((await snapshot(cardId)).paid).toEqual(before.paid);
    expect(await remaining(cardId, '2026-10')).toMatchObject({ total: 120000, isPaid: false });
  });

  it('a payment that covers the invoice marks only its own pending purchases as paid, and the card balance keeps counting each purchase once', async () => {
    const { cardId } = await newCard('Cartao Quitado', [
      { key: 'in-1000', amount: 1000, date: utc(2026, 9, 10) },
      { key: 'in-500-pending', amount: 500, date: utc(2026, 9, 12), paid: false },
      { key: 'next-150-pending', amount: 150, date: utc(2026, 10, 10), paid: false },
    ]);
    await pay(cardId, '2026-10', 1500, 10);

    const after = await snapshot(cardId);
    expect(after.paid).toEqual({ 'in-1000': true, 'in-500-pending': true, 'next-150-pending': false });
    // 1.000,00 purchase + 500,00 now counted - 1.500,00 paid = 0; the 150,00 still pending is counted by the limit only
    expect(after.card.balance).toBe(0);
    expect(after.card.limit).toBe(500000 - 15000);
  });

  it('deleting the payment row through the common delete has the same effect as undoing it', async () => {
    const s = await twoPaymentsScenario('Cartao Excluir Pagamento');

    await tx.deleteTransaction(s.second, householdId);
    expect(await snapshot(s.cardId)).toEqual(s.afterFirst);

    await tx.deleteTransaction(s.first, householdId);
    expect(await snapshot(s.cardId)).toEqual(s.before);
    expect(await remaining(s.cardId, '2026-10')).toMatchObject({ total: 201303, isPaid: false, payments: 0 });
  });

  it('the batch delete of payment rows also gives the money back to the card', async () => {
    const s = await twoPaymentsScenario('Cartao Exclusao em Lote');

    await tx.batchDeleteTransactions({ householdId, transactionIds: [s.first, s.second] } as never);

    expect(await snapshot(s.cardId)).toEqual(s.before);
  });

  it('after any sequence of pay, undo and delete, the card balance is purchases minus the payments that remain', async () => {
    const { cardId } = await newCard('Cartao Invariante', PURCHASES);
    const invoice = await import('./credit-card-invoice.service.js');
    const purchasesCents = PURCHASES.reduce((sum, p) => sum + cents(p.amount), 0);
    const paymentsLeft = async () =>
      (await prisma.transaction.findMany({ where: { invoicePaymentAccountId: cardId } })).reduce((sum, t) => sum + cents(t.amount), 0);
    const check = async () => {
      const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
      expect(cents(card.balance)).toBe(purchasesCents - (await paymentsLeft()));
      expect(cents(card.availableLimit)).toBe(Math.max(0, 500000 - Math.max(0, cents(card.balance))));
    };

    const a = await pay(cardId, '2026-09', 80, 6);
    await check();
    const b = await pay(cardId, '2026-10', 300, 10);
    await check();
    const c = await pay(cardId, '2026-10', 1713.03, 11);
    await check();
    await invoice.undoCreditCardPayment({ accountId: cardId, transactionId: b }, householdId);
    await check();
    await tx.deleteTransaction(c, householdId);
    await check();
    const d = await pay(cardId, '2026-10', 2013.03, 12);
    await check();
    await invoice.undoCreditCardPayment({ accountId: cardId, transactionId: a }, householdId);
    await check();
    await tx.deleteTransaction(d, householdId);
    await check();
  });

  describe('editing and creating payment rows', () => {
    const edit = (id: string, input: Record<string, unknown>) => tx.updateTransaction(id, householdId, input as never);

    it('editing the amount of a payment leaves the accounts, the card and the limit as if the new amount had been paid directly', async () => {
      const { cardId } = await newCard('Cartao Edita Valor', PURCHASES);
      await pay(cardId, '2026-09', 80, 6);
      const before = await snapshot(cardId);
      const id = await pay(cardId, '2026-10', 300, 10);

      await edit(id, { amount: 350.25 });
      const edited = await snapshot(cardId);
      const editedRemaining = await remaining(cardId, '2026-10');

      await tx.deleteTransaction(id, householdId);
      expect(await snapshot(cardId)).toEqual(before);
      await pay(cardId, '2026-10', 350.25, 10);
      expect(edited).toEqual(await snapshot(cardId));
      expect(editedRemaining).toEqual(await remaining(cardId, '2026-10'));
      expect(editedRemaining.total).toBe(201303 - 35025);
    });

    it('editing the source account moves the money between the two accounts and leaves the card alone', async () => {
      const { cardId } = await newCard('Cartao Edita Origem', PURCHASES);
      const id = await pay(cardId, '2026-10', 300, 10);
      const other = await prisma.account.create({
        data: { householdId, name: 'Outra Conta', type: 'CHECKING', balance: 500, totalBalance: 500, availableBalance: 500 },
      });
      const cardBefore = await snapshot(cardId);

      await edit(id, { accountId: other.id });

      const after = await snapshot(cardId);
      expect(after.card).toEqual(cardBefore.card);
      expect(after.source.balance).toBe(cardBefore.source.balance + 30000);
      const o = await prisma.account.findUniqueOrThrow({ where: { id: other.id } });
      expect([cents(o.balance), cents(o.totalBalance), cents(o.availableBalance)]).toEqual([20000, 20000, 20000]);
    });

    it('editing only the date or the description moves no money', async () => {
      const { cardId } = await newCard('Cartao Edita Data', PURCHASES);
      const id = await pay(cardId, '2026-10', 300, 10);
      const before = await snapshot(cardId);

      await edit(id, { date: utc(2026, 10, 13), description: 'Pagamento ajustado' });

      expect(await snapshot(cardId)).toEqual(before);
      const row = await prisma.transaction.findUniqueOrThrow({ where: { id } });
      expect([row.description, row.date.toISOString().slice(0, 10)]).toEqual(['Pagamento ajustado', '2026-10-13']);
    });

    it('an edit that makes the payments cover the invoice settles its pending purchases like paying it would', async () => {
      const { cardId } = await newCard('Cartao Edita Quita', [
        { key: 'in-1000', amount: 1000, date: utc(2026, 9, 10) },
        { key: 'in-500-pending', amount: 500, date: utc(2026, 9, 12), paid: false },
      ]);
      const id = await pay(cardId, '2026-10', 300, 10);
      expect((await snapshot(cardId)).paid['in-500-pending']).toBe(false);

      await edit(id, { amount: 1500 });

      const after = await snapshot(cardId);
      expect(after.paid['in-500-pending']).toBe(true);
      expect(after.card.balance).toBe(0);
    });

    it('refuses to turn a payment into something else, in Portuguese, and writes nothing', async () => {
      const { cardId } = await newCard('Cartao Edita Recusa', PURCHASES);
      const id = await pay(cardId, '2026-10', 300, 10);
      const before = await snapshot(cardId);
      const row = await prisma.transaction.findUniqueOrThrow({ where: { id } });

      for (const input of [{ type: 'INCOME' }, { categoryName: 'GROCERIES' }, { attachmentUrl: null }, { attachmentUrl: 'https://exemplo.test/nota.pdf' }, { paid: false }]) {
        await expect(edit(id, input), JSON.stringify(input)).rejects.toThrow(/desfa[cç]a o pagamento/i);
      }
      expect(await snapshot(cardId)).toEqual(before);
      expect(await prisma.transaction.findUniqueOrThrow({ where: { id } })).toEqual(row);
    });

    it('refuses to create a payment row through the common create, and to turn a plain row into one', async () => {
      const { cardId } = await newCard('Cartao Cria Recusa', PURCHASES);
      const marker = `invoice_pay:${cardId}:2026-9`;
      const plain = await tx.createTransaction({ householdId, accountId: sourceId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 10, description: 'plain', date: utc(2026, 10, 10), paid: true, isSplit: false } as never);
      const before = await snapshot(cardId);

      await expect(
        tx.createTransaction({ householdId, accountId: sourceId, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: 10, description: 'x', date: utc(2026, 10, 10), paid: true, isSplit: false, attachmentUrl: marker } as never),
      ).rejects.toThrow(/rota de pagar fatura/i);
      await expect(edit(plain.id, { attachmentUrl: marker })).rejects.toThrow(/rota de pagar fatura/i);
      expect(await snapshot(cardId)).toEqual(before);
    });
  });

  describe('each invoice is paid on its own', () => {
    // Oct = 5 Sep..4 Oct, Nov = 5 Oct..4 Nov, Dec = 5 Nov..4 Dec: all three open, paid the way the app does
    const THREE = [
      { key: 'oct-484-90', amount: 484.9, date: utc(2026, 9, 10) },
      { key: 'nov-729-90', amount: 729.9, date: utc(2026, 10, 10) },
      { key: 'dec-764-90', amount: 764.9, date: utc(2026, 11, 10) },
    ];
    const statement = async (cardId: string, month: string) => {
      const invoice = await import('./credit-card-invoice.service.js');
      const { data } = await invoice.calculateCreditCardInvoice(cardId, month, householdId);
      return {
        invoiceAmount: cents(data.invoiceAmount),
        remainingToPay: cents(data.remainingToPay),
        previousOpenAmount: cents(data.previousOpenAmount),
        total: cents(data.total),
        isPaid: data.isPaid,
      };
    };
    /** Pays the invoice with no amount: exactly what the statement says is missing. */
    async function payDefault(cardId: string, month: string) {
      const invoice = await import('./credit-card-invoice.service.js');
      const result = await invoice.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: sourceId, month, paymentDate: utc(2026, 11, 20) } as never);
      return cents(result.paymentTransaction.amount);
    }
    const debt = async (cardId: string) => Math.max(0, cents((await prisma.account.findUniqueOrThrow({ where: { id: cardId } })).balance));
    const sumRemaining = async (cardId: string) => {
      let sum = 0;
      for (const m of ['2026-10', '2026-11', '2026-12']) sum += (await statement(cardId, m)).remainingToPay;
      return sum;
    };

    it('the December statement has only its own amount, and the open earlier invoices apart', async () => {
      const { cardId } = await newCard('Cartao Tres Faturas', THREE);

      expect(await statement(cardId, '2026-12')).toEqual({ invoiceAmount: 76490, remainingToPay: 76490, previousOpenAmount: 121480, total: 197970, isPaid: false });
      expect(await statement(cardId, '2026-11')).toMatchObject({ invoiceAmount: 72990, remainingToPay: 72990, previousOpenAmount: 48490 });
      expect(await statement(cardId, '2026-10')).toMatchObject({ invoiceAmount: 48490, remainingToPay: 48490, previousOpenAmount: 0 });
    });

    it('paying December leaves November untouched, and no value can be paid twice', async () => {
      const { cardId } = await newCard('Cartao Paga Dezembro', THREE);

      expect(await payDefault(cardId, '2026-12')).toBe(76490);

      expect(await statement(cardId, '2026-12')).toMatchObject({ remainingToPay: 0, isPaid: true, previousOpenAmount: 121480 });
      expect(await statement(cardId, '2026-11')).toMatchObject({ remainingToPay: 72990, isPaid: false });
      expect(await sumRemaining(cardId)).toBe(await debt(cardId));
    });

    it('paying the three, in any order, zeroes the card, and the remaining never passes the debt', async () => {
      const { cardId } = await newCard('Cartao Paga Tres', THREE);
      for (const month of ['2026-11', '2026-12', '2026-10']) {
        expect(await sumRemaining(cardId)).toBeLessThanOrEqual(await debt(cardId));
        await payDefault(cardId, month);
        expect(await sumRemaining(cardId)).toBe(await debt(cardId));
      }
      expect(await debt(cardId)).toBe(0);
      for (const m of ['2026-10', '2026-11', '2026-12']) expect(await statement(cardId, m)).toMatchObject({ remainingToPay: 0, isPaid: true });
    });

    async function payExplicit(cardId: string, month: string, amount: number) {
      const invoice = await import('./credit-card-invoice.service.js');
      const result = await invoice.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: sourceId, month, amount, paymentDate: utc(2026, 11, 20) } as never);
      return result.paymentTransaction.id;
    }

    it('a payment tied to December that covers the three invoices leaves all of them paid', async () => {
      const { cardId } = await newCard('Cartao Pagamento Antigo Tudo', THREE);

      await payExplicit(cardId, '2026-12', 1979.7);

      for (const m of ['2026-10', '2026-11', '2026-12']) expect(await statement(cardId, m), m).toMatchObject({ remainingToPay: 0, isPaid: true, previousOpenAmount: 0 });
      expect(await sumRemaining(cardId)).toBe(0);
      expect(await debt(cardId)).toBe(0);
    });

    it('the part of a December payment above December pays the oldest open invoices first', async () => {
      const { cardId } = await newCard('Cartao Pagamento Antigo Parte', THREE);

      await payExplicit(cardId, '2026-12', 1500);

      expect(await statement(cardId, '2026-10')).toMatchObject({ remainingToPay: 0, isPaid: true });
      expect(await statement(cardId, '2026-11')).toMatchObject({ remainingToPay: 47970, isPaid: false });
      expect(await statement(cardId, '2026-12')).toMatchObject({ remainingToPay: 0, isPaid: true, previousOpenAmount: 47970 });
      expect(await sumRemaining(cardId)).toBe(await debt(cardId));
      // the statement of an earlier invoice still says what the card owes up to it
      expect(await statement(cardId, '2026-11')).toMatchObject({ previousOpenAmount: 0 });
    });

    it('a credit left over from closed invoices (one cent) lowers the first open invoice, as the bank does', async () => {
      const { cardId } = await newCard('Cartao Centavo de Credito', [
        { key: 'sep-50', amount: 50, date: utc(2026, 9, 10) },
        { key: 'nov-100', amount: 100, date: utc(2026, 11, 10) },
      ]);
      await payExplicit(cardId, '2026-10', 50.01);

      expect(await statement(cardId, '2026-10')).toMatchObject({ remainingToPay: 0, isPaid: true });
      expect(await statement(cardId, '2026-12')).toMatchObject({ invoiceAmount: 10000, remainingToPay: 9999, isPaid: false });
      expect(await sumRemaining(cardId)).toBe(await debt(cardId));
      expect(await debt(cardId)).toBe(9999);
    });

    it('a debt the card had before its first purchase stays as the previous open amount and is paid by paying more on the invoice', async () => {
      const card = await prisma.account.create({
        data: { householdId, name: 'Cartao Divida Inicial', type: 'CREDIT', closingDay: 5, dueDay: 12, creditLimit: 5000, totalLimit: 5000, availableLimit: 4000, balance: 1000, totalBalance: 1000, availableBalance: 1000 },
      });
      await tx.createTransaction({ householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 200, description: 'unica', date: utc(2026, 9, 10), paid: true, isSplit: false } as never);

      expect(await statement(card.id, '2026-10')).toMatchObject({ invoiceAmount: 20000, remainingToPay: 20000, previousOpenAmount: 100000, total: 120000 });
      const invoice = await import('./credit-card-invoice.service.js');
      await invoice.payCreditCardInvoice({ accountId: card.id, householdId, sourceAccountId: sourceId, month: '2026-10', amount: 1200, paymentDate: utc(2026, 10, 10) } as never);

      expect(await statement(card.id, '2026-10')).toMatchObject({ remainingToPay: 0, previousOpenAmount: 0, total: 0, isPaid: true });
      expect(await debt(card.id)).toBe(0);
    });
  });

  it('the invoice answer carries the invoice amount and what is left to pay, from the same function the payment uses', async () => {
    const { cardId } = await newCard('Cartao Contrato', PURCHASES);
    await pay(cardId, '2026-09', 80, 6);
    await pay(cardId, '2026-10', 300, 10);
    const invoice = await import('./credit-card-invoice.service.js');

    const { data } = await invoice.calculateCreditCardInvoice(cardId, '2026-10', householdId);

    expect(data).toMatchObject({ invoiceAmount: 2013.03, remainingToPay: 1713.03, currentPayments: 300 });
    // paying with no amount takes exactly the "falta pagar"
    const result = await invoice.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: sourceId, month: '2026-10', paymentDate: utc(2026, 10, 11) } as never);
    expect(result.paymentTransaction.amount.toNumber()).toBe(data.remainingToPay);
  });
});
