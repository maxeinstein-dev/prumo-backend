import { describe, expect, it } from 'vitest';

import { DEFAULT_PAYROLL_METHOD } from './payroll-calc.js';
import { buildPayrollEvents, extraPayrollEvents, payrollEventKey, payrollEventOfKey, type EmploymentData } from './payroll-events.js';

/**
 * P48 08: the key of an event of the employment (13th installment, vacation, FGTS birthday withdrawal), built in ONE
 * place, and the lookup the server uses to check that a launched entry covers an event the employment really calculates
 * (past ones included). Invented data only.
 */
const base = (over: Partial<EmploymentData> = {}): EmploymentData => ({
  employmentId: 'emp-1',
  admissionDate: '2025-02-10',
  dependents: 0,
  payDay: 5,
  method: DEFAULT_PAYROLL_METHOD,
  thirteenth: { first: { month: 6, day: 30 }, second: { month: 12, day: 20 } },
  salaries: [{ startDate: '2025-02-10', amountCents: 400000 }],
  items: [],
  vacations: [{ id: 'vac-1', start: '2027-01-04', sellDays: 0, items: [] }],
  fgts: {
    balance: null,
    withdrawals: [],
    modes: [{ startDate: '2025-02-10', mode: 'birthday', birthdayMonth: 3, expectedAmountCents: 80000 }],
  },
  ...over,
});

describe('payrollEventKey', () => {
  it('one format per kind', () => {
    expect(payrollEventKey({ kind: 'vacation', vacationId: 'vac-1' })).toBe('vacation:vac-1');
    expect(payrollEventKey({ kind: 'thirteenth', year: 2026, installment: 2 })).toBe('thirteenth:2026:2');
    expect(payrollEventKey({ kind: 'fgts_birthday', year: 2027 })).toBe('fgts_birthday:2027');
  });

  it('every extra event of the cash flow carries its key', () => {
    const extras = extraPayrollEvents(base(), { from: '2026-12-01', to: '2027-03-31', today: '2026-12-01' });
    expect(extras.map((e) => [e.kind, e.key])).toEqual([
      ['thirteenth_second', 'thirteenth:2026:2'],
      ['vacation', 'vacation:vac-1'],
      ['fgts_birthday', 'fgts_birthday:2027'],
    ]);
  });
});

describe('payrollEventOfKey', () => {
  it('finds the vacation, the 13th installment and the birthday withdrawal with the amount the employment calculates', () => {
    const data = base();
    const ev = buildPayrollEvents(data, { from: '2026-01-01', to: '2027-12-31' });
    const vacation = ev.vacations[0]!;
    expect(payrollEventOfKey(data, 'vacation:vac-1')).toEqual({ kind: 'vacation', date: vacation.paymentDate, netCents: vacation.netCents });
    const second = ev.thirteenth.find((t) => t.year === 2026 && t.installment === 2)!;
    expect(payrollEventOfKey(data, 'thirteenth:2026:2')).toEqual({ kind: 'thirteenth_second', date: second.date, netCents: second.netCents });
    expect(payrollEventOfKey(data, 'thirteenth:2026:1')).toMatchObject({ kind: 'thirteenth_first', date: '2026-06-30' });
    expect(payrollEventOfKey(data, 'fgts_birthday:2027')).toMatchObject({ kind: 'fgts_birthday', netCents: 80000 });
  });

  it('a past event is still found (the lookup has no "today")', () => {
    const past = buildPayrollEvents(base(), { from: '2025-01-01', to: '2025-12-31' }).thirteenth.find((t) => t.installment === 2)!;
    expect(payrollEventOfKey(base(), 'thirteenth:2025:2')).toEqual({ kind: 'thirteenth_second', date: past.date, netCents: past.netCents });
  });

  it('a key the employment does not calculate is null: removed vacation, year before the admission, malformed key', () => {
    const data = base();
    expect(payrollEventOfKey(data, 'vacation:other')).toBeNull();
    expect(payrollEventOfKey(base({ vacations: [] }), 'vacation:vac-1')).toBeNull();
    expect(payrollEventOfKey(data, 'thirteenth:2024:2')).toBeNull();
    expect(payrollEventOfKey(data, 'thirteenth:2026:3')).toBeNull();
    expect(payrollEventOfKey(data, 'fgts_birthday:2027x')).toBeNull();
    expect(payrollEventOfKey(base({ fgts: { balance: null, withdrawals: [] } }), 'fgts_birthday:2027')).toBeNull();
    expect(payrollEventOfKey(data, 'salary:2026-12')).toBeNull();
    expect(payrollEventOfKey(data, '')).toBeNull();
  });
});
