import { describe, expect, it } from 'vitest';
import { DEFAULT_PAYROLL_METHOD } from '../payroll/payroll-calc.js';
import type { EmploymentData } from '../payroll/payroll-events.js';
import { describeIncomeBase, habitualNetSalaryCents } from './income-base.js';

// P27 L6: the income base the percentages apply to, and the suggestion taken from the Renda screen. Invented data only.
const employment = (over: Partial<EmploymentData> = {}): EmploymentData => ({
  employmentId: 'emp-1',
  admissionDate: '2025-02-10',
  dependents: 0,
  payDay: 5,
  method: DEFAULT_PAYROLL_METHOD,
  thirteenth: { first: { month: 6, day: 30 }, second: { month: 12, day: 20 } },
  salaries: [{ startDate: '2025-02-10', amountCents: 400000 }],
  items: [],
  vacations: [],
  fgts: { balance: null, withdrawals: [] },
  ...over,
});
const link = (data: EmploymentData, over: Record<string, unknown> = {}) => ({ recurrenceActive: true, recurringTransactionId: 'rec-1', data, ...over });

describe('habitualNetSalaryCents', () => {
  it('is the regular net salary, the same in December (13th) and in the month after a vacation', () => {
    const plain = habitualNetSalaryCents([link(employment())], '2026-08');
    expect(plain).toBeGreaterThan(0);
    expect(habitualNetSalaryCents([link(employment())], '2026-12')).toBe(plain);
    const withVacation = employment({ vacations: [{ id: 'v1', sellDays: 0, items: [], start: '2026-07-06', days: 15 } as never] });
    expect(habitualNetSalaryCents([link(withVacation)], '2026-08')).toBe(plain);
  });

  it('an employment that has not started yet is not counted; one that starts in the competence month is counted whole', () => {
    const later = employment({ admissionDate: '2026-09-10', salaries: [{ startDate: '2026-01-01', amountCents: 400000 }] });
    expect(habitualNetSalaryCents([link(later)], '2026-08')).toBeNull(); // competence 2026-07, admitted in September
    const sameMonth = employment({ admissionDate: '2026-07-20', salaries: [{ startDate: '2026-07-20', amountCents: 400000 }] });
    expect(habitualNetSalaryCents([link(sameMonth)], '2026-08')).toBe(habitualNetSalaryCents([link(employment())], '2026-08'));
    const one = habitualNetSalaryCents([link(employment())], '2026-08')!;
    expect(habitualNetSalaryCents([link(employment()), link(later, { recurringTransactionId: 'rec-2' })], '2026-08')).toBe(one);
  });

  it('adds the employments of the household and skips what feeds no active salary recurrence', () => {
    const one = habitualNetSalaryCents([link(employment())], '2026-08')!;
    expect(habitualNetSalaryCents([link(employment()), link(employment({ employmentId: 'emp-2' }), { recurringTransactionId: 'rec-2' })], '2026-08')).toBe(one * 2);
    expect(habitualNetSalaryCents([link(employment(), { recurrenceActive: false })], '2026-08')).toBeNull();
    expect(habitualNetSalaryCents([link(employment(), { recurringTransactionId: null })], '2026-08')).toBeNull();
    expect(habitualNetSalaryCents([], '2026-08')).toBeNull();
  });
});

describe('describeIncomeBase: what the screen reads', () => {
  const bases = [{ month: '2026-01', amountCents: 400000 }, { month: '2026-06', amountCents: 450000 }];

  it('the base in force, the suggestion and whether they differ', () => {
    const r = describeIncomeBase({ bases, suggestionCents: 450000, month: '2026-08' });
    expect(r.current).toEqual({ amount: 4500, since: '2026-06' });
    expect(r.suggestion).toEqual({ amount: 4500 });
    expect(r.differs).toBe(false);
    expect(describeIncomeBase({ bases, suggestionCents: 480000, month: '2026-08' }).differs).toBe(true);
  });

  it('the base of an earlier month is the one in force then', () => {
    expect(describeIncomeBase({ bases, suggestionCents: null, month: '2026-03' }).current).toEqual({ amount: 4000, since: '2026-01' });
  });

  it('without a base there is nothing to differ from; without a suggestion nothing differs', () => {
    expect(describeIncomeBase({ bases: [], suggestionCents: 450000, month: '2026-08' })).toMatchObject({ current: null, differs: false, suggestion: { amount: 4500 } });
    expect(describeIncomeBase({ bases, suggestionCents: null, month: '2026-08' })).toMatchObject({ suggestion: null, differs: false });
  });

  it('the history is the latest changes, newest first, in reais', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ month: `2026-0${i + 1}`, amountCents: 100000 + i * 1000 }));
    const r = describeIncomeBase({ bases: many, suggestionCents: null, month: '2026-08' });
    expect(r.history).toHaveLength(6);
    expect(r.history[0]).toEqual({ month: '2026-08', amount: 1070 });
    expect(r.history[5]).toEqual({ month: '2026-03', amount: 1020 });
  });
});
