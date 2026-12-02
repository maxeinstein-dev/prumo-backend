import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PAYROLL_METHOD } from '../payroll/payroll-calc.js';
import { extraPayrollEvents, type EmploymentData } from '../payroll/payroll-events.js';

// P27 L6 (month by month): the income base of a month is automatic (habitual net salary + the cash benefits of that
// reference month: received when it already came in, else the forecast by business days). A 13th or a vacation makes
// the INCOME of the month bigger, but never the base. A value typed by hand holds for its own month only. Invented data only.
const data: EmploymentData = {
  employmentId: 'emp-1',
  admissionDate: '2025-02-10',
  dependents: 0,
  payDay: 5,
  method: DEFAULT_PAYROLL_METHOD,
  thirteenth: { first: { month: 6, day: 30 }, second: { month: 12, day: 20 } },
  salaries: [{ startDate: '2025-02-10', amountCents: 400000 }],
  items: [],
  benefits: [
    { id: 'it-va', name: 'Vale teste', values: [{ startDate: '2025-02-10', amountCents: 3000 }], payDay: 25, referenceMonthOffset: 1, accountId: null, isAvailableCash: true, recurringTransactionId: 'rec-va', recurrenceActive: true, marginDays: 0 },
  ],
  vacations: [{ id: 'v1', sellDays: 0, items: [], start: '2026-11-03', days: 15 } as never],
  fgts: { balance: null, withdrawals: [] },
};
const store = vi.hoisted(() => ({
  bases: [] as Array<Record<string, unknown>>,
  received: [] as Array<Record<string, unknown>>,
  upserts: [] as Array<Record<string, unknown>>,
  deletes: [] as Array<Record<string, unknown>>,
  transactionQueries: [] as Array<Record<string, unknown>>,
}));
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    householdIncomeBase: {
      findMany: vi.fn(async () => store.bases),
      upsert: vi.fn(async (args: Record<string, unknown>) => { store.upserts.push(args); }),
      deleteMany: vi.fn(async (args: Record<string, unknown>) => { store.deletes.push(args); return { count: 1 }; }),
    },
    transaction: {
      findMany: vi.fn(async (args: Record<string, unknown>) => { store.transactionQueries.push(args); return store.received; }),
    },
  },
}));
vi.mock('../payroll/payroll.links.js', () => ({
  loadPayrollLinks: vi.fn(async () => [{ employmentId: 'emp-1', personId: null, recurringTransactionId: 'rec-1', recurrenceActive: true, data }]),
}));

const { getIncomeBase, setIncomeBase, deleteIncomeBase } = await import('./income-base.service.js');
const HH = 'hh-1';
const dec = (n: number) => ({ toNumber: () => n });

beforeEach(() => {
  store.upserts.length = 0;
  store.deletes.length = 0;
  store.transactionQueries.length = 0;
  store.received = [];
  store.bases = [];
});

describe('getIncomeBase and the 13th / vacation', () => {
  it('the scenario is real: December pays a 13th that the Renda counts as income', () => {
    expect(extraPayrollEvents(data, { from: '2026-12-01', to: '2026-12-31' }).some((e) => e.kind !== 'vacation' && e.netCents > 0)).toBe(true);
  });

  it('the automatic salary of December (13th) and of the vacation month is the same as in a plain month', async () => {
    const plain = (await getIncomeBase(HH, '2026-08')).automatic!.salary;
    expect(plain).toBeGreaterThan(0);
    expect((await getIncomeBase(HH, '2026-12')).automatic!.salary).toBe(plain);
    expect((await getIncomeBase(HH, '2026-11')).automatic!.salary).toBe(plain);
  });
});

describe('getIncomeBase: the base follows the month', () => {
  it('a month with the benefit already received uses it (paid in November, competence December); other months use the forecast', async () => {
    store.received = [{ recurringTransactionId: 'rec-va', date: new Date('2026-11-27T00:00:00.000Z'), competenceMonth: '2026-12', amount: dec(710) }];
    const december = await getIncomeBase(HH, '2026-12');
    expect(december.automatic!.benefits).toEqual([{ name: 'Vale teste', amount: 710, source: 'received' }]);
    expect(december.effective).toBeCloseTo(december.automatic!.salary + 710, 2);
    expect(december.source).toBe('automatic');
    const january = await getIncomeBase(HH, '2027-01');
    expect(january.automatic!.benefits).toEqual([{ name: 'Vale teste', amount: 21 * 30, source: 'forecast' }]); // Jan/2027: 21 business days
    const february = await getIncomeBase(HH, '2027-02');
    expect(february.automatic!.benefits[0]).toMatchObject({ amount: 20 * 30, source: 'forecast' });
    expect(january.effective! - february.effective!).toBeCloseTo(30, 2);
  });

  it('only paid INCOME rows of the benefit recurrences are read', async () => {
    await getIncomeBase(HH, '2026-12');
    expect(store.transactionQueries).toHaveLength(1);
    expect(store.transactionQueries[0]).toMatchObject({ where: { householdId: HH, type: 'INCOME', paid: true, recurringTransactionId: { in: ['rec-va'] } } });
  });

  it('the value typed by hand wins in its month only: the next month is automatic again', async () => {
    store.bases = [{ householdId: HH, month: new Date(Date.UTC(2026, 11, 1)), amount: dec(6000) }];
    expect(await getIncomeBase(HH, '2026-12')).toMatchObject({ effective: 6000, source: 'manual', manual: { amount: 6000 }, current: { amount: 6000, since: '2026-12' }, differs: false });
    const next = await getIncomeBase(HH, '2027-01');
    expect(next).toMatchObject({ source: 'automatic', manual: null, differs: false });
    expect(next.effective).toBe(next.automatic!.amount);
    expect((await getIncomeBase(HH, '2026-11')).source).toBe('automatic');
  });

  it('reading never writes anything', async () => {
    await getIncomeBase(HH, '2026-12');
    expect(store.upserts).toHaveLength(0);
    expect(store.deletes).toHaveLength(0);
  });
});

describe('setIncomeBase and deleteIncomeBase', () => {
  it('setting saves the row of that month only and answers the view with the hand value', async () => {
    store.bases = [{ householdId: HH, month: new Date(Date.UTC(2026, 11, 1)), amount: dec(5000) }];
    const view = await setIncomeBase(HH, { amount: 5000, month: '2026-12' });
    expect(store.upserts[0]).toMatchObject({ where: { householdId_month: { householdId: HH, month: new Date(Date.UTC(2026, 11, 1)) } } });
    expect(view).toMatchObject({ month: '2026-12', source: 'manual', effective: 5000 });
  });

  it('removing the hand value of a month deletes that month only and answers the automatic base again', async () => {
    store.bases = [];
    const view = await deleteIncomeBase(HH, '2026-12');
    expect(store.deletes).toEqual([{ where: { householdId: HH, month: new Date(Date.UTC(2026, 11, 1)) } }]);
    expect(view).toMatchObject({ month: '2026-12', source: 'automatic', manual: null });
  });
});
