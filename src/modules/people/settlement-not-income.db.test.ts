import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P37 L1: a settlement with a person (the money they paid me, kept as an income so the account balance is right) is not
 * income of the household. It stays in the account balance and in the statement, but it is out of the month's income,
 * the realized income, the savings rate and the income budgets. Same for a Pix confirmed as a settlement (an existing
 * income linked to a settlement). Real PostgreSQL, invented data. Opt-in like the other *.db.test.ts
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

describe.skipIf(!adminUrl)('P37 L1: a settlement is not income', () => {
  const scratch = `prumo_test_p37l1_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('../transactions/transactions.service.js');
  let settlements: typeof import('./settlements.service.js');
  let dashboard: typeof import('../dashboard/dashboard.service.js');
  let netWorth: typeof import('../dashboard/net-worth.loader.js');
  let budgets: typeof import('../budgets/budgets.service.js');
  let incomeBase: typeof import('../budgets/income-base.service.js');
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const MONTH = '2026-12';

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const account = await prisma.account.create({
      data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z') } as never,
    });
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Teste' } });
    await budgets.createBudget({ householdId, categoryName: 'OTHER_INCOME', monthlyLimit: 6000, month: new Date(2026, 11, 1), type: 'INCOME', measure: 'WHOLE' } as never);
    const put = (type: 'INCOME' | 'EXPENSE', categoryName: string, amount: number, date: string, description: string) =>
      tx.createTransaction({ householdId, accountId: account.id, type: type as never, categoryName, amount, description, date: day(date), paid: true, isSplit: false } as never);
    await put('INCOME', 'SALARY', 5200, '2026-12-03', 'Salário teste');
    await put('EXPENSE', 'GROCERIES', 800, '2026-12-04', 'Mercado teste');
    return { householdId, accountId: account.id, personId: person.id, put };
  };

  /** Every reader that could count the money as income, for the month. */
  const readers = async (householdId: string) => {
    const summary = await tx.getTransactionSummary({ householdId, month: MONTH } as never);
    const recap = await tx.getMonthlyRecap({ householdId, month: MONTH });
    const overview = await dashboard.getDashboardOverview({ householdId, month: MONTH } as never);
    const nw = await netWorth.loadNetWorth({ householdId, months: 2, today: day('2026-12-10') });
    const budget = await budgets.getBudgetSummary({ householdId, month: MONTH } as never);
    const base = await incomeBase.getIncomeBase(householdId, MONTH);
    const dec = nw.months.find((m) => m.month === MONTH)!;
    return {
      summaryIncome: summary.income,
      recapIncome: recap.summary.income,
      overviewIncome: overview.summary.totalIncome,
      overviewCashIncome: overview.cashSummary.totalIncome,
      comparisonIncome: overview.monthlyComparison.at(-1)!.income,
      categoryIncome: overview.categoryBreakdown.reduce((s, c) => s + c.income, 0),
      realizedIncome: dec.savings.income,
      savingsRate: dec.savings.rate,
      surplus: dec.savings.surplus,
      budgetIncomeSpending: budget.budgets.find((b) => b.type === 'INCOME')!.spending,
      incomeBase: base.effective,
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
    dashboard = await import('../dashboard/dashboard.service.js');
    netWorth = await import('../dashboard/net-worth.loader.js');
    budgets = await import('../budgets/budgets.service.js');
    incomeBase = await import('../budgets/income-base.service.js');
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    await admin.end();
  });

  it('a settlement of 50 leaves the income, the realized income, the savings rate and the income base alone, and moves the account balance', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    expect(before.summaryIncome).toBe(5200);

    await settlements.createSettlement(w.householdId, w.personId, {
      householdId: w.householdId, direction: 'RECEIVED', amount: 50, date: '2026-12-08', createTransaction: { accountId: w.accountId },
    } as never);

    expect(await readers(w.householdId)).toEqual(before);
    const account = await prisma.account.findUniqueOrThrow({ where: { id: w.accountId } });
    expect(account.balance.toNumber()).toBe(1000 + 5200 - 800 + 50);
  });

  it('a Pix confirmed as a settlement (an existing income linked to it) is out of the income too', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    const pix = await w.put('INCOME', 'OTHER_INCOME', 70, '2026-12-09', 'Pix teste');
    expect((await readers(w.householdId)).summaryIncome).toBe(5270); // a plain Pix is income until it is confirmed

    await settlements.createSettlement(w.householdId, w.personId, {
      householdId: w.householdId, direction: 'RECEIVED', amount: 70, date: '2026-12-09', transactionId: pix.id,
    } as never);

    expect(await readers(w.householdId)).toEqual(before);
    const account = await prisma.account.findUniqueOrThrow({ where: { id: w.accountId } });
    expect(account.balance.toNumber()).toBe(1000 + 5200 - 800 + 70);
  });

  it('the statement still lists the settlement, marked, and the salary is not marked', async () => {
    const w = await world();
    const created = await settlements.createSettlement(w.householdId, w.personId, {
      householdId: w.householdId, direction: 'RECEIVED', amount: 50, date: '2026-12-08', createTransaction: { accountId: w.accountId },
    } as never);
    const list = (await tx.listTransactions({ householdId: w.householdId, accountId: w.accountId, month: MONTH, limit: 50 } as never)) as { data: Array<Record<string, unknown>> };
    const settled = list.data.find((t) => t.id === created.transactionId)!;
    expect(settled).toMatchObject({ isSettlement: true, amount: 50 });
    expect(list.data.filter((t) => t.isSettlement === true)).toHaveLength(1);
  });
});
