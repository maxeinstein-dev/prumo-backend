import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  account: { findMany: vi.fn() },
  transaction: { findMany: vi.fn() },
  recurringTransaction: { findMany: vi.fn() },
  category: { findMany: vi.fn() },
  employment: { findMany: vi.fn() },
  savingsGoal: { findMany: vi.fn().mockResolvedValue([]) },
  savingsGoalContribution: { findMany: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../transactions/transactions.service.js', () => ({
  calculateCreditCardInvoice: vi.fn(),
}));

import type { CashFlowEventInput } from './cash-flow.js';
import { loadCashFlow, withoutReceivedPayrollEvents } from './cash-flow.loader.js';

/**
 * P48 08: "Lançar a partir deste" on the 13th, the vacation and the FGTS birthday withdrawal of the Fluxo. The event
 * carries `launch` (what the form opens with) and an entry that stores the key of the event covers it, whatever its date
 * or amount; an entry with a key never covers a second event by the approximate match. Invented data only.
 */
const utc = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));
const dec = (n: number) => ({ toNumber: () => n });

const HH = '00000000-0000-4000-8000-0000000000f0';
const CHK = '00000000-0000-4000-8000-000000000001';
const REC = '00000000-0000-4000-8000-0000000000a1';
const EMP = '00000000-0000-4000-8000-0000000000e1';
const VAC = '00000000-0000-4000-8000-0000000000c1';

// --- pure: which forecast events of the employment are already received ---------------------------------------------

const payrollEvent = (date: string, amountCents: number, key: string, kind: 'vacation' | 'thirteenth' = 'vacation'): CashFlowEventInput => ({
  date,
  description: kind === 'vacation' ? 'Férias' : '13º salário (2ª parcela)',
  amountCents,
  source: 'payroll',
  certainty: 'estimated',
  overdue: false,
  sourceId: EMP,
  accountId: CHK,
  payrollKind: kind,
  launch: { kind: 'payroll', employmentId: EMP, eventKey: key, dueDate: date, type: 'INCOME', categoryName: 'SALARY', accountId: CHK, description: 'Férias', amount: amountCents / 100 },
});
const row = (id: string, date: string, amountCents: number, key: string | null = null) => ({
  id,
  accountId: CHK,
  date,
  amountCents,
  payrollEmploymentId: key ? EMP : null,
  payrollEventKey: key,
});

describe('P48 08: an entry that names the event covers it, whatever the date or the amount', () => {
  const vacation = payrollEvent('2026-12-31', 290000, `vacation:${VAC}`);

  it('vacation of 2.900,00 on 31/12 and an entry of 2.750,00 on 18/12 with the key of the vacation: the event leaves', () => {
    expect(withoutReceivedPayrollEvents([vacation], [row('t1', '2026-12-18', 275000, `vacation:${VAC}`)])).toEqual([]);
  });

  it('the same entry without the key does not hide it (more than 5% apart): the defect the key fixes', () => {
    expect(withoutReceivedPayrollEvents([vacation], [row('t1', '2026-12-18', 275000)])).toEqual([vacation]);
  });

  it('an entry of 30/12 covering a vacation due on 04/01 (another month) hides it too', () => {
    const january = payrollEvent('2027-01-04', 290000, `vacation:${VAC}`);
    expect(withoutReceivedPayrollEvents([january], [row('t1', '2026-12-30', 275000, `vacation:${VAC}`)])).toEqual([]);
  });

  it('a key of another employment or of another event hides nothing', () => {
    const other = { ...row('t1', '2026-12-18', 275000, `vacation:${VAC}`), payrollEmploymentId: '00000000-0000-4000-8000-0000000000e9' };
    expect(withoutReceivedPayrollEvents([vacation], [other])).toEqual([vacation]);
    expect(withoutReceivedPayrollEvents([vacation], [row('t1', '2026-12-18', 275000, 'thirteenth:2026:2')])).toEqual([vacation]);
  });

  it('13th of 1.800,00 and vacation of 1.850,00 in the same month: an entry of 1.820,00 with the vacation key hides only the vacation', () => {
    const thirteenth = payrollEvent('2026-12-20', 180000, 'thirteenth:2026:2', 'thirteenth');
    const vac = payrollEvent('2026-12-22', 185000, `vacation:${VAC}`);
    expect(withoutReceivedPayrollEvents([thirteenth, vac], [row('t1', '2026-12-18', 182000, `vacation:${VAC}`)])).toEqual([thirteenth]);
  });

  it('the approximate match still holds for an entry without a key', () => {
    const thirteenth = payrollEvent('2026-12-20', 180000, 'thirteenth:2026:2', 'thirteenth');
    expect(withoutReceivedPayrollEvents([thirteenth], [row('t1', '2026-12-10', 181000)])).toEqual([]);
  });
});

// --- through the loader: the launch on the event and the entry with a key found whatever its date --------------------

const account = () => ({ id: CHK, householdId: HH, name: 'Checking', type: 'CHECKING', balance: dec(1000), currency: 'BRL', isActive: true, linkedAccountId: null });

const recurrence = () => ({
  id: REC,
  householdId: HH,
  accountId: CHK,
  categoryName: 'SALARY',
  amount: dec(3000),
  description: 'Salary',
  frequency: 'MONTHLY',
  startDate: utc('2025-01-05'),
  endDate: null,
  nextRunAt: utc('2027-01-05'),
  isActive: true,
  followLastAmount: false,
  competenceOffsetMonths: null,
  forecastStrategy: 'FIXED',
  forecastWindow: null,
  dailyRate: null,
  safetyBusinessDays: 0,
  nonWorkingDays: [],
  optionalHolidays: [],
});

const mealItem = {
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
  accountId: CHK,
  isAvailableCash: true,
  recurringTransactionId: null,
  recurringTransaction: null,
  values: [{ id: 'v1', amount: dec(13.25), startDate: utc('2025-01-10') }],
};

const employment = () => ({
  id: EMP,
  householdId: HH,
  regime: 'CLT',
  employer: 'Acme',
  admissionDate: utc('2025-01-10'),
  endDate: null,
  dependents: 0,
  payDay: 5,
  accountId: null,
  recurringTransactionId: REC,
  bracketMethod: 'DEDUCTION',
  rounding: 'TRUNCATE',
  thirteenthFirstMonth: 6,
  thirteenthFirstDay: 30,
  thirteenthSecondMonth: 12,
  thirteenthSecondDay: 20,
  isActive: true,
  createdAt: utc('2025-01-10'),
  salaries: [{ id: 's1', amount: dec(4000), startDate: utc('2025-01-10') }],
  items: [mealItem],
  vacations: [{ id: VAC, startDate: utc('2027-01-06'), month: null, days: null, sellDays: 0, items: [] }],
  fgtsBalances: [] as unknown[],
  fgtsWithdrawals: [] as unknown[],
  fgtsModes: [{ id: 'm1', mode: 'BIRTHDAY', birthdayMonth: 1, expectedAmount: dec(800), startDate: utc('2025-01-10') }],
  recurringTransaction: { id: REC, accountId: CHK, isActive: true, categoryName: 'SALARY' },
});

type Where = Record<string, unknown>;
function setup(launched: Array<Record<string, unknown>> = []) {
  db.account.findMany.mockResolvedValue([account()]);
  db.recurringTransaction.findMany.mockResolvedValue([recurrence()]);
  db.category.findMany.mockResolvedValue([]);
  db.employment.findMany.mockResolvedValue([employment()]);
  // Pending entries: none. Entries that name an event are found by key (whatever their date); the others by the window.
  db.transaction.findMany.mockImplementation(async (args: { where: Where }) => {
    if (args.where.paid === false) return [];
    if (args.where.payrollEventKey && typeof args.where.payrollEventKey === 'object' && 'in' in (args.where.payrollEventKey as object)) {
      return launched.filter((t) => t.payrollEventKey);
    }
    return launched.filter((t) => t.date instanceof Date && (t.date as Date) >= utc('2026-12-01'));
  });
}

const TODAY = new Date(Date.UTC(2026, 11, 18)); // 2026-12-18
const run = () => loadCashFlow({ householdId: HH, days: 40, today: TODAY });
const payrollOf = async () => (await run()).days.flatMap((d) => d.events).filter((e) => e.source === 'payroll');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('P48 08: the event of the employment carries what the form opens with', () => {
  it('13th, vacation and FGTS birthday withdrawal carry `launch` of kind payroll, with the category of the salary recurrence', async () => {
    setup();
    const events = await payrollOf();
    const byKey = (key: string) => events.find((e) => e.launch && e.launch.kind === 'payroll' && e.launch.eventKey === key);
    for (const key of ['thirteenth:2026:2', `vacation:${VAC}`, 'fgts_birthday:2027']) {
      const event = byKey(key);
      expect(event, key).toBeDefined();
      expect(event!.launch).toEqual({
        kind: 'payroll',
        employmentId: EMP,
        eventKey: key,
        dueDate: event!.date,
        type: 'INCOME',
        categoryName: 'SALARY',
        accountId: CHK,
        description: event!.description,
        amount: event!.amount,
      });
    }
  });

  it('a benefit paid per business day has no launch', async () => {
    setup();
    const benefits = (await payrollOf()).filter((e) => e.description === 'Meal voucher');
    expect(benefits.length).toBeGreaterThan(0);
    for (const b of benefits) expect(b).not.toHaveProperty('launch');
  });

  it('an entry with the key of the vacation, dated in November (before the window of the approximate match), hides it', async () => {
    setup();
    expect((await payrollOf()).some((e) => e.description === 'Férias')).toBe(true);
    setup([{ id: 'tx-v', accountId: CHK, date: utc('2026-11-28'), amount: dec(1), payrollEmploymentId: EMP, payrollEventKey: `vacation:${VAC}` }]);
    const after = await payrollOf();
    expect(after.some((e) => e.description === 'Férias')).toBe(false);
    expect(after.some((e) => e.description === '13º salário (2ª parcela)')).toBe(true);
  });
});
