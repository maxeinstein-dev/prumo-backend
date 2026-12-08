import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P30 L3, adversarial review: the cases a review found on invoice payments, against a real PostgreSQL (invented data).
 * Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL, a throwaway server).
 *
 * Card closes on the 5th and is due on the 12th: the invoice "2026-10" is 5 Sep..4 Oct, "2026-11" is 5 Oct..4 Nov.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('invoice payments: review findings on a real database', () => {
  const scratch = `prumo_test_p30review_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let inv: typeof import('./credit-card-invoice.service.js');
  let householdId: string;
  let sourceId: string;

  const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const cents = (value: unknown) => Math.round(Number(value) * 100);
  const PAST = utc(2026, 10, 10);

  async function newCard(name: string, purchases: Array<{ key: string; amount: number; date: Date }>, opening = 0) {
    const card = await prisma.account.create({
      data: {
        householdId, name, type: 'CREDIT', closingDay: 5, dueDay: 12, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 - opening,
        balance: opening, totalBalance: opening, availableBalance: opening,
      },
    });
    for (const p of purchases) {
      await tx.createTransaction({ householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'GROCERIES', amount: p.amount, description: p.key, date: p.date, paid: true, isSplit: false } as never);
    }
    return card.id;
  }
  const balances = async (id: string) => {
    const a = await prisma.account.findUniqueOrThrow({ where: { id } });
    return { balance: cents(a.balance), total: cents(a.totalBalance), available: cents(a.availableBalance), limit: cents(a.availableLimit) };
  };
  const pay = async (cardId: string, month: string, amount: number | undefined, date: Date = PAST) =>
    (await inv.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: sourceId, month, amount, paymentDate: date } as never)).paymentTransaction.id;
  const view = async (cardId: string, month: string, today = utc(2026, 11, 6)) =>
    (await inv.calculateCreditCardInvoice(cardId, month, householdId, undefined, { today })).data as Record<string, any>;

  const P = [
    { key: 'sep', amount: 1000, date: utc(2026, 9, 10) }, // invoice 2026-10
    { key: 'oct', amount: 400, date: utc(2026, 10, 10) }, // invoice 2026-11
  ];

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
    inv = await import('./credit-card-invoice.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    sourceId = (await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 100000, totalBalance: 100000, availableBalance: 100000 } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  describe('T6: an invoice paid only by a payment of another month says where the coverage came from', () => {
    it('October covered by the payment of November: no own payment, covered by 2026-11', async () => {
      const card = await newCard('T6', P);
      await pay(card, '2026-11', 1400);
      const oct = await view(card, '2026-10');
      expect(oct.isPaid).toBe(true);
      expect(oct.paymentTransactions).toHaveLength(0);
      expect(oct.coveredByMonths).toEqual(['2026-11']);
      const nov = await view(card, '2026-11');
      expect(nov.coveredByMonths).toEqual([]);
    });
  });

  describe('T7: a payment is never dated in the future', () => {
    it('paying with a future date is refused, in Portuguese, and moves nothing', async () => {
      const card = await newCard('T7a', P);
      const before = await balances(sourceId);
      await expect(pay(card, '2026-10', 1000, utc(2099, 1, 1))).rejects.toThrow(/data do pagamento não pode ser futura/i);
      expect(await balances(sourceId)).toEqual(before);
    });

    it('editing the date of a payment to the future is refused and the payment stays as it was', async () => {
      const card = await newCard('T7b', P);
      const id = await pay(card, '2026-10', 1000);
      const before = await balances(card);
      await expect(tx.updateTransaction(id, householdId, { date: utc(2099, 1, 1) } as never)).rejects.toThrow(/data do pagamento não pode ser futura/i);
      expect(await balances(card)).toEqual(before);
      expect((await view(card, '2026-10')).remainingToPay).toBe(0);
    });
  });

  describe('T1 and T3: two writers on the same card never double-spend nor deadlock', () => {
    it('two payments without amount at the same time pay the invoice once', async () => {
      const card = await newCard('T1', P);
      const before = await balances(sourceId);
      const results = await Promise.allSettled([pay(card, '2026-10', undefined), pay(card, '2026-10', undefined)]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((await balances(sourceId)).balance - before.balance).toBe(-100000);
      expect((await view(card, '2026-10')).remainingToPay).toBe(0);
    });

    it('an edit and an undo of the same payment at the same time never deadlock and leave a consistent state', async () => {
      for (let round = 0; round < 6; round++) {
        const card = await newCard(`T3-${round}`, P);
        const id = await pay(card, '2026-10', 300);
        const cardBefore = await balances(card); // with the 300 paid
        const results = await Promise.allSettled([
          tx.updateTransaction(id, householdId, { amount: 500 } as never),
          inv.undoCreditCardPayment({ accountId: card, transactionId: id }, householdId),
        ]);
        for (const r of results) {
          if (r.status === 'rejected') expect(String((r.reason as Error).message)).not.toMatch(/deadlock|40P01/i);
        }
        const row = await prisma.transaction.findUnique({ where: { id } });
        const after = await balances(card);
        if (row) expect(after.balance).toBe(cardBefore.balance + 30000 - cents(row.amount)); // payment still there: card owes the rest
        else expect(after.balance).toBe(cardBefore.balance + 30000); // undone: the 300 came back
      }
    });
  });

  describe('T5: the opening debt of the card is counted once for every invoice', () => {
    it('the earlier open amount plus what is left of an invoice is the card debt, whichever invoice is looked at', async () => {
      const card = await newCard('T5', P, 300);
      const balance = (await balances(card)).balance; // 300 + 1000 + 400
      expect(balance).toBe(170000);
      const nov = await view(card, '2026-11');
      expect(cents(nov.previousOpenAmount) + cents(nov.remainingToPay)).toBe(balance);
      const oct = await view(card, '2026-10');
      expect(cents(oct.previousOpenAmount)).toBe(30000);
      expect(cents(oct.remainingToPay)).toBe(100000);
    });
  });

  describe('inactive card: undo and delete follow the same path as an active one', () => {
    it('undoing and deleting a payment of an inactive card returns the money to the card and its limit', async () => {
      const card = await newCard('Inativo', P);
      const a = await pay(card, '2026-10', 300);
      const b = await pay(card, '2026-10', 200);
      const afterPay = await balances(card);
      await prisma.account.update({ where: { id: card }, data: { isActive: false } });
      await inv.undoCreditCardPayment({ accountId: card, transactionId: a }, householdId);
      await tx.deleteTransaction(b, householdId);
      const after = await balances(card);
      expect(after.balance).toBe(afterPay.balance + 50000);
      expect(after.limit).toBe(afterPay.limit - 50000);
    });
  });

  describe('choosing the paying account does not repaint the card', () => {
    it('a card that has a colour keeps it; a card with none inherits the colour of the account', async () => {
      const bank = await prisma.account.create({ data: { householdId, name: 'Banco Colorido', type: 'CHECKING', color: '#aa0000' } });
      const painted = await prisma.account.create({ data: { householdId, name: 'Cartao Pintado', type: 'CREDIT', color: '#00aa00', closingDay: 5, dueDay: 12, creditLimit: 1000, totalLimit: 1000, availableLimit: 1000 } });
      const bare = await prisma.account.create({ data: { householdId, name: 'Cartao Sem Cor', type: 'CREDIT', color: null, closingDay: 5, dueDay: 12, creditLimit: 1000, totalLimit: 1000, availableLimit: 1000 } });
      const accounts = await import('../accounts/accounts.service.js');
      await accounts.updateAccount(painted.id, householdId, { linkedAccountId: bank.id } as never);
      await accounts.updateAccount(bare.id, householdId, { linkedAccountId: bank.id } as never);
      expect((await prisma.account.findUniqueOrThrow({ where: { id: painted.id } })).color).toBe('#00aa00');
      expect((await prisma.account.findUniqueOrThrow({ where: { id: bare.id } })).color).toBe('#aa0000');
    });
  });

  describe('performance: a card with 3.000 purchases and an old invoice still open', () => {
    it('the 90-day cash flow stays fast and still shows the old debt', async () => {
      const card = await prisma.account.create({
        data: { householdId, name: 'Perf', type: 'CREDIT', closingDay: 5, dueDay: 12, creditLimit: 50000, totalLimit: 50000, availableLimit: 50000, linkedAccountId: sourceId },
      });
      const rows = [];
      for (let i = 0; i < 3000; i++) {
        const month = i % 30; // March 2024 .. August 2026
        const y = 2024 + Math.floor((2 + month) / 12);
        const m = ((2 + month) % 12) + 1;
        rows.push({ householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 10 + (i % 7), description: `p${i}`, date: utc(y, m, 1 + (i % 27)), paid: true });
      }
      await prisma.transaction.createMany({ data: rows as never });
      // every month paid but the oldest (the invoice of 2024-04)
      for (let month = 1; month < 30; month++) {
        const y = 2024 + Math.floor((2 + month + 1) / 12);
        const mm = ((2 + month + 1) % 12) + 1;
        await prisma.transaction.create({
          data: {
            householdId, accountId: sourceId, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: 1, description: 'x', date: utc(2026, 9, 1), paid: true,
            attachmentUrl: `invoice_pay:${card.id}:${y}-${mm - 1}`, invoicePaymentAccountId: card.id, invoicePaymentMonth: `${String(y).padStart(4, '0')}-${String(mm).padStart(2, '0')}`,
          },
        });
      }
      await prisma.account.updateMany({ where: { householdId, type: 'CREDIT', id: { not: card.id } }, data: { isActive: false } });
      const { loadCashFlow } = await import('../dashboard/cash-flow.loader.js');
      const started = Date.now();
      const flow = await loadCashFlow({ householdId, days: 90, today: utc(2026, 11, 6) });
      const elapsed = Date.now() - started;
      console.info(`[perf] cash flow 90 days, 3.000 purchases, old invoice open: ${elapsed} ms`);
      expect(flow.days.flatMap((d) => d.events).some((e) => e.source === 'invoice')).toBe(true);
      expect(elapsed).toBeLessThan(1000);
    });
  });
});
