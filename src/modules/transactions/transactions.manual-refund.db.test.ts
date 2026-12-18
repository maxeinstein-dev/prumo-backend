import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P33 L1: the manual refund (a purchase given back) against a real PostgreSQL, with invented data.
 *
 * It goes the way the add sheet does: the body is parsed by the route schema and then handed to the service. A refund is
 * an INCOME row marked isRefund, on a card (it lowers the invoice) or on a bank account (it raises the balance); an
 * EXPENSE marked as refund is refused with a message in Portuguese.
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

describe.skipIf(!adminUrl)('manual refund on a real database', () => {
  const scratch = `prumo_test_manualrefund_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let schema: typeof import('./transactions.schema.js');
  let householdId: string;
  let cardId: string;
  let checkingId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);

  /** What the route does: parse the body, then create. */
  async function post(body: Record<string, unknown>) {
    const input = schema.createTransactionSchema.parse(body);
    return svc.createTransaction({ ...input, householdId } as never);
  }

  const invoice = async (month: string) => {
    const inv = await import('./credit-card-invoice.service.js');
    const result = await inv.calculateCreditCardInvoice(cardId, month, householdId);
    return cents(result.data.total);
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
    svc = await import('./transactions.service.js');
    schema = await import('./transactions.schema.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    cardId = (
      await prisma.account.create({
        data: { householdId, name: 'Cartao Teste', type: 'CREDIT', closingDay: 25, dueDay: 5, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;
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

  it('a refund of type income on a card is created and lowers the invoice', async () => {
    await post({ accountId: cardId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 200, description: 'compra', date: '2026-12-10' });
    expect(await invoice('2026-12')).toBe(20000);

    const refund = await post({ accountId: cardId, type: 'INCOME', categoryName: 'GROCERIES', amount: 50, description: 'devolucao', date: '2026-12-11', isRefund: true });

    expect(refund).toMatchObject({ type: 'INCOME', isRefund: true });
    expect(await invoice('2026-12')).toBe(15000);
    const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
    expect(cents(card.availableLimit)).toBe(485000);
  });

  it('the same refund body without the type (what the sheet sent before) is refused in Portuguese, not in English', async () => {
    await expect(post({ accountId: checkingId, categoryName: 'GROCERIES', amount: 30, description: 'devolucao', date: '2026-12-11', isRefund: true })).rejects.toThrow(
      /Estorno só vale para receita/,
    );
  });

  it('a refund of type income on a bank account is created and raises the balance', async () => {
    const refund = await post({ accountId: checkingId, type: 'INCOME', categoryName: 'GROCERIES', amount: 30, description: 'devolucao', date: '2026-12-11', isRefund: true });

    expect(refund).toMatchObject({ type: 'INCOME', isRefund: true });
    const checking = await prisma.account.findUniqueOrThrow({ where: { id: checkingId } });
    expect(cents(checking.balance)).toBe(103000);
  });

  it('an expense marked as refund is refused with a message in Portuguese and writes nothing', async () => {
    const before = await prisma.transaction.count({ where: { householdId } });
    await expect(
      post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 30, description: 'errado', date: '2026-12-11', isRefund: true }),
    ).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_ONLY_INCOME', statusCode: 400, message: expect.stringMatching(/Estorno só vale para receita/) });
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(before);
  });

  // ---- a refund keeps the expense category of the purchase: everything that reads it must take it off the spending ----

  it('on a card the refund (income type, purchase category) lowers every figure of the invoice and of the next one', async () => {
    const card = (
      await prisma.account.create({
        data: { householdId, name: 'Cartao Estorno', type: 'CREDIT', closingDay: 25, dueDay: 5, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;
    await post({ accountId: card, type: 'EXPENSE', categoryName: 'FOOD', amount: 200, description: 'compra', date: '2026-08-10' });
    await post({ accountId: card, type: 'INCOME', categoryName: 'FOOD', amount: 50, description: 'devolucao', date: '2026-08-11', isRefund: true });
    const inv = await import('./credit-card-invoice.service.js');

    const august = (await inv.calculateCreditCardInvoice(card, '2026-08', householdId)).data;
    expect(
      [august.total, august.invoiceAmount, august.remainingToPay, august.statementTotal, august.currentExpenses, august.debtTotal].map(cents),
    ).toEqual([15000, 15000, 15000, 15000, 15000, 15000]);

    const september = (await inv.calculateCreditCardInvoice(card, '2026-09', householdId)).data;
    expect(cents(september.previousOpenAmount)).toBe(15000);

    const { openingDebtFromMovements } = await import('./credit-card-opening-debt.js');
    const moves = await prisma.transaction.findMany({ where: { accountId: card } });
    const balance = (await prisma.account.findUniqueOrThrow({ where: { id: card } })).balance;
    expect(openingDebtFromMovements(balance, moves as never, card)).toBe(0);
  });

  it('the budget spending of the category takes the refund off', async () => {
    const { budgetSpendingWhere, sumSpending } = await import('../budgets/budget-spending.js');
    await post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'ENTERTAINMENT', amount: 100, description: 'cinema', date: '2026-07-10' });
    await post({ accountId: checkingId, type: 'INCOME', categoryName: 'ENTERTAINMENT', amount: 30, description: 'devolucao', date: '2026-07-11', isRefund: true });
    const rows = await prisma.transaction.findMany({
      where: budgetSpendingWhere({ householdId, categoryName: 'ENTERTAINMENT', type: 'EXPENSE' }, {}),
    });
    expect(Math.round(sumSpending(rows) * 100)).toBe(7000);
  });

  const clothing = async () => {
    await post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'CLOTHING', amount: 100, description: 'camisa', date: '2026-06-10' });
    await post({ accountId: checkingId, type: 'INCOME', categoryName: 'CLOTHING', amount: 30, description: 'devolucao', date: '2026-06-11', isRefund: true });
  };

  it('the month summary counts the refund as less spending, never as income', async () => {
    await clothing();
    const summary = await svc.getTransactionSummary({ householdId, month: '2026-06' } as never);
    expect([summary.income, summary.expenses, summary.balance]).toEqual([0, 70, -70]);
  });

  it('the spending by category takes the refund off its category', async () => {
    const byCategory = await svc.getSpendingByCategory({ householdId, month: '2026-06' } as never);
    expect(byCategory.find((c) => c.categoryName === 'CLOTHING')?.total).toBe(70);
  });

  it('the monthly recap counts the refund as less spending, never as income', async () => {
    const recap = await svc.getMonthlyRecap({ householdId, month: '2026-06' });
    expect([recap.summary.income, recap.summary.expenses]).toEqual([0, 70]);
    expect(recap.categoryBreakdown.find((c) => c.categoryName === 'CLOTHING')?.total).toBe(70);
  });
  // ---- a refund without its purchase in the same month: a category total is never negative (it is left out) ----

  it('a refund in July of a June purchase leaves no negative category, no top category and no negative spending', async () => {
    await post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'HEALTHCARE', amount: 100, description: 'consulta', date: '2026-04-10' });
    await post({ accountId: checkingId, type: 'INCOME', categoryName: 'HEALTHCARE', amount: 30, description: 'devolucao', date: '2026-05-11', isRefund: true });

    const recap = await svc.getMonthlyRecap({ householdId, month: '2026-05' });
    expect(recap.summary.expenses).toBe(0);
    expect(recap.topCategory).toBeNull();
    expect(recap.categoryBreakdown.filter((c) => c.total < 0)).toEqual([]);

    const june = await svc.getMonthlyRecap({ householdId, month: '2026-06' });
    expect(june.comparison.prevExpenses).toBeGreaterThanOrEqual(0);
    expect(june.comparison.prevBalance).toBe(june.comparison.prevIncome - june.comparison.prevExpenses);

    const byCategory = await svc.getSpendingByCategory({ householdId, month: '2026-05' } as never);
    expect(byCategory.filter((c) => c.total <= 0)).toEqual([]);
    expect(byCategory.find((c) => c.categoryName === 'HEALTHCARE')).toBeUndefined();

    const summary = await svc.getTransactionSummary({ householdId, month: '2026-05' } as never);
    expect(summary.expenses).toBe(0);
  });

  it('the spending by category is ordered by the net total, not by the gross', async () => {
    await post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'TRANSPORTATION', amount: 100, description: 'viagem', date: '2026-03-10' });
    await post({ accountId: checkingId, type: 'INCOME', categoryName: 'TRANSPORTATION', amount: 90, description: 'devolucao', date: '2026-03-11', isRefund: true });
    await post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'EDUCATION', amount: 50, description: 'curso', date: '2026-03-12' });
    await post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'ONLINE_SHOPPING', amount: 200, description: 'loja', date: '2026-03-13' });
    await post({ accountId: checkingId, type: 'INCOME', categoryName: 'ONLINE_SHOPPING', amount: 120, description: 'devolucao', date: '2026-03-14', isRefund: true });

    const byCategory = await svc.getSpendingByCategory({ householdId, month: '2026-03' } as never);
    expect(byCategory.map((c) => [c.categoryName, c.total])).toEqual([
      ['ONLINE_SHOPPING', 80],
      ['EDUCATION', 50],
      ['TRANSPORTATION', 10],
    ]);
  });
});
