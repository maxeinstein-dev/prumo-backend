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

import { collectCashFlowEvents, loadCashFlow } from './cash-flow.loader.js';

// P45 L2. Invented data only. Today is 2026-11-10. One household with every source of events: a pending entry, an
// expense recurrence, a salary recurrence fed by an employment (13th included), a card invoice and a savings goal.
const TODAY = new Date(Date.UTC(2026, 10, 10));
const utc = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));
const dec = (n: number) => ({ toNumber: () => n });

const HH = '00000000-0000-4000-8000-0000000000f0';
const CHK = '00000000-0000-4000-8000-000000000001';
const CARD = '00000000-0000-4000-8000-0000000000a1';
const SAL = '00000000-0000-4000-8000-0000000000a2';
const RENT = '00000000-0000-4000-8000-0000000000a3';
const EMP = '00000000-0000-4000-8000-0000000000e1';

const account = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  householdId: HH,
  name: id === CHK ? 'Checking' : 'Card Teste',
  type: 'CHECKING',
  balance: dec(2000),
  currency: 'BRL',
  isActive: true,
  linkedAccountId: null,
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
  ...over,
});

const employment = {
  id: EMP,
  householdId: HH,
  regime: 'CLT',
  employer: 'Acme',
  admissionDate: utc('2025-01-10'),
  endDate: null,
  dependents: 0,
  payDay: 5,
  accountId: null,
  recurringTransactionId: SAL,
  bracketMethod: 'DEDUCTION',
  rounding: 'TRUNCATE',
  thirteenthFirstMonth: 6,
  thirteenthFirstDay: 30,
  thirteenthSecondMonth: 12,
  thirteenthSecondDay: 20,
  isActive: true,
  createdAt: utc('2025-01-10'),
  salaries: [{ id: 's1', amount: dec(4000), startDate: utc('2025-01-10') }],
  items: [],
  vacations: [],
  fgtsBalances: [],
  fgtsWithdrawals: [],
  fgtsModes: [],
  recurringTransaction: { id: SAL, accountId: CHK, isActive: true },
};

const goal = {
  id: 'g1',
  householdId: HH,
  accountId: CHK,
  name: 'Emergency',
  kind: 'RESERVE',
  targetAmount: dec(6000),
  currentAmount: dec(1000),
  monthlyContribution: dec(500),
  contributionDay: 15,
  dueMonth: null,
};

function setup() {
  db.account.findMany.mockResolvedValue([account(CHK), account(CARD, { type: 'CREDIT', linkedAccountId: CHK })]);
  db.recurringTransaction.findMany.mockResolvedValue([
    recurrence({ id: SAL, categoryName: 'SALARY', amount: dec(3000), description: 'Salary', nextRunAt: utc('2026-12-05') }),
    recurrence({ id: RENT, categoryName: 'HOUSING', amount: dec(1000), description: 'Rent', nextRunAt: utc('2026-11-12') }),
  ]);
  db.category.findMany.mockResolvedValue([]);
  db.employment.findMany.mockResolvedValue([employment]);
  db.investmentPosition.findMany.mockResolvedValue([]);
  db.savingsGoal.findMany.mockResolvedValue([goal]);
  db.savingsGoalContribution.findMany.mockResolvedValue([]);
  db.transaction.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) => {
    if (args.where.paid === false) {
      return [{ id: 'tx-1', accountId: CHK, type: 'EXPENSE', amount: dec(150), description: 'Dentist', categoryName: 'HEALTH', date: utc('2026-11-20'), attachmentUrl: null }];
    }
    return [];
  });
  invoice.calculate.mockImplementation(async (_cardId: string, month: string) => ({
    data: {
      statementTotal: month === '2026-11' ? 300 : 0,
      outstandingFromPrevious: 0,
      currentPayments: 0,
      state: 'closed',
      dueDate: `${month}-18`,
      forecast: { applicable: false, total: 0 },
    },
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  setup();
});

describe('P45 L2: the cash flow keeps its result after the extraction of the event collection', () => {
  it('characterization: the whole projection of a household with every source of events does not change', async () => {
    const out = await loadCashFlow({ householdId: HH, days: 60, today: TODAY });
    const sources = new Set(out.days.flatMap((d) => d.events.map((e) => e.source)));
    expect([...sources].sort()).toEqual(['invoice', 'payroll', 'pending', 'recurrence', 'reserve']);
    expect(out).toMatchSnapshot();
  });

  it('collectCashFlowEvents with an end 30 days away returns the same events as loadCashFlow with days: 30', async () => {
    const collected = await collectCashFlowEvents({ householdId: HH, today: '2026-11-10', end: '2026-12-10' });
    const loaded = await loadCashFlow({ householdId: HH, days: 30, today: TODAY });
    expect(collected.events.length).toBeGreaterThan(0);
    // the projection moves nothing but the overdue ones to today: the same events, day by day
    const dates = (list: ReadonlyArray<{ date: string; amountCents: number; source: string; sourceId?: string }>) =>
      list.map((e) => `${e.date}|${e.amountCents}|${e.source}|${e.sourceId ?? ''}`).sort();
    const fromLoaded = loaded.days.flatMap((d) => d.events).map((e) => ({ date: e.date, amountCents: Math.round(e.amount * 100), source: e.source, sourceId: e.sourceId }));
    expect(dates(collected.events)).toEqual(dates(fromLoaded));
    expect(collected.currency).toBe('BRL');
  });

  it('collectCashFlowEvents carries the scope the projection needs (balance already net of the goals) and the unassigned invoices', async () => {
    const collected = await collectCashFlowEvents({ householdId: HH, today: '2026-11-10', end: '2026-12-10' });
    expect(collected.startingBalanceCents).toBe(100000);
    expect(collected.allocatedCents).toBe(100000);
    expect(collected.unassignedInvoices).toEqual([]);
  });
});
