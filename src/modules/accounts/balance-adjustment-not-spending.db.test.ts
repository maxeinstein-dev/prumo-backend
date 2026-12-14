import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Um ajuste de saldo corrige o saldo da conta; não é gasto nem receita. `adjustBalance` grava a diferença como um
 * lançamento (para o saldo e o extrato ficarem certos), marcado com `isBalanceAdjustment`, e todo leitor de gasto e
 * receita o deixa de fora, do mesmo jeito que estorno e acerto com pessoa. PostgreSQL real, dados inventados.
 * Opt-in como os outros *.db.test.ts (TEST_DATABASE_ADMIN_URL). Hoje é 2026-12-10.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('ajuste de saldo não é gasto nem receita', { timeout: 60_000 }, () => {
  const scratch = `prumo_test_adjust_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let accounts: typeof import('./accounts.service.js');
  let tx: typeof import('../transactions/transactions.service.js');
  let dashboard: typeof import('../dashboard/dashboard.service.js');
  let netWorth: typeof import('../dashboard/net-worth.loader.js');
  let budgets: typeof import('../budgets/budgets.service.js');
  let byMethod: typeof import('../dashboard/spending-by-method.loader.js');
  let incomeSplit: typeof import('../dashboard/income-split.loader.js');
  let reviewService: typeof import('../review/review.service.js');
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const MONTH = '2026-12';
  const NOW = new Date(2026, 11, 10, 12, 0, 0);

  const world = async () => {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const householdId = household.id;
    const account = await prisma.account.create({
      data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000, createdAt: new Date('2026-01-01T00:00:00.000Z') } as never,
    });
    await budgets.createBudget({ householdId, categoryName: 'OTHER_EXPENSES', monthlyLimit: 500, month: new Date(2026, 11, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    await budgets.createBudget({ householdId, categoryName: 'GENERAL', monthlyLimit: 3000, month: new Date(2026, 11, 1), type: 'EXPENSE', measure: 'WHOLE' } as never);
    const put = (type: 'INCOME' | 'EXPENSE', categoryName: string, amount: number, date: string, description: string) =>
      tx.createTransaction({ householdId, accountId: account.id, type: type as never, categoryName, amount, description, date: day(date), paid: true, isSplit: false } as never);
    // Dois meses de histórico de "Outros" (para a revisão ter base) e o mês corrente
    await put('EXPENSE', 'OTHER_EXPENSES', 100, '2026-10-05', 'Padaria teste');
    await put('EXPENSE', 'OTHER_EXPENSES', 100, '2026-11-05', 'Padaria teste');
    await put('INCOME', 'SALARY', 5200, '2026-12-03', 'Salário teste');
    await put('EXPENSE', 'GROCERIES', 800, '2026-12-04', 'Mercado teste');
    return { householdId, accountId: account.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** Corrige o saldo da conta para `newBalance` (como o app faz) e devolve o lançamento do ajuste. */
  const adjustTo = async (w: World, newBalance: number) => {
    const result = await accounts.adjustBalance(w.accountId, w.householdId, { newBalance, reason: 'Ajuste teste', date: day('2026-12-10') } as never);
    return result.adjustment!;
  };

  /** Todo leitor de gasto e de receita do mês. */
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
    const posted = await dashboard.loadCashSummaryByMonth(householdId, [MONTH]);
    const review = await reviewService.getReview(prisma as never, { householdId, month: MONTH }, NOW);
    const dec = nw.months.find((m) => m.month === MONTH)!;
    const spendingOf = (name: string) => budget.budgets.find((b) => b.categoryName === name)!.spending;
    return {
      summaryIncome: summary.income,
      summaryExpenses: summary.expenses,
      categoryOther: byCategory.find((c) => c.categoryName === 'OTHER_EXPENSES')?.total ?? 0,
      categoryIncomeOther: overview.categoryBreakdown.find((c) => c.name === 'OTHER_INCOME'),
      recapIncome: recap.summary.income,
      recapExpenses: recap.summary.expenses,
      recapLargest: recap.largestExpense?.amount ?? null,
      heatmapTotal: heatmap.total,
      overviewIncome: overview.summary.totalIncome,
      overviewExpense: overview.summary.totalExpense,
      overviewCashIncome: overview.cashSummary.totalIncome,
      overviewCashExpense: overview.cashSummary.totalExpense,
      comparison: overview.monthlyComparison.at(-1),
      breakdownExpense: overview.categoryBreakdown.reduce((s, c) => s + c.expense, 0),
      breakdownIncome: overview.categoryBreakdown.reduce((s, c) => s + c.income, 0),
      realizedExpense: dec.savings.expense,
      realizedIncome: dec.savings.income,
      budgetGeneral: spendingOf('GENERAL'),
      budgetOther: spendingOf('OTHER_EXPENSES'),
      methodTotal: method.totals,
      realizedOther: realized.get('OTHER_EXPENSES') ?? 0,
      postedCash: posted.get(MONTH),
      review: JSON.stringify(review),
      reviewSuggestions: review.suggestions.length,
    };
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    accounts = await import('./accounts.service.js');
    tx = await import('../transactions/transactions.service.js');
    dashboard = await import('../dashboard/dashboard.service.js');
    netWorth = await import('../dashboard/net-worth.loader.js');
    budgets = await import('../budgets/budgets.service.js');
    byMethod = await import('../dashboard/spending-by-method.loader.js');
    incomeSplit = await import('../dashboard/income-split.loader.js');
    reviewService = await import('../review/review.service.js');
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`);
    await admin.end();
  });

  it('um ajuste para baixo não aparece no gasto do mês, nas categorias, nos orçamentos, na revisão nem na previsão', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    expect(before.summaryExpenses).toBe(800);
    expect(before.categoryOther).toBe(0);
    expect(before.budgetOther).toBe(0);

    // O saldo da conta é 1000 - 200 + 5200 - 800 = 5200; corrigir para 4900 é um ajuste de 300 para baixo
    const adjustment = await adjustTo(w, 4900);
    expect(adjustment).toMatchObject({ type: 'EXPENSE', amount: 300 });

    expect(await readers(w.householdId)).toEqual(before);
  });

  it('um ajuste para cima não aparece na receita', async () => {
    const w = await world();
    const before = await readers(w.householdId);
    expect(before.summaryIncome).toBe(5200);

    const adjustment = await adjustTo(w, 5350);
    expect(adjustment).toMatchObject({ type: 'INCOME', amount: 150 });

    const after = await readers(w.householdId);
    expect(after.summaryIncome).toBe(5200);
    expect(after).toEqual(before);
  });

  it('o saldo da conta continua ajustado', async () => {
    const w = await world();
    await adjustTo(w, 4900);
    expect((await prisma.account.findUniqueOrThrow({ where: { id: w.accountId } })).totalBalance.toNumber()).toBe(4900);
    await adjustTo(w, 5350);
    expect((await prisma.account.findUniqueOrThrow({ where: { id: w.accountId } })).totalBalance.toNumber()).toBe(5350);
  });

  it('o extrato da conta continua mostrando o ajuste, marcado como ajuste', async () => {
    const w = await world();
    const adjustment = await adjustTo(w, 4900);
    expect(adjustment.isBalanceAdjustment).toBe(true);

    const statement = await tx.listTransactions({ householdId: w.householdId, accountId: w.accountId, limit: 50 } as never);
    const rows = (statement as unknown as { data: Array<{ id: string; amount: number; isBalanceAdjustment: boolean }> }).data;
    const row = rows.find((r) => r.id === adjustment.id)!;
    expect(row).toMatchObject({ amount: 300, isBalanceAdjustment: true });
    // Os lançamentos comuns não carregam a marca
    expect(rows.filter((r) => r.id !== adjustment.id).every((r) => r.isBalanceAdjustment === false)).toBe(true);
  });

  it('a conta recalculada do zero ainda inclui o ajuste (o saldo vem do lançamento)', async () => {
    const w = await world();
    await adjustTo(w, 4900);
    const rows = await prisma.transaction.findMany({ where: { accountId: w.accountId, paid: true } });
    const sum = rows.reduce((s, t) => s + (t.type === 'INCOME' ? 1 : -1) * t.amount.toNumber(), 1000);
    expect(sum).toBe(4900);
  });
});
