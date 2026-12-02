import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PAYROLL_METHOD } from '../payroll/payroll-calc.js';
import { extraPayrollEvents, type EmploymentData } from '../payroll/payroll-events.js';

// P27 L6: the suggestion of the income base is the habitual net salary. A month that pays the 13th or a vacation makes
// the INCOME of the month bigger, but the suggestion stays, and the stored base only changes when the user confirms.
// Invented data only.
const data: EmploymentData = {
  employmentId: 'emp-1',
  admissionDate: '2025-02-10',
  dependents: 0,
  payDay: 5,
  method: DEFAULT_PAYROLL_METHOD,
  thirteenth: { first: { month: 6, day: 30 }, second: { month: 12, day: 20 } },
  salaries: [{ startDate: '2025-02-10', amountCents: 400000 }],
  items: [],
  vacations: [{ id: 'v1', sellDays: 0, items: [], start: '2026-11-03', days: 15 } as never],
  fgts: { balance: null, withdrawals: [] },
};
const store = vi.hoisted(() => ({ bases: [] as Array<Record<string, unknown>>, upserts: 0 }));
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    householdIncomeBase: {
      findMany: vi.fn(async () => store.bases),
      upsert: vi.fn(async () => { store.upserts += 1; }),
    },
  },
}));
vi.mock('../payroll/payroll.links.js', () => ({
  loadPayrollLinks: vi.fn(async () => [{ employmentId: 'emp-1', personId: null, recurringTransactionId: 'rec-1', recurrenceActive: true, data }]),
}));

const { getIncomeBase } = await import('./income-base.service.js');
const HH = 'hh-1';

beforeEach(() => {
  store.upserts = 0;
  store.bases = [{ householdId: HH, month: new Date(Date.UTC(2026, 0, 1)), amount: { toNumber: () => 3000 } }];
});

describe('getIncomeBase and the 13th / vacation', () => {
  it('the scenario is real: December pays a 13th that the Renda counts as income', () => {
    expect(extraPayrollEvents(data, { from: '2026-12-01', to: '2026-12-31' }).some((e) => e.kind !== 'vacation' && e.netCents > 0)).toBe(true);
  });

  it('the suggestion of December (13th) and of the vacation month is the same as in a plain month', async () => {
    const plain = (await getIncomeBase(HH, '2026-08')).suggestion!.amount;
    expect(plain).toBeGreaterThan(0);
    expect((await getIncomeBase(HH, '2026-12')).suggestion!.amount).toBe(plain);
    expect((await getIncomeBase(HH, '2026-11')).suggestion!.amount).toBe(plain);
  });

  it('reading never changes the stored base: the one in force stays until the user confirms', async () => {
    const view = await getIncomeBase(HH, '2026-12');
    expect(view.current).toEqual({ amount: 3000, since: '2026-01' });
    expect(view.differs).toBe(true);
    expect(store.upserts).toBe(0);
  });
});
