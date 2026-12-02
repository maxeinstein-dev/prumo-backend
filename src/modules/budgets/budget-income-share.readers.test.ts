import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesWhere, type Row } from '../../shared/__fixtures__/where-eval.js';

// P27 L6: a category ceiling given as a percentage of the income base is ONE number for every reader: the budget
// summary, the Início, the budget alerts, the goal of the Economias screen, the dashboard and the purchase simulator.
// The base follows the month (history), and a 13th in the Renda never raises it. Invented data only.
const HH = '11111111-1111-4111-8111-111111111111';
const store = vi.hoisted(() => ({
  budgets: [] as Array<Record<string, unknown>>,
  bases: [] as Array<Record<string, unknown>>,
  transactions: [] as Array<Record<string, unknown>>,
  income: new Map<string, number>(),
  baseReads: 0,
}));
const decimal = (n: number) => ({ toNumber: () => n, valueOf: () => n });
const utc = (month: string) => new Date(`${month}-01T00:00:00.000Z`);
const out = (r: Record<string, unknown>) => ({ ...r, amount: decimal(r.amount as number), date: new Date(`${r.date}T00:00:00.000Z`), account: r.accountType ? { type: r.accountType } : null });
const budgetOut = (b: Record<string, unknown>) => ({ ...b, monthlyLimit: decimal(b.monthlyLimit as number), incomeSharePercent: b.incomeSharePercent == null ? null : decimal(b.incomeSharePercent as number) });

vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    transaction: { findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.transactions.filter((r) => matchesWhere(r as Row, args.where)).map(out)) },
    transactionShare: { findMany: vi.fn(async () => []) },
    account: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    budget: {
      findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.budgets.filter((b) => matchesWhere(b as Row, args.where)).map(budgetOut)),
      findFirst: vi.fn(async (args: { where: { month: { lte: Date }; categoryName: string } }) => {
        const wanted = args.where.month.lte.toISOString().slice(0, 7);
        const found = store.budgets.filter((x) => x.categoryName === args.where.categoryName && (x.month as Date).toISOString().slice(0, 7) <= wanted).sort((a, b) => (b.month as Date).getTime() - (a.month as Date).getTime())[0];
        return found ? budgetOut(found) : null;
      }),
    },
    householdIncomeBase: { findMany: vi.fn(async () => { store.baseReads += 1; return store.bases.map((b) => ({ ...b, amount: decimal(b.amount as number) })); }) },
    recurringTransaction: { findMany: vi.fn(async () => []) },
    category: { findMany: vi.fn(async () => [{ id: 'inv', name: 'Investimentos' }]) },
    savingsGoal: { findMany: vi.fn(async () => []) },
    householdMember: { findMany: vi.fn(async () => [{ userId: 'u-1', user: { id: 'u-1' } }]) },
    notification: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
  },
}));
vi.mock('../notifications/notifications.service.js', () => ({ createNotification: vi.fn(async (n: unknown) => n) }));
vi.mock('../dashboard/net-worth.loader.js', () => ({
  loadNetWorth: vi.fn(async () => ({ months: [{ month: '2026-12', investments: 0, reserves: 0, savings: { income: 0 } }, { month: '2026-11', investments: 0, reserves: 0, savings: { income: 0 } }], composition: [] })),
}));
vi.mock('../review/review.service.js', () => ({ getReview: vi.fn(async () => ({ suggestions: [], totals: { realizedCents: 0 }, decisions: [] })) }));
vi.mock('../transactions/credit-card-commitment.js', () => ({
  getCardDebt: vi.fn(),
  expectedIncomeByMonth: vi.fn(async (_hh: string, months: string[]) => new Map(months.map((m) => [m, store.income.get(m) ?? 0]))),
}));
vi.mock('../dashboard/cash-flow.loader.js', () => ({ recurrenceEvents: vi.fn(async () => []) }));

const { getBudgetSummary } = await import('./budgets.service.js');
const { loadHomeSummary } = await import('../dashboard/home-summary.loader.js');
const { loadSavingsSummary } = await import('../dashboard/savings-summary.loader.js');
const { getDashboardOverview } = await import('../dashboard/dashboard.service.js');
const { loadPurchaseSimulation } = await import('../dashboard/purchase-simulation.loader.js');
const { checkBudgetThresholds } = await import('../notifications/budget-notifications.service.js');
const { createNotification } = await import('../notifications/notifications.service.js');

const budget = (id: string, categoryName: string, over: Record<string, unknown>) =>
  store.budgets.push({ id, householdId: HH, categoryName, type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-01'), endMonth: null, monthlyLimit: 0, incomeSharePercent: null, referenceAmount: null, ...over });
const base = (month: string, amount: number) => store.bases.push({ householdId: HH, month: utc(month), amount });
let seq = 0;
const spend = (over: Record<string, unknown>) => {
  seq += 1;
  store.transactions.push({ id: `t-${seq}`, householdId: HH, type: 'EXPENSE', categoryName: 'GROCERIES', amount: -10, date: '2026-12-05', competenceMonth: null, attachmentUrl: null, accountId: 'bank', accountType: 'CHECKING', paid: true, isRefund: false, recurringTransactionId: null, ...over });
};

beforeEach(() => {
  vi.clearAllMocks();
  store.budgets.length = 0;
  store.bases.length = 0;
  store.transactions.length = 0;
  store.income.clear();
  store.baseReads = 0;
  seq = 0;
  // GROCERIES 12.5% and Investimentos 10% of the base; OTHERS is a fixed R$ 300
  budget('b-food', 'GROCERIES', { incomeSharePercent: 12.5 });
  budget('b-inv', 'CUSTOM:inv', { incomeSharePercent: 10 });
  budget('b-fixed', 'TRANSPORT', { monthlyLimit: 300 });
  base('2026-01', 4000);
  base('2026-12', 5000);
});

const lineOf = async (month: string, name: string) => (await getBudgetSummary({ householdId: HH, month } as never)).budgets.find((b) => b.categoryName === name)!;

describe('the budget summary resolves the percentage with the base of the month', () => {
  it('December uses the December base, November the one before: changing the base never rewrites the past', async () => {
    expect(await lineOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: 625, limitForm: 'share', incomeSharePercent: 12.5 });
    expect(await lineOf('2026-11', 'GROCERIES')).toMatchObject({ monthlyLimit: 500, limitForm: 'share', incomeSharePercent: 12.5 });
  });

  it('a fixed budget is the fixed amount and says so; the totals add the resolved ceilings', async () => {
    expect(await lineOf('2026-12', 'TRANSPORT')).toMatchObject({ monthlyLimit: 300, limitForm: 'fixed', incomeSharePercent: null });
    const summary = await getBudgetSummary({ householdId: HH, month: '2026-12' } as never);
    expect(summary.totalLimit).toBe(625 + 500 + 300);
  });

  it('a 13th in the Renda does not move the ceiling', async () => {
    store.income.set('2026-12', 900000); // December pays the 13th: the expected income of the month doubles
    expect(await lineOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: 625 });
  });

  it('with no base in force the percentage has no value: null, never zero, and nothing is over it', async () => {
    store.bases.length = 0;
    spend({ amount: -999 });
    expect(await lineOf('2026-12', 'GROCERIES')).toMatchObject({ monthlyLimit: null, remaining: null, percentage: 0, isOverBudget: false, limitForm: 'share', incomeSharePercent: 12.5 });
    const summary = await getBudgetSummary({ householdId: HH, month: '2026-12' } as never);
    expect(summary.totalLimit).toBe(300);
  });

  it('a household with only fixed budgets never reads the bases', async () => {
    store.budgets.length = 0;
    budget('b-fixed', 'TRANSPORT', { monthlyLimit: 300 });
    await getBudgetSummary({ householdId: HH, month: '2026-12' } as never);
    expect(store.baseReads).toBe(0);
  });

  it('measures against the resolved ceiling', async () => {
    spend({ amount: -300 });
    expect(await lineOf('2026-12', 'GROCERIES')).toMatchObject({ measured: 300, remaining: 325, isOverBudget: false });
    spend({ amount: -400 });
    expect(await lineOf('2026-12', 'GROCERIES')).toMatchObject({ remaining: -75, isOverBudget: true });
  });
});

describe('every reader shows the same ceiling', () => {
  const TODAY = '2026-12-10';

  it('summary, Início, goal of the Economias screen, dashboard and simulator agree on December', async () => {
    spend({ amount: -100, categoryName: 'GROCERIES' });
    const summary = await lineOf('2026-12', 'GROCERIES');
    expect(summary.monthlyLimit).toBe(625);

    // The Início: the watch list carries the ceiling of a category that is over it
    spend({ amount: -700, categoryName: 'GROCERIES' });
    const home = await loadHomeSummary({ householdId: HH, month: '2026-12', today: TODAY });
    expect(home.watch.categories.find((w) => w.categoryName === 'GROCERIES')).toMatchObject({ limitCents: 62500 });

    // The Economias screen: the goal is the ceiling of Investimentos (10% of R$ 5.000)
    const savings = await loadSavingsSummary({ householdId: HH, month: '2026-12', today: TODAY });
    expect(savings.savings.goalCents).toBe(50000);
    expect(home.savings.goalCents).toBe(50000);

    // The dashboard (it lists the budgets that START in the shown month, so give it one that does)
    budget('b-dec', 'GROCERIES', { month: utc('2026-12'), incomeSharePercent: 12.5 });
    const overview = await getDashboardOverview({ householdId: HH, month: '2026-12' });
    expect(overview.budgetVsRealized.find((b) => b.category === 'GROCERIES')).toMatchObject({ budgeted: 625 });

    // The simulator: a purchase of R$ 1.000 on December pushes GROCERIES past its ceiling, and says which one
    const sim = await loadPurchaseSimulation({ householdId: HH, totalAmount: 1000, installments: 1, categoryName: 'GROCERIES', firstMonth: '2026-12', today: new Date('2026-12-10T00:00:00.000Z') } as never);
    expect(sim.budgetOverruns.find((o) => o.categoryName === 'GROCERIES')).toMatchObject({ month: '2026-12', limit: 625 });
  });

  it('the alerts compare the spending with that same ceiling, in the month of the base', async () => {
    spend({ amount: -500, categoryName: 'GROCERIES' }); // 80% of 625: the 75% alert
    await checkBudgetThresholds(HH, 'GROCERIES', new Date(2026, 11, 5), 500, 'EXPENSE', '2026-12');
    const calls = vi.mocked(createNotification).mock.calls.map(([n]) => n as unknown as { metadata: { limit: number; categoryName: string; status: string } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.metadata).toMatchObject({ categoryName: 'GROCERIES', limit: 625, status: expect.any(String) });
  });

  it('the alerts of a budget without a ceiling to calculate are skipped, not raised against zero', async () => {
    store.bases.length = 0;
    spend({ amount: -500, categoryName: 'GROCERIES' });
    await checkBudgetThresholds(HH, 'GROCERIES', new Date(2026, 11, 5), 500, 'EXPENSE', '2026-12');
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('November is judged by the November base in every reader', async () => {
    spend({ amount: -400, categoryName: 'GROCERIES', date: '2026-11-05' });
    expect((await lineOf('2026-11', 'GROCERIES')).monthlyLimit).toBe(500);
    const savings = await loadSavingsSummary({ householdId: HH, month: '2026-11', today: '2026-12-10' });
    expect(savings.savings.goalCents).toBe(40000);
    budget('b-nov', 'GROCERIES', { month: utc('2026-11'), incomeSharePercent: 12.5 });
    const overview = await getDashboardOverview({ householdId: HH, month: '2026-11' });
    expect(overview.budgetVsRealized.find((b) => b.category === 'GROCERIES')?.budgeted).toBe(500);
    await checkBudgetThresholds(HH, 'GROCERIES', new Date(2026, 10, 5), 400, 'EXPENSE', '2026-11');
    expect((vi.mocked(createNotification).mock.calls[0]![0] as unknown as { metadata: { limit: number } }).metadata.limit).toBe(500);
  });
});
