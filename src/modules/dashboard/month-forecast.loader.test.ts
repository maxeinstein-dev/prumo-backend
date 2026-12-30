import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  account: { findMany: vi.fn() },
  transaction: { findMany: vi.fn() },
  recurringTransaction: { findMany: vi.fn() },
  category: { findMany: vi.fn() },
  employment: { findMany: vi.fn() },
  savingsGoal: { findMany: vi.fn() },
  investmentPosition: { findMany: vi.fn() }, openFinanceSavings: { findMany: async () => [] },
  savingsGoalContribution: { findMany: vi.fn() },
}));
const invoice = vi.hoisted(() => ({ calculate: vi.fn() }));

vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../transactions/transactions.service.js', () => ({ calculateCreditCardInvoice: invoice.calculate }));

import { computeMonthlyPayroll } from '../payroll/payroll-calc.js';
import { computeThirteenth } from '../payroll/payroll-thirteenth.js';
import { loadCashFlow } from './cash-flow.loader.js';
import { loadCashSummaryByMonth } from './dashboard.service.js';
import { loadMonthForecast } from './month-forecast.loader.js';

// P45 L3. Invented data only. Today is 2026-11-10, so the 90 days of the cash flow reach 2027-02-08.
const TODAY = new Date(Date.UTC(2026, 10, 10));
const utc = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));
const dec = (n: number) => ({ toNumber: () => n });
const cents = (n: number) => Math.round(n * 100);

const HH = '00000000-0000-4000-8000-0000000000f0';
const CHK = '00000000-0000-4000-8000-000000000001';
const CARD = '00000000-0000-4000-8000-0000000000c1';
const SAL = '00000000-0000-4000-8000-0000000000a1';
const RENT = '00000000-0000-4000-8000-0000000000a2';
const ON_CARD = '00000000-0000-4000-8000-0000000000a3';
const INTERNET = '00000000-0000-4000-8000-0000000000a4';
const EMP = '00000000-0000-4000-8000-0000000000e1';
const PERSON = '00000000-0000-4000-8000-0000000000b1';

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  householdId: HH,
  name: id === CHK ? 'Checking' : 'Cartao Teste',
  type: id === CARD ? 'CREDIT' : 'CHECKING',
  balance: dec(2000),
  currency: 'BRL',
  isActive: true,
  linkedAccountId: id === CARD ? CHK : null,
  ...over,
});

const recurrence = (over: Record<string, unknown>) => ({
  householdId: HH,
  accountId: CHK,
  frequency: 'MONTHLY',
  startDate: utc('2025-01-05'),
  endDate: null,
  isActive: true,
  followLastAmount: false,
  competenceOffsetMonths: null,
  forecastStrategy: 'FIXED',
  forecastWindow: null,
  dailyRate: null,
  safetyBusinessDays: 0,
  nonWorkingDays: [],
  optionalHolidays: [],
  paidByPersonId: null,
  ...over,
});

const mealItem = (over: Record<string, unknown> = {}) => ({
  id: 'item-meal',
  name: 'Meal voucher',
  kind: 'EARNING',
  inInssBase: false,
  inIrrfBase: false,
  inFgtsBase: false,
  calcMode: 'PER_BUSINESS_DAY',
  marginDays: 0,
  payDay: 25,
  referenceMonthOffset: 1,
  accountId: null,
  isAvailableCash: true,
  recurringTransactionId: null,
  recurringTransaction: null,
  values: [{ id: 'v1', amount: dec(14), startDate: utc('2026-01-01') }],
  ...over,
});

const employment = (over: Record<string, unknown> = {}) => ({
  id: EMP,
  householdId: HH,
  regime: 'CLT',
  employer: 'Acme',
  admissionDate: utc('2025-01-10'),
  endDate: null,
  dependents: 0,
  payDay: 5,
  accountId: CHK,
  recurringTransactionId: SAL,
  recurringTransaction: { id: SAL, accountId: CHK, isActive: true },
  bracketMethod: 'DEDUCTION',
  rounding: 'TRUNCATE',
  thirteenthFirstMonth: 6,
  thirteenthFirstDay: 30,
  thirteenthSecondMonth: 12,
  thirteenthSecondDay: 20,
  holidayUf: 'SE',
  holidayCity: 'Aracaju',
  optionalHolidaysOff: true,
  isActive: true,
  createdAt: utc('2025-01-10'),
  salaries: [{ id: 's1', amount: dec(4000), startDate: utc('2025-01-10') }],
  items: [mealItem()],
  vacations: [] as unknown[],
  fgtsBalances: [] as unknown[],
  fgtsWithdrawals: [] as unknown[],
  fgtsModes: [] as unknown[],
  ...over,
});

const goal = { id: 'g1', householdId: HH, accountId: CHK, name: 'Emergency', kind: 'RESERVE', targetAmount: dec(60000), currentAmount: dec(1000), monthlyContribution: dec(500), contributionDay: 15, dueMonth: null };

const postedRow = (over: Record<string, unknown>) => ({
  id: 'p',
  type: 'EXPENSE',
  amount: dec(10),
  date: utc('2026-11-03'),
  accountId: CHK,
  account: { type: 'CHECKING' },
  isRefund: false,
  settlement: null,
  ...over,
});

const closed = (month: string, statementTotal: number, over: Record<string, unknown> = {}) => ({
  statementTotal,
  outstandingFromPrevious: 0,
  currentPayments: 0,
  state: 'closed',
  dueDate: `${month}-15`,
  forecast: { applicable: false, total: 0 },
  ...over,
});

interface Setup {
  recurrences?: Array<Record<string, unknown>>;
  employments?: unknown[];
  pending?: unknown[];
  payerPending?: unknown[];
  posted?: unknown[];
  invoices?: Record<string, unknown>;
  goals?: unknown[];
}

function setup(s: Setup = {}) {
  const rows = s.recurrences ?? [
    recurrence({ id: SAL, categoryName: 'SALARY', amount: dec(3000), description: 'Salary', nextRunAt: utc('2026-12-05') }),
    recurrence({ id: RENT, categoryName: 'HOUSING', amount: dec(1000), description: 'Rent', startDate: utc('2025-01-12'), nextRunAt: utc('2026-11-12') }),
  ];
  db.account.findMany.mockResolvedValue([account(CHK), account(CARD)]);
  // honours the account and payer filters of the loader, as the database does
  db.recurringTransaction.findMany.mockImplementation(async (args: { where: { accountId: { in: string[] }; paidByPersonId?: null | { not: null } } }) =>
    rows
      .filter((r) => args.where.accountId.in.includes(r.accountId as string))
      .filter((r) => (args.where.paidByPersonId === null ? r.paidByPersonId == null : args.where.paidByPersonId ? r.paidByPersonId != null : true)),
  );
  db.category.findMany.mockResolvedValue([]);
  db.employment.findMany.mockResolvedValue(s.employments ?? [employment()]);
  db.investmentPosition.findMany.mockResolvedValue([]);
  db.savingsGoal.findMany.mockResolvedValue(s.goals ?? [goal]);
  db.savingsGoalContribution.findMany.mockResolvedValue([]);
  db.transaction.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) => {
    const w = args.where;
    if (w.paid === false && w.paidByPersonId) return s.payerPending ?? [];
    if (w.paid === false) return s.pending ?? [];
    if (w.account) return s.posted ?? []; // the cash summary rows
    return [];
  });
  invoice.calculate.mockImplementation(async (cardId: string, month: string) => ({
    data: (s.invoices ?? {})[`${cardId}:${month}`] ?? closed(month, 0),
  }));
}

const forecast = (over: { from?: string; months?: number } = {}) => loadMonthForecast({ householdId: HH, from: over.from ?? '2026-11', months: over.months ?? 3, today: TODAY });
const month = (out: Awaited<ReturnType<typeof forecast>>, key: string) => out.months.find((m) => m.month === key)!;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('loadMonthForecast: receive, pay and save of a month', () => {
  const invoices = { [`${CARD}:2026-12`]: closed('2026-12', 300, { state: 'open', forecast: { applicable: true, total: 250 } }) };
  const salaryNet = computeMonthlyPayroll({ date: '2026-12-05', grossCents: 400000, workedDays: 30 }).netCents;
  const thirteenth = computeThirteenth({ year: 2026, grossCents: 400000, avos: 12 }).second.netCents;

  it('December: salary and meal voucher on separate lines, 13th, rent and invoice (posted and projected parts), reserve apart', async () => {
    setup({ invoices });
    const dec26 = month(await forecast(), '2026-12');
    expect(dec26.receive.lines.map((l) => [l.kind, cents(l.amount)])).toEqual([
      ['salary', salaryNet], // 2026-12-05
      ['thirteenth', thirteenth], // 2026-12-20
      ['benefit', 28000], // 2026-12-25: 20 business days x 14
    ]);
    expect(cents(dec26.receive.total)).toBe(salaryNet + thirteenth + 28000);
    expect(dec26.pay.lines.map((l) => [l.kind, l.amount])).toEqual([
      ['recurrence', 1000],
      ['invoice', 550], // 300 posted + 250 forecast of the open invoice, on its due date
    ]);
    expect(dec26.pay.total).toBe(1550);
    expect(dec26.save.total).toBe(500);
    expect(cents(dec26.leftover)).toBe(salaryNet + thirteenth + 28000 - 155000);
    expect(cents(dec26.afterSaving)).toBe(cents(dec26.leftover) - 50000);
  });

  it('the recurrence of a card is inside its invoice: it is not summed again', async () => {
    setup({
      invoices,
      recurrences: [
        recurrence({ id: RENT, categoryName: 'HOUSING', amount: dec(1000), description: 'Rent', startDate: utc('2025-01-12'), nextRunAt: utc('2026-11-12') }),
        recurrence({ id: ON_CARD, accountId: CARD, categoryName: 'LEISURE', amount: dec(500), description: 'Streaming', nextRunAt: utc('2026-12-08') }),
      ],
      employments: [],
    });
    expect(month(await forecast(), '2026-12').pay.total).toBe(1550);
  });

  it('a benefit that is not available cash is listed and left out of the total', async () => {
    setup({ employments: [employment({ items: [mealItem({ isAvailableCash: false })] })], invoices });
    const dec26 = month(await forecast(), '2026-12');
    expect(dec26.receive.lines.find((l) => l.kind === 'benefit')).toMatchObject({ amount: 280, inTotal: false });
    expect(cents(dec26.receive.total)).toBe(salaryNet + thirteenth);
  });

  it('a recurrence that ended before the month is gone', async () => {
    setup({
      recurrences: [recurrence({ id: RENT, categoryName: 'HOUSING', amount: dec(1000), description: 'Rent', startDate: utc('2025-01-12'), endDate: utc('2026-12-31'), nextRunAt: utc('2026-11-12') })],
      employments: [],
    });
    const out = await forecast({ months: 3 });
    expect(out.months.map((m) => m.pay.total)).toEqual([1000, 1000, 0]);
  });

  it('the month after a vacation brings the salary reduced by the vacation days', async () => {
    const vacation = { id: 'v1', startDate: utc('2027-01-11'), month: null, days: 10, sellDays: 0, items: [] };
    setup({ employments: [employment({ vacations: [vacation] })] });
    const out = await forecast({ from: '2026-12', months: 3 });
    const salary = (key: string) => month(out, key).receive.lines.find((l) => l.kind === 'salary')!.amount;
    expect(salary('2027-02')).toBeLessThan(salary('2026-12'));
    expect(month(out, '2027-01').receive.lines.some((l) => l.kind === 'vacation')).toBe(true);
  });

  it('reaches twelve months and each month is its own', async () => {
    setup({ employments: [] });
    const out = await forecast({ from: '2026-11', months: 12 });
    expect(out.months).toHaveLength(12);
    expect(out.months[11]!.month).toBe('2027-10');
    expect(out.months[5]!.pay.total).toBe(1000); // April 2027
  });
});

describe('loadMonthForecast: expense paid by another person (P44)', () => {
  it('the recurrence with a payer and the pending entry without account are listed apart, outside pay', async () => {
    setup({
      employments: [],
      recurrences: [
        recurrence({ id: RENT, categoryName: 'HOUSING', amount: dec(1000), description: 'Rent', startDate: utc('2025-01-12'), nextRunAt: utc('2026-11-12') }),
        recurrence({ id: INTERNET, categoryName: 'UTILITIES', amount: dec(60), description: 'Internet', paidByPersonId: PERSON, nextRunAt: utc('2026-12-12') }),
      ],
      payerPending: [{ id: 'tx-w', accountId: null, type: 'EXPENSE', amount: dec(45), description: 'Water', categoryName: 'UTILITIES', date: utc('2026-12-18'), paidByPersonId: PERSON }],
    });
    const dec26 = month(await forecast(), '2026-12');
    expect(dec26.pay.total).toBe(1000);
    expect(dec26.paidByOthers.lines.map((l) => [l.description, l.amount])).toEqual([
      ['Internet', 60],
      ['Water', 45],
    ]);
    expect(dec26.paidByOthers.total).toBe(105);
    expect(dec26.leftover).toBe(-1000);
  });
});

describe('loadMonthForecast: one account, the same one of the cash flow and of the Início', () => {
  const invoices = {
    [`${CARD}:2026-11`]: closed('2026-11', 200),
    [`${CARD}:2026-12`]: closed('2026-12', 300, { state: 'open', forecast: { applicable: true, total: 250 } }),
  };
  const withPending = () =>
    setup({
      invoices,
      pending: [{ id: 'tx-1', accountId: CHK, type: 'EXPENSE', amount: dec(150), description: 'Dentist', categoryName: 'HEALTH', date: utc('2026-12-20'), attachmentUrl: null }],
      posted: [
        postedRow({ id: 'a', type: 'INCOME', amount: dec(3000), date: utc('2026-11-05') }), // the November salary, already in
        postedRow({ id: 'b', amount: dec(80), date: utc('2026-11-03') }),
        postedRow({ id: 'c', amount: dec(150), date: utc('2026-12-20') }), // the pending dentist, dated in December
      ],
    });

  it('for a month inside 90 days, receive - pay - save is the sum of the cash flow days of that month', async () => {
    withPending();
    const flow = await loadCashFlow({ householdId: HH, days: 90, today: TODAY });
    const out = await forecast({ from: '2026-12', months: 2 });
    for (const m of out.months) {
      // the cash flow moves an overdue event to today; nothing is overdue here, so the days of the month are its events
      const sum = flow.days.filter((d) => d.date.slice(0, 7) === m.month).flatMap((d) => d.events).reduce((s, e) => s + cents(e.amount), 0);
      expect(cents(m.leftover) - cents(m.save.total)).toBe(sum);
      expect(cents(m.afterSaving)).toBe(sum);
    }
    expect(month(out, '2026-12').pay.total).toBe(1700); // rent 1000 + invoice 550 + dentist 150 (posted)
  });

  it('for the current month, receive - pay is the "Sobra do mês" of the Início: posted summary + recurrence, payroll and invoice events', async () => {
    withPending();
    const flow = await loadCashFlow({ householdId: HH, days: 90, today: TODAY });
    const summary = (await loadCashSummaryByMonth(HH, ['2026-11'])).get('2026-11')!;
    const FORECAST_SOURCES = new Set(['recurrence', 'payroll', 'invoice']); // homeMobile.ts
    const added = flow.days
      .filter((d) => d.date.slice(0, 7) === '2026-11')
      .flatMap((d) => d.events)
      .filter((e) => FORECAST_SOURCES.has(e.source) || (e.source === 'pending' && e.overdue && (e.originalDate ?? '').slice(0, 7) < '2026-11'))
      .reduce((s, e) => s + cents(e.amount), 0);
    const inicio = cents(summary.income) - cents(summary.expense) + added;
    const nov = month(await forecast({ from: '2026-11', months: 1 }), '2026-11');
    expect(cents(nov.leftover)).toBe(inicio);
    expect(inicio).toBe(292000 - 100000 - 20000 + 30800); // 3000 - 80 posted, - rent - invoice + 22 days of meal voucher
  });
});

describe('loadMonthForecast: settlements with people are cash that moved (decision of 14/12/2026)', () => {
  const SETTLED = { id: 'st' };
  const posted = () => [
    postedRow({ id: 'a', type: 'INCOME', amount: dec(3000), date: utc('2026-11-05') }),
    postedRow({ id: 'b', amount: dec(80), date: utc('2026-11-03') }),
    postedRow({ id: 'r', type: 'INCOME', isRefund: true, amount: dec(20), date: utc('2026-11-04') }), // refund in a cash account: reduces the expense
    postedRow({ id: 's1', type: 'INCOME', amount: dec(700), date: utc('2026-11-06'), settlement: SETTLED }), // a person paid me back
    postedRow({ id: 's2', type: 'INCOME', amount: dec(50.5), date: utc('2026-11-07'), settlement: SETTLED }),
    postedRow({ id: 's3', amount: dec(120), date: utc('2026-11-08'), settlement: SETTLED }), // I paid a person
    postedRow({ id: 'tr', type: 'TRANSFER', amount: dec(999), date: utc('2026-11-09') }), // between own accounts: never
  ];

  it('the posted lines hold the settlements apart: received in "receive", paid in "pay"', async () => {
    setup({ employments: [], recurrences: [], goals: [], posted: posted() });
    const nov = month(await forecast({ from: '2026-11', months: 1 }), '2026-11');
    expect(nov.receive.lines.map((l) => [l.kind, cents(l.amount)])).toEqual([
      ['posted', 300000],
      ['settlement', 75050],
    ]);
    expect(nov.pay.lines.map((l) => [l.kind, cents(l.amount)])).toEqual([
      ['posted', 6000], // 80 expense - 20 refund
      ['settlement', 12000],
    ]);
    expect(cents(nov.leftover)).toBe(300000 + 75050 - 6000 - 12000);
  });

  it('the Início summary of the same month does not change: a settlement is neither income nor expense there', async () => {
    setup({ employments: [], recurrences: [], goals: [], posted: posted() });
    const summary = (await loadCashSummaryByMonth(HH, ['2026-11'])).get('2026-11')!;
    expect(summary).toEqual({ income: 3000, expense: 60 });
    expect((month(await forecast({ from: '2026-11', months: 1 }), '2026-11')).posted).toEqual({ income: 3000, expense: 60 });
  });

  it('a pending settlement dated in the month is counted once (the pending event of the month stays inside the posted rows)', async () => {
    const pending = { id: 'tx-p', accountId: CHK, type: 'INCOME', amount: dec(90), description: 'Acerto', categoryName: 'OTHER_INCOME', date: utc('2026-12-20'), attachmentUrl: null };
    setup({ employments: [], recurrences: [], goals: [], pending: [pending], posted: [postedRow({ id: 'sp', type: 'INCOME', amount: dec(90), date: utc('2026-12-20'), settlement: SETTLED })] });
    const dec26 = month(await forecast({ from: '2026-12', months: 1 }), '2026-12');
    expect(dec26.receive.lines.map((l) => [l.kind, l.amount])).toEqual([['settlement', 90]]);
  });
});

