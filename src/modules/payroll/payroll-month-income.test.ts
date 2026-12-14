import { describe, expect, it } from 'vitest';

import { DEFAULT_PAYROLL_METHOD } from './payroll-calc.js';
import { buildFgtsForecast, buildPayrollEvents, computeCompetence, fgtsBalanceOfMonth, type EmploymentData } from './payroll-events.js';
import { monthIncome } from './payroll-month-income.js';

// Invented data only.
const base = (over: Partial<EmploymentData> = {}): EmploymentData => ({
  employmentId: 'emp-1',
  admissionDate: '2026-01-01',
  dependents: 0,
  payDay: 5,
  method: DEFAULT_PAYROLL_METHOD,
  thirteenth: { first: { month: 6, day: 30 }, second: { month: 12, day: 20 } },
  salaries: [{ startDate: '2026-01-01', amountCents: 400000 }],
  items: [],
  vacations: [],
  fgts: { balance: null, withdrawals: [] },
  ...over,
});
const voucher = { id: 'it-1', name: 'Vale Teste', kind: 'earning' as const, inInssBase: false, inIrrfBase: false, inFgtsBase: false, values: [{ startDate: '2026-01-01', amountCents: 60000 }] };
const bonus = { ...voucher, id: 'it-2', name: 'Gratificacao Teste', inInssBase: true, inIrrfBase: true, inFgtsBase: true };

describe('P40 L2: the value of a month', () => {
  it('a fixed earning outside every base is a benefit: in the net paid, out of the net salary', () => {
    const ev = computeCompetence(base({ items: [voucher] }), '2026-11')!;
    const plain = computeCompetence(base(), '2026-11')!;
    expect(ev.benefitCents).toBe(60000);
    expect(ev.netCents).toBe(plain.netCents + 60000);
    expect(ev.liquidCents).toBe(plain.netCents);
  });

  it('an earning inside the bases (a bonus) stays in the salary', () => {
    const ev = computeCompetence(base({ items: [bonus] }), '2026-11')!;
    expect(ev.benefitCents).toBe(0);
    expect(ev.liquidCents).toBe(ev.netCents);
  });

  it('December: salary, benefit and the 13th are separate labelled parts and the total is their sum', () => {
    const dec = monthIncome(base({ items: [voucher] }), '2026-12', { today: '2026-12-10' });
    expect(dec.benefitsCents).toBe(60000);
    expect(dec.thirteenthCents).toBeGreaterThan(0);
    expect(dec.salaryCents).toBe(computeCompetence(base(), '2026-11')!.netCents);
    expect(dec.totalCents).toBe(dec.salaryCents + dec.benefitsCents + dec.thirteenthCents);
    expect(dec.lines.map((l) => l.kind)).toEqual(['benefit', 'salary', 'thirteenth_second']);
  });

  it('a benefit that is not available cash is listed but never counted', () => {
    const noCash = base({
      benefits: [{ id: 'b-1', name: 'Vale Refeicao Teste', values: [{ startDate: '2026-01-01', amountCents: 3000 }], payDay: 1, referenceMonthOffset: 0, accountId: null, isAvailableCash: false, recurringTransactionId: null, recurrenceActive: false, marginDays: 0 }],
    });
    const m = monthIncome(noCash, '2026-11', { today: '2026-12-10' });
    expect(m.lines.some((l) => l.kind === 'benefit' && !l.availableCash)).toBe(true);
    expect(m.benefitsCents).toBe(0);
    expect(m.totalCents).toBe(m.salaryCents);
  });

  it('nothing before the bond started: a December admission has no 13th in June, and the second installment carries it all', () => {
    const data = base({ admissionDate: '2026-12-01', salaries: [{ startDate: '2026-12-01', amountCents: 400000 }] });
    const ev = buildPayrollEvents(data, { from: '2026-01-01', to: '2026-12-31', today: '2026-12-10', includePast: true });
    expect(ev.thirteenth.map((t) => [t.installment, t.date])).toEqual([[2, '2026-12-20']]);
    expect(ev.thirteenth[0]!.netCents).toBeGreaterThan(0);
    expect(monthIncome(data, '2026-06', { today: '2026-12-10' }).totalCents).toBe(0);
  });

  it('a bond that started earlier in the year keeps both installments, the first one proportional', () => {
    const data = base({ admissionDate: '2026-03-01', salaries: [{ startDate: '2026-03-01', amountCents: 400000 }] });
    const ev = buildPayrollEvents(data, { from: '2026-01-01', to: '2026-12-31', today: '2026-01-01' });
    expect(ev.thirteenth.map((t) => t.installment)).toEqual([1, 2]);
    expect(ev.thirteenth[0]!.thirteenth.avos).toBe(10);
    expect(ev.thirteenth[0]!.netCents).toBe(Math.floor((400000 * 10) / 12 / 2));
  });
});

describe('P40 L2 review: FGTS birthday withdrawal and 13th on the admission day', () => {
  const birthday = (withdrawals: EmploymentData['fgts']['withdrawals'] = []) =>
    base({
      fgts: {
        balance: { asOfDate: '2026-01-31', amountCents: 500000 },
        withdrawals,
        modes: [{ startDate: '2026-01-01', mode: 'birthday', birthdayMonth: 12, expectedAmountCents: null }],
      },
    });

  it('a forecast withdrawal dated before today, with no record, still counts in the month', () => {
    const m = monthIncome(birthday(), '2026-12', { today: '2026-12-20' });
    expect(m.birthdayCents).toBeGreaterThan(0);
    expect(m.lines.filter((l) => l.kind === 'fgts_birthday')).toHaveLength(1);
  });

  it('a withdrawal recorded in the month replaces the forecast', () => {
    const m = monthIncome(birthday([{ date: '2026-12-08', amountCents: 123400, kind: 'birthday' }]), '2026-12', { today: '2026-12-20' });
    expect(m.birthdayCents).toBe(123400);
  });

  it('admitted on the day of the first installment: no first installment, the second carries it all', () => {
    const data = base({ admissionDate: '2026-11-30', salaries: [{ startDate: '2026-11-30', amountCents: 400000 }], thirteenth: { first: { month: 11, day: 30 }, second: { month: 12, day: 20 } } });
    const ev = buildPayrollEvents(data, { from: '2026-01-01', to: '2026-12-31', today: '2026-01-01' });
    expect(ev.thirteenth.map((t) => t.installment)).toEqual([2]);
  });
});

describe('P40 L2: the one FGTS balance', () => {
  it('the month in course is read on today, the others at their end', () => {
    const data = base({ admissionDate: '2026-12-01', salaries: [{ startDate: '2026-12-01', amountCents: 400000 }], fgts: { balance: { asOfDate: '2026-11-30', amountCents: 500000 }, withdrawals: [] } });
    const f = buildFgtsForecast(data, '2026-11', '2027-01', '2026-12-10');
    expect(fgtsBalanceOfMonth(f, '2026-12', '2026-12-10')).toBe(500000); // the December deposit is not made yet
    expect(fgtsBalanceOfMonth(f, '2026-12', '2027-01-15')).toBe(f.months.find((m) => m.month === '2026-12')!.accumulatedCents);
    expect(fgtsBalanceOfMonth(f, '2027-01', '2026-12-10')).toBe(f.months.find((m) => m.month === '2027-01')!.accumulatedCents);
    expect(f.months.find((m) => m.month === '2026-12')!.accumulatedCents).toBeGreaterThan(500000);
  });
});

describe('P45 L6: the two months of a vacation add up to the real money', () => {
  it('vacation month keeps the reserve out, the month after shows the normal salary; the total is vacation + what the employer pays', () => {
    const data = base({ vacations: [{ id: 'v1', start: '2026-05-11', days: 30, sellDays: 0, items: [] }] });
    const may = monthIncome(data, '2026-05', { today: '2026-04-01' });
    const june = monthIncome(data, '2026-06', { today: '2026-04-01' });
    const ev = buildPayrollEvents(data, { from: '2026-04-01', to: '2026-07-31', today: '2026-04-01' });
    const v = ev.vacations[0]!;
    expect(v.reserveCents).toBeGreaterThan(0);
    expect(may.vacationCents).toBe(v.netCents - v.reserveCents);
    expect(june.salaryCents).toBe(computeCompetence(base(), '2026-05')!.liquidCents);
    // May + June + July (the second reduced competence is paid in July)
    const july = monthIncome(data, '2026-07', { today: '2026-04-01' });
    const planned = may.vacationCents + june.salaryCents + july.salaryCents;
    const employer = ev.salary.filter((s) => s.vacationDays > 0).reduce((sum, s) => sum + s.employerNetCents, 0);
    expect(planned).toBe(v.netCents + employer);
  });
});
