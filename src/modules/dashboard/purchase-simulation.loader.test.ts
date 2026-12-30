import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesWhere, type Row } from '../../shared/__fixtures__/where-eval.js';
import { GENERAL_BUDGET_CATEGORY } from '../../shared/enums/index.js';

// The simulator counts like the dashboard and the budgets: by planning month, card purchases in their own month, the
// invoice payment never. Invented data only; the fake database runs the real `where` of each query, and has no
// write methods at all: any attempt to save something throws.
const HH = '11111111-1111-4111-8111-111111111111';
const store = vi.hoisted(() => ({
  transactions: [] as Array<Record<string, unknown>>,
  budgets: [] as Array<Record<string, unknown>>,
  accounts: [] as Array<Record<string, unknown>>,
  recurrences: [] as Array<Record<string, unknown>>,
  events: [] as Array<Record<string, unknown>>,
  income: new Map<string, number>(),
  shares: [] as Array<Record<string, unknown>>,
  recShares: [] as Array<Record<string, unknown>>,
  persons: [] as Array<Record<string, unknown>>,
}));
const flow = vi.hoisted(() => ({ cdi: 0.05 as number | null, collect: (): unknown => ({}) }));
const decimal = (n: number) => ({ toNumber: () => n, valueOf: () => n });
const out = (r: Record<string, unknown>) => ({ ...r, amount: decimal(r.amount as number), date: new Date(`${r.date}T00:00:00.000Z`), account: r.accountType ? { type: r.accountType } : null });

vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    transaction: { findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.transactions.filter((r) => matchesWhere(r as Row, args.where)).map(out)) },
    transactionShare: {
      findMany: vi.fn(async () => store.shares.map((sh) => {
        const t = store.transactions.find((r) => r.id === sh.transactionId)!;
        return { transactionId: sh.transactionId, amount: decimal(sh.amount as number), transaction: { amount: decimal(t.amount as number), categoryName: t.categoryName, isRefund: false } };
      })),
    },
    recurringTransactionShare: { findMany: vi.fn(async () => store.recShares.map((r) => ({ ...r, percent: r.percent == null ? null : decimal(r.percent as number), amount: r.amount == null ? null : decimal(r.amount as number) }))) },
    person: { findMany: vi.fn(async () => store.persons) },
    account: {
      findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.accounts.filter((a) => matchesWhere(a as Row, args.where))),
      findFirst: vi.fn(async (args: { where?: Record<string, unknown> }) => store.accounts.find((a) => matchesWhere(a as Row, args.where)) ?? null),
    },
    budget: { findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.budgets.filter((b) => matchesWhere(b as Row, args.where)).map((b) => ({ ...b, monthlyLimit: decimal(b.monthlyLimit as number) }))) },
    recurringTransaction: { findMany: vi.fn(async () => store.recurrences) },
    category: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
  },
}));
vi.mock('../transactions/credit-card-commitment.js', async (orig) => ({
  ...(await orig<object>()),
  expectedIncomeByMonth: vi.fn(async (_hh: string, months: string[]) => new Map(months.map((m) => [m, store.income.get(m) ?? 0]))),
}));
vi.mock('./cash-flow.loader.js', () => ({ recurrenceEvents: vi.fn(async () => store.events), collectCashFlowEvents: vi.fn(async () => flow.collect()) }));
vi.mock('../investments/portfolio.loader.js', () => ({
  readMarketLevels: vi.fn(async () => ({ cdiDailyPct: flow.cdi, selicDailyPct: null, ipca12mPct: null, cdiDate: flow.cdi === null ? null : '2026-11-13' })),
  readTaxRates: vi.fn(async () => [{ rule: 'IR_FIXED_INCOME', product: null, minDays: null, maxDays: null, ratePct: 20, monthlyExemptionCents: null, validFrom: '2020-01-01', validTo: null }]),
}));

const { loadPurchaseSimulation } = await import('./purchase-simulation.loader.js');
const { getDashboardOverview } = await import('./dashboard.service.js');
const { prisma } = await import('../../shared/db/prisma.js');

let seq = 0;
function tx(over: Record<string, unknown> = {}) {
  seq += 1;
  store.transactions.push({ id: `t-${seq}`, householdId: HH, type: 'EXPENSE', categoryName: 'GROCERIES', amount: -10, date: '2026-11-05', competenceMonth: null, attachmentUrl: null, accountId: 'bank', accountType: 'CHECKING', ...over });
}
const budget = (categoryName: string, monthlyLimit: number, over: Record<string, unknown> = {}) =>
  store.budgets.push({ id: `b-${categoryName}`, householdId: HH, categoryName, monthlyLimit, month: new Date(Date.UTC(2026, 0, 1)), endMonth: null, type: 'EXPENSE', ...over });
const today = new Date(Date.UTC(2026, 10, 15)); // 15/11/2026
const sim = (over: Record<string, unknown> = {}) => loadPurchaseSimulation({ householdId: HH, totalAmount: 1200, installments: 12, today, ...over } as never);
const row = (r: Awaited<ReturnType<typeof sim>>, month: string) => r.months.find((m) => m.month === month)!;

beforeEach(() => {
  vi.clearAllMocks();
  store.transactions.length = 0;
  store.budgets.length = 0;
  store.recurrences.length = 0;
  store.events.length = 0;
  store.shares.length = 0;
  store.recShares.length = 0;
  store.persons.length = 0;
  store.income = new Map();
  flow.cdi = 0.05;
  flow.collect = () => ({ currency: 'BRL', startingBalanceCents: 10_000_00, allocatedCents: 0, events: [], unassignedInvoices: [] });
  store.accounts = [
    { id: 'bank', householdId: HH, isActive: true, type: 'CHECKING', closingDay: null, dueDay: null },
    { id: 'card', householdId: HH, isActive: true, type: 'CREDIT', closingDay: 10, dueDay: 17 },
    { id: 'card-no-closing', householdId: HH, isActive: true, type: 'CREDIT', closingDay: null, dueDay: 20 }, // closes on the 13th
    { id: 'alien', householdId: 'other', isActive: true, type: 'CHECKING', closingDay: null, dueDay: null },
  ];
  seq = 0;
});

describe('loadPurchaseSimulation: the months', () => {
  it('starts in the current month and shows every installment month, crossing the year', async () => {
    const r = await sim({ installments: 4, totalAmount: 1200 });
    expect(r.months.map((m) => m.month)).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(r.firstMonth).toBe('2026-11');
    expect(r.months.map((m) => m.newInstallment)).toEqual([300, 300, 300, 300]);
  });

  it('shows the months before the first installment too, without a new installment in them', async () => {
    const r = await sim({ installments: 2, firstMonth: '2027-01' });
    expect(r.months.map((m) => [m.month, m.newInstallment])).toEqual([['2026-11', 0], ['2026-12', 0], ['2027-01', 600], ['2027-02', 600]]);
  });

  it('splits in whole cents, the extra cents in the first months, and the sum is the total', async () => {
    const r = await sim({ totalAmount: 100, installments: 3 });
    expect(r.months.map((m) => m.newInstallment)).toEqual([33.34, 33.33, 33.33]);
    expect(r.installments).toEqual([33.34, 33.33, 33.33]);
  });

  it('1x and 24x', async () => {
    const one = await sim({ totalAmount: 99.99, installments: 1 });
    expect(one.months.map((m) => m.newInstallment)).toEqual([99.99]);
    const many = await sim({ totalAmount: 1000.01, installments: 24 });
    expect(many.months).toHaveLength(24);
    expect(many.months.reduce((a, m) => a + Math.round(m.newInstallment * 100), 0)).toBe(100001);
    expect(many.months.at(-1)!.month).toBe('2028-10');
  });

  it('takes the first month from the closing day of the chosen card', async () => {
    expect((await sim({ accountId: 'card' })).firstMonth).toBe('2026-12'); // 15 >= closing day 10
    expect((await sim({ accountId: 'card-no-closing' })).firstMonth).toBe('2026-12'); // 20 - 7 = 13 <= 15
    expect((await sim({ accountId: 'bank' })).firstMonth).toBe('2026-11'); // not a card
    const early = await sim({ accountId: 'card', today: new Date(Date.UTC(2026, 10, 5)) });
    expect(early.firstMonth).toBe('2026-11'); // before the closing day
    expect((await sim({ accountId: 'card', firstMonth: '2027-02' })).firstMonth).toBe('2027-02'); // the user's choice wins
  });

  it('refuses an account of another household, a month in the past and a month too far', async () => {
    await expect(sim({ accountId: 'alien' })).rejects.toThrow();
    await expect(sim({ firstMonth: '2026-10' })).rejects.toThrow();
    await expect(sim({ firstMonth: '2029-01' })).rejects.toThrow();
  });
});

describe('loadPurchaseSimulation: what is already committed', () => {
  it('sums the posted expenses of the month by planning month and the recurrences not generated yet', async () => {
    tx({ amount: -100, date: '2026-12-03' }); // an installment already posted for December
    tx({ amount: -50.5, date: '2026-12-20', accountId: 'card', accountType: 'CREDIT' });
    tx({ amount: -40, date: '2026-11-28', competenceMonth: '2026-12' }); // November date, December in the plan
    tx({ amount: -999, date: '2026-12-05', attachmentUrl: 'invoice_pay:card:2026-11' }); // payment of the invoice: not spending
    tx({ type: 'INCOME', categoryName: 'SALARY', amount: 5000, date: '2026-12-05' }); // income is not committed spending
    store.recurrences.push({ id: 'rec-1', categoryName: 'HOUSING' }, { id: 'rec-salary', categoryName: 'SALARY' });
    store.events.push({ date: '2026-12-10', amountCents: -80000, sourceId: 'rec-1' });
    store.events.push({ date: '2026-12-10', amountCents: 300000, sourceId: 'rec-salary' }); // income event: not an expense
    const r = await sim({ installments: 2 });
    const dec = row(r, '2026-12');
    expect(dec.committedPosted).toBe(190.5);
    expect(dec.committedForecast).toBe(800);
    expect(dec.committed).toBe(990.5);
    expect(dec.newInstallment).toBe(600);
    expect(dec.total).toBe(1590.5);
  });

  it('does not count another household', async () => {
    tx({ amount: -100, date: '2026-12-03', householdId: 'other' });
    expect(row(await sim(), '2026-12').committed).toBe(0);
  });

  it('without expected income the leftover is minus the total, and the answer says no income was found', async () => {
    const r = await sim({ installments: 2 });
    expect(row(r, '2026-12').expectedIncome).toBe(0);
    expect(row(r, '2026-12').leftover).toBe(-600);
    expect(r.hasExpectedIncome).toBe(false);
  });

  it('leftover is the expected income minus the committed and the new installment', async () => {
    store.income = new Map([['2026-11', 500000], ['2026-12', 500000]]); // cents
    tx({ amount: -1000, date: '2026-12-03' });
    const r = await sim({ installments: 2 });
    expect(row(r, '2026-12')).toMatchObject({ expectedIncome: 5000, committed: 1000, newInstallment: 600, total: 1600, leftover: 3400, leftoverWithoutPurchase: 4000 });
    expect(r.hasExpectedIncome).toBe(true);
  });
});

describe('loadPurchaseSimulation: tightest month, budgets and the average', () => {
  it('names the tightest month among the ones with an installment, with and without the purchase', async () => {
    store.income = new Map([['2026-11', 500000], ['2026-12', 500000], ['2027-01', 500000]]);
    tx({ amount: -4000, date: '2026-12-03' });
    tx({ amount: -1000, date: '2027-01-03' });
    const r = await sim({ totalAmount: 1000, installments: 2 }); // 500 in Nov and Dec
    expect(r.tightest).toMatchObject({ month: '2026-12', leftover: 500, leftoverWithoutPurchase: 1000 });
  });

  it('a month before the first installment is never the tightest', async () => {
    store.income = new Map([['2026-11', 10000], ['2026-12', 500000]]);
    const r = await sim({ totalAmount: 1000, installments: 1, firstMonth: '2026-12' });
    expect(r.tightest).toMatchObject({ month: '2026-12' });
  });

  it('flags the months where the purchase breaks the general budget and the budget of the category', async () => {
    budget(GENERAL_BUDGET_CATEGORY, 2000);
    budget('ELECTRONICS', 700);
    tx({ amount: -1500, date: '2026-12-03', categoryName: 'GROCERIES' });
    tx({ amount: -300, date: '2026-12-04', categoryName: 'ELECTRONICS' });
    tx({ amount: -100, date: '2027-01-04', categoryName: 'ELECTRONICS' });
    const r = await sim({ totalAmount: 1200, installments: 3, categoryName: 'ELECTRONICS', firstMonth: '2026-12' }); // 400 per month
    // Dec: general 1800 + 400 = 2200 > 2000; category 300 + 400 = 700 = limit (not over).
    // Jan: general 100 + 400 = 500; category 100 + 400 = 500. Feb: nothing posted, 400.
    expect(r.budgetOverruns).toEqual([expect.objectContaining({ month: '2026-12', scope: 'GENERAL', limit: 2000, projected: 2200, withoutPurchase: 1800 })]);
    const r2 = await sim({ totalAmount: 1500, installments: 3, categoryName: 'ELECTRONICS', firstMonth: '2026-12' }); // 500 per month
    expect(r2.budgetOverruns).toEqual([
      expect.objectContaining({ month: '2026-12', scope: 'GENERAL', projected: 2300 }),
      expect.objectContaining({ month: '2026-12', scope: 'CATEGORY', categoryName: 'ELECTRONICS', limit: 700, projected: 800, withoutPurchase: 300 }),
    ]);
  });

  it('only judges the category budget when a category was chosen', async () => {
    budget('ELECTRONICS', 10);
    expect((await sim({ totalAmount: 1200, installments: 2 })).budgetOverruns).toEqual([]);
  });

  it('uses the budget in force in each month (it repeats, and may have ended)', async () => {
    budget(GENERAL_BUDGET_CATEGORY, 500, { endMonth: new Date(Date.UTC(2026, 11, 1)) }); // up to December
    const r = await sim({ totalAmount: 3000, installments: 3 }); // 1000 per month
    expect(r.budgetOverruns.map((o) => o.month)).toEqual(['2026-11', '2026-12']); // January has no budget any more
  });

  it('adds the forecast of the recurrences of the category to the category budget', async () => {
    budget('ELECTRONICS', 700);
    store.recurrences.push({ id: 'rec-1', categoryName: 'ELECTRONICS' });
    store.events.push({ date: '2026-12-10', amountCents: -30000, sourceId: 'rec-1' });
    const r = await sim({ totalAmount: 1000, installments: 2, categoryName: 'ELECTRONICS' }); // 500 per month
    expect(r.budgetOverruns).toEqual([expect.objectContaining({ month: '2026-12', scope: 'CATEGORY', limit: 700, projected: 800, withoutPurchase: 300 })]);
  });

  it('averages the expenses of the 6 months before the current one, by planning month, without invoice payments', async () => {
    for (const [d, v] of [['2026-05-10', 600], ['2026-06-10', 600], ['2026-07-10', 600], ['2026-08-10', 600], ['2026-09-10', 600], ['2026-10-10', 1200]] as const) tx({ amount: -v, date: d });
    tx({ amount: -5000, date: '2026-10-12', attachmentUrl: 'invoice_pay:card:2026-10' });
    tx({ amount: -9999, date: '2026-04-30' }); // before the window
    tx({ amount: -9999, date: '2026-11-02' }); // the current month is not in the average
    const r = await sim();
    expect(r.averageExpense).toEqual({ months: 6, amount: 700 });
  });

  it('the Pix paid to a person to settle a debt is not in the average: the bill it pays already counted (P44 L3)', async () => {
    for (const d of ['2026-05-10', '2026-06-10', '2026-07-10', '2026-08-10', '2026-09-10', '2026-10-10']) tx({ amount: -600, date: d });
    tx({ amount: -600, date: '2026-10-12', settlement: { id: 's1' } });
    const r = await sim();
    expect(r.averageExpense).toEqual({ months: 6, amount: 600 });
  });
});

describe('loadPurchaseSimulation: read only, and the same figures as the dashboard', () => {
  it('only reads: the fake database has no write method, and nothing was stored', async () => {
    tx({ amount: -100, date: '2026-12-03' });
    const before = JSON.stringify(store.transactions);
    await sim();
    expect(JSON.stringify(store.transactions)).toBe(before);
    for (const model of Object.values(prisma as unknown as Record<string, Record<string, unknown>>)) {
      for (const method of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']) expect(model[method]).toBeUndefined();
    }
  });

  it('shows the same spent figures as the dashboard in the months they have in common', async () => {
    tx({ amount: -100 });
    tx({ amount: -250.5, accountId: 'card', accountType: 'CREDIT', date: '2026-11-12' });
    tx({ amount: -40, categoryName: 'FOOD', date: '2026-10-28', competenceMonth: '2026-11', accountId: 'card', accountType: 'CREDIT' });
    tx({ amount: -5000, categoryName: 'OTHER_EXPENSES', attachmentUrl: 'invoice_pay:card:2026-11' });
    tx({ amount: -75, date: '2026-12-02' });
    tx({ amount: -30, date: '2026-12-03', categoryName: 'FOOD', accountId: 'card', accountType: 'CREDIT' });
    tx({ amount: 3000, type: 'INCOME', categoryName: 'SALARY', date: '2026-11-05' });
    const r = await sim({ installments: 2 });
    for (const month of ['2026-11', '2026-12']) {
      const o = await getDashboardOverview({ householdId: HH, month });
      expect(row(r, month).committedPosted).toBe(o.summary.totalExpense);
      expect(row(r, month).postedByCategory).toEqual(Object.fromEntries(o.categoryBreakdown.filter((c) => c.expense > 0).map((c) => [c.name, c.expense])));
    }
    expect(row(r, '2026-11').committedPosted).toBe(390.5);
  });
});

describe('loadPurchaseSimulation: only my share counts, like the budgets', () => {
  it('a purchase I will split counts only my part in the new installment, the total, the leftover and the budgets', async () => {
    budget(GENERAL_BUDGET_CATEGORY, 2000, { measure: 'OWN_SHARE' });
    store.income.set('2026-12', 300000); // cents
    tx({ amount: -1800, date: '2026-12-03', categoryName: 'GROCERIES' });
    const whole = await sim({ totalAmount: 400, installments: 1, firstMonth: '2026-12' });
    expect(whole.budgetOverruns).toEqual([expect.objectContaining({ month: '2026-12', scope: 'GENERAL', projected: 2200 })]);
    const half = await sim({ totalAmount: 400, installments: 1, firstMonth: '2026-12', ownSharePercent: 50 });
    expect(row(half, '2026-12')).toMatchObject({ newInstallment: 200, total: 2000, leftover: 1000, leftoverWithoutPurchase: 1200 });
    expect(half.installments).toEqual([400]); // the purchase itself is still 400 on the card
    expect(half.ownSharePercent).toBe(50);
    expect(half.budgetOverruns).toEqual([]); // 1800 + 200 = 2000, the limit
  });

  it('my part of each installment is rounded to the cent and never more than the installment', async () => {
    const r = await sim({ totalAmount: 100, installments: 3, firstMonth: '2026-12', ownSharePercent: 33.33 });
    const mine = ['2026-12', '2027-01', '2027-02'].map((m) => row(r, m).newInstallment);
    expect(mine).toEqual([11.11, 11.11, 11.11]); // 33,34 x 33,33% = 11,11; 33,33 x 33,33% = 11,11
    expect(r.installments).toEqual([33.34, 33.33, 33.33]);
  });

  it('an OWN_SHARE budget leaves out what others owe on posted expenses and on the default split of the recurrences', async () => {
    budget('HOUSING', 1200, { measure: 'OWN_SHARE' });
    tx({ id: 'split-1', amount: -1000, date: '2026-12-02', categoryName: 'HOUSING' });
    store.shares.push({ transactionId: 'split-1', amount: 500 });
    store.recurrences.push({ id: 'rec-1', categoryName: 'HOUSING' });
    store.events.push({ date: '2026-12-10', amountCents: -60000, sourceId: 'rec-1' });
    store.recShares.push({ recurringTransactionId: 'rec-1', personId: 'p-1', percent: 50, amount: null });
    store.persons.push({ id: 'p-1' });
    // Mine: 500 posted + 300 of the bill + 300 of the purchase = 1100 <= 1200
    const r = await sim({ totalAmount: 300, installments: 1, firstMonth: '2026-12', categoryName: 'HOUSING' });
    expect(r.budgetOverruns).toEqual([]);
    expect(row(r, '2026-12').committed).toBe(1600); // the table still shows what leaves the accounts
  });

  it('a WHOLE budget keeps counting everything, and the share of a person no longer active stays with me', async () => {
    budget('HOUSING', 1200);
    tx({ id: 'split-1', amount: -1000, date: '2026-12-02', categoryName: 'HOUSING' });
    store.shares.push({ transactionId: 'split-1', amount: 500 });
    const r = await sim({ totalAmount: 300, installments: 1, firstMonth: '2026-12', categoryName: 'HOUSING' });
    expect(r.budgetOverruns).toEqual([expect.objectContaining({ scope: 'CATEGORY', projected: 1300, withoutPurchase: 1000 })]);

    store.budgets.length = 0;
    budget('HOUSING', 1200, { measure: 'OWN_SHARE' });
    store.recurrences.push({ id: 'rec-1', categoryName: 'HOUSING' });
    store.events.push({ date: '2026-12-10', amountCents: -60000, sourceId: 'rec-1' });
    store.recShares.push({ recurringTransactionId: 'rec-1', personId: 'p-gone', percent: 50, amount: null }); // not in persons
    // Mine: 500 + 600 (the whole bill: the person left) + 300 = 1400 > 1200
    const r2 = await sim({ totalAmount: 300, installments: 1, firstMonth: '2026-12', categoryName: 'HOUSING' });
    expect(r2.budgetOverruns).toEqual([expect.objectContaining({ scope: 'CATEGORY', projected: 1400, withoutPurchase: 1100 })]);
  });
});

describe('loadPurchaseSimulation: at once or in installments', () => {
  const offer = (over: Record<string, unknown> = {}) => sim({ totalAmount: 1000, installments: 10, cashPrice: 900, ...over });

  it('without a price at once there is no comparison and the account is not read', async () => {
    expect((await sim()).comparison).toBeNull();
    const { collectCashFlowEvents } = await import('./cash-flow.loader.js');
    expect(collectCashFlowEvents).not.toHaveBeenCalled();
  });

  it('10x of 100 against 900: at once, even with the yield of the CDI net of tax', async () => {
    const r = await offer();
    expect(r.comparison).toMatchObject({ recommended: 'CASH', cash: { price: 900, fits: true }, yield: { cdiPercent: 100, cdiDate: '2026-11-13' } });
    // 0.05% a business day is about 1.1% a month, 0.87% after the 20% of tax
    expect(r.comparison!.yield.monthlyPct).toBeGreaterThan(0.8);
    expect(r.comparison!.yield.monthlyPct).toBeLessThan(0.95);
    expect(r.comparison!.savings).toBeGreaterThan(50);
    expect(r.comparison!.savings).toBeLessThan(60);
  });

  it('10x of 100 against 1.000: installments', async () => {
    expect((await offer({ cashPrice: 1000 })).comparison).toMatchObject({ cheaper: 'INSTALLMENTS', recommended: 'INSTALLMENTS' });
  });

  it('a higher % of the CDI is worth more; no CDI stored counts no yield and says so', async () => {
    const base = (await offer()).comparison!;
    const more = (await offer({ yieldCdiPercent: 200 })).comparison!;
    expect(more.savings).toBeLessThan(base.savings);
    flow.cdi = null;
    expect((await offer()).comparison).toMatchObject({ savings: 100, yield: { monthlyPct: null, cdiDate: null } });
  });

  it('on a card the first installment is due with the invoice; without one, a month from today', async () => {
    expect((await offer({ accountId: 'card' })).comparison!.installments.firstDueDate).toBe('2026-12-17');
    const loose = await offer();
    expect(loose.comparison!.installments.firstDueDate).toBe('2026-12-15');
    expect(loose.firstMonth).toBe('2026-12');
  });

  it('the down payment is spending of the current month', async () => {
    const r = await offer({ downPayment: 200 });
    expect(row(r, '2026-11').newInstallment).toBe(200);
    expect(row(r, '2026-12').newInstallment).toBe(100);
    expect(r.comparison!.installments.total).toBe(1200);
  });

  it('accounts that cannot be added up (other currencies) leave the money unknown; another error is not hidden', async () => {
    const { CodedError } = await import('../../shared/errors/index.js');
    flow.collect = () => { throw new CodedError('CASH_FLOW_CURRENCIES_DIFFER', 'x'); };
    expect((await offer()).comparison!.cash.fits).toBeNull();
    flow.collect = () => { throw new Error('database down'); };
    await expect(offer()).rejects.toThrow('database down');
  });

  it('everyday spending: the average of my part of what the cash flow does not know, on the account or the card', async () => {
    tx({ amount: -600, date: '2026-08-10' }); // the first month with expenses: 3 months (Aug, Sep, Oct)
    tx({ id: 'half', amount: -400, date: '2026-09-10', accountId: 'card', accountType: 'CREDIT' });
    store.shares.push({ transactionId: 'half', amount: 100 }); // 300 mine
    tx({ type: 'INCOME', isRefund: true, amount: 60, date: '2026-10-08' }); // a refund gives it back
    // None of these is everyday spending: the cash flow already has them, or they leave no account of mine
    tx({ amount: -1000, date: '2026-10-05', recurringTransactionId: 'rec-1' });
    tx({ id: 'tv', amount: -200, date: '2026-10-05', installmentId: 'i-1', totalInstallments: 10 });
    tx({ type: 'INCOME', isRefund: true, amount: 200, date: '2026-10-09', refundOfTransactionId: 'tv' });
    tx({ amount: -200, date: '2026-10-05', totalInstallments: 10 }); // imported without the id of the series
    tx({ amount: -5000, date: '2026-10-12', attachmentUrl: 'invoice_pay:card:2026-10' });
    tx({ amount: -77, date: '2026-10-12', accountId: null, accountType: null }); // paid by another person
    tx({ amount: -9999, date: '2026-11-02' }); // the current month is not over
    const r = await offer();
    expect(r.comparison!.everyday).toEqual({ monthly: 280, months: 3 }); // (600 + 300 - 60) / 3
  });

  it('the everyday spending decides what fits; with no past expenses it says there is no average', async () => {
    flow.collect = () => ({ currency: 'BRL', startingBalanceCents: 1500_00, allocatedCents: 0, events: [], unassignedInvoices: [] });
    const none = await offer();
    expect(none.comparison).toMatchObject({ everyday: { monthly: 0, months: 0 }, cash: { fits: true } });
    tx({ amount: -400, date: '2026-10-10' });
    expect((await offer()).comparison).toMatchObject({ everyday: { monthly: 400, months: 1 }, cash: { fits: false }, installments: { fits: false } });
  });

  it('no cash account at all: the money is unknown too', async () => {
    flow.collect = () => ({ currency: null, startingBalanceCents: 0, allocatedCents: 0, events: [], unassignedInvoices: [] });
    expect((await offer()).comparison!.cash.fits).toBeNull();
  });
});

describe('loadPurchaseSimulation: what is left in the ceilings, both ways', () => {
  it('at once counts whole in the current month; in installments, the month with the least left; only my part of a split purchase', async () => {
    budget('ELECTRONICS', 1000, { measure: 'OWN_SHARE' });
    budget(GENERAL_BUDGET_CATEGORY, 3000, { measure: 'OWN_SHARE' });
    tx({ id: 'pix', amount: -200, date: '2026-11-03', categoryName: 'ELECTRONICS' });
    store.shares.push({ transactionId: 'pix', amount: 100 }); // 100 mine
    tx({ amount: -300, date: '2027-01-03', categoryName: 'ELECTRONICS', accountId: 'card', accountType: 'CREDIT' });
    const r = await sim({ totalAmount: 1000, installments: 10, cashPrice: 900, categoryName: 'ELECTRONICS', ownSharePercent: 50 });
    expect(r.ceilings).toEqual([
      { scope: 'CATEGORY', categoryName: 'ELECTRONICS', cash: { month: '2026-11', limit: 1000, projected: 550, left: 450 }, installments: { month: '2027-01', limit: 1000, projected: 350, left: 650 } },
      { scope: 'GENERAL', categoryName: GENERAL_BUDGET_CATEGORY, cash: { month: '2026-11', limit: 3000, projected: 550, left: 2450 }, installments: { month: '2027-01', limit: 3000, projected: 350, left: 2650 } },
    ]);
  });

  it('a purchase that breaks the ceiling leaves a negative amount; without a price at once only the installments show', async () => {
    budget(GENERAL_BUDGET_CATEGORY, 80);
    const r = await sim({ totalAmount: 200, installments: 2 });
    expect(r.ceilings).toEqual([{ scope: 'GENERAL', categoryName: GENERAL_BUDGET_CATEGORY, cash: null, installments: { month: '2026-11', limit: 80, projected: 100, left: -20 } }]);
  });

  it('a refund gives the money back to the ceiling, like the Gastos screen', async () => {
    budget('ELECTRONICS', 1000);
    tx({ amount: -400, date: '2026-11-03', categoryName: 'ELECTRONICS' });
    tx({ type: 'INCOME', isRefund: true, amount: 150, date: '2026-11-08', categoryName: 'ELECTRONICS' });
    const r = await sim({ totalAmount: 100, installments: 1, categoryName: 'ELECTRONICS' });
    expect(r.ceilings[0]!.installments).toMatchObject({ projected: 350, left: 650 }); // 400 - 150 + 100
    expect(row(r, '2026-11').committedPosted).toBe((await getDashboardOverview({ householdId: HH, month: '2026-11' })).summary.totalExpense);
  });
});
