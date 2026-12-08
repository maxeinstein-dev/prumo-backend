import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P30 L3 against a real PostgreSQL (invented data): the card's paying account, the invoice in the cash flow and the
 * "Pode gastar", the oldest open invoice of the route and the limit the server calculates.
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 *
 * Card closes on the 5th and is due on the 12th: the invoice "2026-11" is 5 Oct..4 Nov, due 12/11; "2026-10" is
 * 5 Sep..4 Oct, due 12/10. "Today" of the cash flow is 06/11/2026.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('card paying account, invoice in the cash flow and limit on a real database', () => {
  const scratch = `prumo_test_payingacct_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let householdId: string;
  let checkingId: string;

  const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const TODAY = utc(2026, 11, 6);
  const cents = (value: unknown) => Math.round(Number(value) * 100);

  async function newCard(name: string, linkedAccountId: string | null, purchases: Array<{ key: string; amount: number; date: Date; paid?: boolean }>) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay: 5, dueDay: 12, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000, linkedAccountId },
    });
    for (const p of purchases) {
      await tx.createTransaction({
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
    }
    return card.id;
  }

  async function pay(cardId: string, month: string, amount: number, day: Date) {
    const invoice = await import('./credit-card-invoice.service.js');
    const result = await invoice.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: checkingId, month, amount, paymentDate: day } as never);
    return result.paymentTransaction.id;
  }

  /** The cash flow of the household as of 06/11/2026: only the card named is looked at, the others are deactivated. */
  async function cashFlowOf(cardId: string) {
    await prisma.account.updateMany({ where: { householdId, type: 'CREDIT', id: { not: cardId } }, data: { isActive: false } });
    await prisma.account.updateMany({ where: { id: cardId }, data: { isActive: true } });
    const { loadCashFlow } = await import('../dashboard/cash-flow.loader.js');
    return loadCashFlow({ householdId, days: 30, today: TODAY });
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
    checkingId = (
      await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 10000, totalBalance: 10000, availableBalance: 10000 } })
    ).id;
    // The next income, 30/11: the window of "Pode gastar" runs until it
    await tx.createTransaction({
      householdId, accountId: checkingId, type: 'INCOME', categoryName: 'SALARY', amount: 3000, description: 'Salario', date: utc(2026, 11, 30), paid: false, isSplit: false,
    } as never);
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  describe('the paying account (the card linked account)', () => {
    it('a 500,00 invoice due in the month, with a paying account, lowers "Pode gastar" by exactly 500,00', async () => {
      const without = await newCard('Cartao Referencia', null, []);
      const base = (await cashFlowOf(without)).summary.spendableUntilNextIncome!.amount;

      const card = await newCard('Cartao Com Pagadora', checkingId, [{ key: 'compra-500', amount: 500, date: utc(2026, 10, 10) }]);
      const flow = await cashFlowOf(card);

      const invoiceEvents = flow.days.flatMap((d) => d.events).filter((e) => e.source === 'invoice');
      expect(invoiceEvents).toHaveLength(1);
      expect(invoiceEvents[0]).toMatchObject({ date: '2026-11-12', amount: -500, accountId: checkingId, sourceId: card, invoiceMonth: '2026-11' });
      expect(flow.unassignedInvoices).toEqual([]);
      expect(base - flow.summary.spendableUntilNextIncome!.amount).toBe(500);
    });

    it('without a paying account the invoice is listed apart with its amount and due date, so the screen can ask for one', async () => {
      const card = await newCard('Cartao Sem Pagadora', null, [{ key: 'compra-500', amount: 500, date: utc(2026, 10, 10) }]);
      const flow = await cashFlowOf(card);

      expect(flow.days.flatMap((d) => d.events).filter((e) => e.source === 'invoice')).toEqual([]);
      expect(flow.unassignedInvoices).toEqual([{ accountId: card, accountName: 'Cartao Sem Pagadora', month: '2026-11', dueDate: '2026-11-12', amount: 500, reason: 'no_payer_account' }]);
    });

    it('a paid invoice is gone from the cash flow and from the list apart', async () => {
      const card = await newCard('Cartao Fatura Paga', checkingId, [{ key: 'compra-500', amount: 500, date: utc(2026, 10, 10) }]);
      await pay(card, '2026-11', 500, utc(2026, 11, 5));
      const flow = await cashFlowOf(card);

      expect(flow.days.flatMap((d) => d.events).filter((e) => e.source === 'invoice')).toEqual([]);
      expect(flow.unassignedInvoices).toEqual([]);
    });

    it('only a bank account can pay the invoice: a card is refused', async () => {
      const other = await newCard('Cartao Outro', null, []);
      const accounts = await import('../accounts/accounts.service.js');
      await expect(
        accounts.updateAccount(other, householdId, { linkedAccountId: other } as never),
      ).rejects.toThrow();
    });
  });

  describe('two open invoices are two payments, never one', () => {
    // 20/11/2026: October (due 12/10) and November (due 12/11) are both overdue
    const LATER = utc(2026, 11, 20);
    async function flowLater(cardId: string) {
      await prisma.account.updateMany({ where: { householdId, type: 'CREDIT', id: { not: cardId } }, data: { isActive: false } });
      await prisma.account.updateMany({ where: { id: cardId }, data: { isActive: true } });
      const { loadCashFlow } = await import('../dashboard/cash-flow.loader.js');
      return loadCashFlow({ householdId, days: 30, today: LATER });
    }
    const purchases = [
      { key: 'out', amount: 484.9, date: utc(2026, 9, 20) },
      { key: 'nov', amount: 729.9, date: utc(2026, 10, 20) },
    ];

    it('with a paying account: one event per invoice, each with its own month and amount, same total', async () => {
      const card = await newCard('Cartao Duas Faturas', checkingId, purchases);
      const events = (await flowLater(card)).days.flatMap((d) => d.events).filter((e) => e.source === 'invoice').sort((a, b) => String(a.invoiceMonth).localeCompare(String(b.invoiceMonth)));
      expect(events.map((e) => [e.invoiceMonth, e.amount, e.originalDate])).toEqual([
        ['2026-10', -484.9, '2026-10-12'],
        ['2026-11', -729.9, '2026-11-12'],
      ]);
    });

    it('without a paying account: two entries apart, one per invoice', async () => {
      const card = await newCard('Cartao Duas Sem Pagadora', null, purchases);
      const flow = await flowLater(card);
      expect(flow.unassignedInvoices.map((u) => [u.month, u.amount, u.dueDate])).toEqual([
        ['2026-10', 484.9, '2026-10-12'],
        ['2026-11', 729.9, '2026-11-12'],
      ]);
    });
  });

  describe('an invoice overdue for more than a month is still its own payment', () => {
    // 07/12/2026: October (due 12/10) and November (due 12/11) are overdue; the walk used to start in November
    const DEC = utc(2026, 12, 7);
    async function flowDec(cardId: string) {
      await prisma.account.updateMany({ where: { householdId, type: 'CREDIT', id: { not: cardId } }, data: { isActive: false } });
      await prisma.account.updateMany({ where: { id: cardId }, data: { isActive: true } });
      const { loadCashFlow } = await import('../dashboard/cash-flow.loader.js');
      return loadCashFlow({ householdId, days: 30, today: DEC });
    }
    const purchases = [
      { key: 'out', amount: 484.9, date: utc(2026, 9, 20) },
      { key: 'nov', amount: 729.9, date: utc(2026, 10, 20) },
    ];
    const byMonth = <T extends { month?: string; invoiceMonth?: string | null }>(list: T[]) => list.sort((a, b) => String(a.month ?? a.invoiceMonth).localeCompare(String(b.month ?? b.invoiceMonth)));

    it('without a paying account: October and November are two entries, October with its own due day', async () => {
      const card = await newCard('Cartao Dezembro Sem Pagadora', null, purchases);
      const flow = await flowDec(card);
      expect(byMonth(flow.unassignedInvoices).map((u) => [u.month, u.amount, u.dueDate])).toEqual([
        ['2026-10', 484.9, '2026-10-12'],
        ['2026-11', 729.9, '2026-11-12'],
      ]);
    });

    it('with a paying account: two events, one per invoice', async () => {
      const card = await newCard('Cartao Dezembro Com Pagadora', checkingId, purchases);
      const events = (await flowDec(card)).days.flatMap((d) => d.events).filter((e) => e.source === 'invoice');
      expect(byMonth(events).map((e) => [e.invoiceMonth, e.amount, e.originalDate])).toEqual([
        ['2026-10', -484.9, '2026-10-12'],
        ['2026-11', -729.9, '2026-11-12'],
      ]);
    });

    it('with October paid, only November is left (it was paid by the account of that payment)', async () => {
      const card = await newCard('Cartao Dezembro Out Paga', null, purchases);
      await pay(card, '2026-10', 484.9, utc(2026, 11, 1));
      const flow = await flowDec(card);
      // a card that already had a payment has its account as payer (the last one), so the invoice is an event, not "apart"
      const events = flow.days.flatMap((d) => d.events).filter((e) => e.source === 'invoice');
      expect(events.map((e) => [e.invoiceMonth, e.amount])).toEqual([['2026-11', -729.9]]);
      expect(flow.unassignedInvoices).toEqual([]);
    });
  });

  describe('oldestOpenMonth of the invoice route', () => {
    it('with October and November open, it is October (also when November is the one being looked at)', async () => {
      const card = await newCard('Cartao Duas Abertas', checkingId, [
        { key: 'out', amount: 400, date: utc(2026, 9, 20) },
        { key: 'nov', amount: 250, date: utc(2026, 10, 20) },
      ]);
      const invoice = await import('./credit-card-invoice.service.js');
      const nov = await invoice.calculateCreditCardInvoice(card, '2026-11', householdId, undefined, { today: TODAY });
      const oct = await invoice.calculateCreditCardInvoice(card, '2026-10', householdId, undefined, { today: TODAY });
      expect(nov.data.oldestOpenMonth).toBe('2026-10');
      expect(oct.data.oldestOpenMonth).toBe('2026-10');
    });

    it('once October is paid, the oldest open one is November; with nothing open it is null', async () => {
      const card = await newCard('Cartao Out Paga', checkingId, [
        { key: 'out', amount: 400, date: utc(2026, 9, 20) },
        { key: 'nov', amount: 250, date: utc(2026, 10, 20) },
      ]);
      const invoice = await import('./credit-card-invoice.service.js');
      await pay(card, '2026-10', 400, utc(2026, 10, 25));
      expect((await invoice.calculateCreditCardInvoice(card, '2026-11', householdId, undefined, { today: TODAY })).data.oldestOpenMonth).toBe('2026-11');
      await pay(card, '2026-11', 250, utc(2026, 11, 5));
      expect((await invoice.calculateCreditCardInvoice(card, '2026-11', householdId, undefined, { today: TODAY })).data.oldestOpenMonth).toBeNull();
    });

    it('a partially paid invoice is still open', async () => {
      const card = await newCard('Cartao Parcial', checkingId, [{ key: 'out', amount: 400, date: utc(2026, 9, 20) }]);
      const invoice = await import('./credit-card-invoice.service.js');
      await pay(card, '2026-10', 100, utc(2026, 10, 25));
      expect((await invoice.calculateCreditCardInvoice(card, '2026-11', householdId, undefined, { today: TODAY })).data.oldestOpenMonth).toBe('2026-10');
    });
  });

  describe('the limit calculated by the server', () => {
    it('is the limit minus what is owed, with a pending purchase, a partial payment and a future installment', async () => {
      const card = await newCard('Cartao Limite', checkingId, [
        { key: 'sep-1000', amount: 1000, date: utc(2026, 9, 10) },
        { key: 'oct-312-53', amount: 312.53, date: utc(2026, 10, 1) },
        { key: 'pendente-100', amount: 100, date: utc(2026, 10, 8), paid: false },
        { key: 'parcela-futura-200', amount: 200, date: utc(2026, 12, 20), paid: false },
      ]);
      await pay(card, '2026-10', 300, utc(2026, 10, 10));

      const row = await prisma.account.findUniqueOrThrow({ where: { id: card } });
      // 5.000,00 - (1.000,00 + 312,53 + 100,00 + 200,00 - 300,00)
      expect(cents(row.availableLimit)).toBe(368747);
    });
  });
});
