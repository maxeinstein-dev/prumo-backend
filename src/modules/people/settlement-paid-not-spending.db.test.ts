import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P44 L3: the Pix I pay a person to settle a debt (a settlement PAID, kept as an EXPENSE of the account so the balance
 * is right) is not spending of the household: the expense it settles (paid by the person, P44 L1) already counted. It
 * stays in the account balance and in the statement, but it is out of the month's spending everywhere, the way a
 * settlement RECEIVED is out of the income (P37 L1). Real PostgreSQL, invented data. Opt-in like the other *.db.test.ts
 * (TEST_DATABASE_ADMIN_URL). Today is 2026-12-10.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('P44 L3: a settlement paid is not spending', { timeout: 30_000 }, () => {
  const scratch = `prumo_test_p44l3_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('../transactions/transactions.service.js');
  let settlements: typeof import('./settlements.service.js');
  let people: typeof import('./people.service.js');
  let dashboard: typeof import('../dashboard/dashboard.service.js');
  let netWorth: typeof import('../dashboard/net-worth.loader.js');
  let budgets: typeof import('../budgets/budgets.service.js');
  let byMethod: typeof import('../dashboard/spending-by-method.loader.js');
  let incomeSplit: typeof import('../dashboard/income-split.loader.js');
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const MONTH = '2026-12';

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const account = await prisma.account.create({
      data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z') } as never,
    });
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
    await budgets.createBudget({ householdId, categoryName: 'UTILITIES', monthlyLimit: 500, month: new Date(2026, 11, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    await budgets.createBudget({ householdId, categoryName: 'GENERAL', monthlyLimit: 3000, month: new Date(2026, 11, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    const put = (type: 'INCOME' | 'EXPENSE', categoryName: string, amount: number, date: string, description: string) =>
      tx.createTransaction({ householdId, accountId: account.id, type: type as never, categoryName, amount, description, date: day(date), paid: true, isSplit: false } as never);
    await put('INCOME', 'SALARY', 5200, '2026-12-03', 'Salário teste');
    await put('EXPENSE', 'GROCERIES', 800, '2026-12-04', 'Mercado teste');
    // The bill the person paid: mine, owed to them, nothing leaves the account
    const bill = await tx.createTransaction({
      householdId, type: 'EXPENSE' as never, categoryName: 'UTILITIES', amount: 60, description: 'Conta teste', date: day('2026-12-05'), paid: true, isSplit: false, paidByPersonId: person.id,
    } as never);
    return { householdId, accountId: account.id, personId: person.id, put, billId: bill.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** The Pix to the person: the settlement PAID, with the entry it creates on the account (category of the bill). */
  const payPix = (w: World, amount: number, categoryName = 'UTILITIES') =>
    settlements.createSettlement(w.householdId, w.personId, {
      householdId: w.householdId, direction: 'PAID', amount, date: '2026-12-08', createTransaction: { accountId: w.accountId, categoryName },
    } as never);

  /** Every reader that could count the money as spending, for the month. */
  const readers = async (householdId: string) => {
    const summary = await tx.getTransactionSummary({ householdId, month: MONTH } as never);
    const byCategory = await tx.getSpendingByCategory({ householdId, month: MONTH } as never);
    const recap = await tx.getMonthlyRecap({ householdId, month: MONTH });
    const heatmap = await tx.getSpendingHeatmap(householdId, MONTH);
    const overview = await dashboard.getDashboardOverview({ householdId, month: MONTH } as never);
    const nw = await netWorth.loadNetWorth({ householdId, months: 2, today: day('2026-12-10') });
    const budget = await budgets.getBudgetSummary({ householdId, month: MONTH } as never);
    const method = await byMethod.loadSpendingByMethod({ householdId, months: 1, to: MONTH, today: day('2026-12-10') });
    const realized = await incomeSplit.realizedByCategory(householdId, MONTH);
    const dec = nw.months.find((m) => m.month === MONTH)!;
    const spendingOf = (name: string) => budget.budgets.find((b) => b.categoryName === name)!.spending;
    return {
      summaryExpenses: summary.expenses,
      categoryUtilities: byCategory.find((c) => c.categoryName === 'UTILITIES')?.total ?? 0,
      categoryOther: byCategory.find((c) => c.categoryName === 'OTHER_EXPENSES')?.total ?? 0,
      recapExpenses: recap.summary.expenses,
      recapTopCategory: recap.topCategory,
      recapLargest: recap.largestExpense?.amount ?? null,
      heatmapTotal: heatmap.total,
      overviewExpense: overview.summary.totalExpense,
      overviewCashExpense: overview.cashSummary.totalExpense,
      comparisonExpense: overview.monthlyComparison.at(-1)!.expense,
      breakdownExpense: overview.categoryBreakdown.reduce((s, c) => s + c.expense, 0),
      heatmapOverview: overview.heatmap.total,
      realizedExpense: dec.savings.expense,
      savingsRate: dec.savings.rate,
      budgetGeneral: spendingOf('GENERAL'),
      budgetUtilities: spendingOf('UTILITIES'),
      methodTotal: method.totals,
      realizedUtilities: realized.get('UTILITIES') ?? 0,
    };
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    tx = await import('../transactions/transactions.service.js');
    settlements = await import('./settlements.service.js');
    people = await import('./people.service.js');
    dashboard = await import('../dashboard/dashboard.service.js');
    netWorth = await import('../dashboard/net-worth.loader.js');
    budgets = await import('../budgets/budgets.service.js');
    byMethod = await import('../dashboard/spending-by-method.loader.js');
    incomeSplit = await import('../dashboard/income-split.loader.js');
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`);
    await admin.end();
  });

  it('a bill of 60 paid by the person and a Pix of 60 to settle it count 60 once, not 120, in every reader of spending', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    // The bill alone: 800 of groceries plus 60 of utilities, and the budgets of the bill's category and the General one
    expect(before.summaryExpenses).toBe(860);
    expect(before.categoryUtilities).toBe(60);
    expect(before.budgetUtilities).toBe(60);
    expect(before.budgetGeneral).toBe(860);

    await payPix(w, 60);

    expect(await readers(w.householdId)).toEqual(before);
  });

  it('the Pix leaves the account balance once and settles the person balance to zero', async () => {
    const w = await world();
    expect((await people.listBalances(w.householdId)).find((b) => b.person.id === w.personId)!.balance).toBe(-60);
    await payPix(w, 60);
    const account = await prisma.account.findUniqueOrThrow({ where: { id: w.accountId } });
    expect(account.balance.toNumber()).toBe(1000 + 5200 - 800 - 60);
    expect((await people.listBalances(w.householdId)).find((b) => b.person.id === w.personId)!.balance).toBe(0);
  });

  it('a Pix paid with no bill of the person behind it is out of the spending too (one rule), even in another category', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    await payPix(w, 35, 'OTHER_EXPENSES');
    expect(await readers(w.householdId)).toEqual(before);
    const account = await prisma.account.findUniqueOrThrow({ where: { id: w.accountId } });
    expect(account.balance.toNumber()).toBe(1000 + 5200 - 800 - 35);
  });

  it('an expense I only linked to a settlement later (an existing Pix) is out of the spending as well', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    const pix = await w.put('EXPENSE', 'OTHER_EXPENSES', 45, '2026-12-09', 'Pix teste');
    expect((await readers(w.householdId)).summaryExpenses).toBe(before.summaryExpenses + 45); // a plain Pix is spending until confirmed
    await settlements.createSettlement(w.householdId, w.personId, {
      householdId: w.householdId, direction: 'PAID', amount: 45, date: '2026-12-09', transactionId: pix.id,
    } as never);
    expect(await readers(w.householdId)).toEqual(before);
  });

  it('the statement still lists the Pix, and an ordinary expense of the same value stays spending', async () => {
    const w = await world();
    const created = await payPix(w, 60);
    const list = (await tx.listTransactions({ householdId: w.householdId, accountId: w.accountId, month: MONTH, limit: 50 } as never)) as { data: Array<Record<string, unknown>> };
    expect(list.data.find((t) => t.id === created.transactionId)).toMatchObject({ amount: 60 });
    const before = await readers(w.householdId);
    await w.put('EXPENSE', 'UTILITIES', 60, '2026-12-09', 'Outra conta teste');
    expect((await readers(w.householdId)).summaryExpenses).toBe(before.summaryExpenses + 60);
  });
});
