import { describe, expect, it } from 'vitest';
import { DEFAULT_PAYROLL_METHOD } from '../payroll/payroll-calc.js';
import type { DailyBenefitData } from '../payroll/payroll-daily-benefit.js';
import type { EmploymentData } from '../payroll/payroll-events.js';
import { automaticIncomeBase, buildIncomeBaseSet, describeIncomeBase, habitualNetSalaryCents } from './income-base.js';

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

// A vale-alimentação-like benefit: R$ 30 per business day, paid on the 25th of the month BEFORE the one it counts
const benefit = (over: Partial<DailyBenefitData> = {}): DailyBenefitData => ({
  id: 'it-va',
  name: 'Vale teste',
  values: [{ startDate: '2025-02-10', amountCents: 3000 }],
  payDay: 25,
  referenceMonthOffset: 1,
  accountId: null,
  isAvailableCash: true,
  recurringTransactionId: 'rec-va',
  recurrenceActive: true,
  marginDays: 0,
  ...over,
});
const withBenefit = (b: DailyBenefitData = benefit()) => link(employment({ benefits: [b] }));
const salaryOnly = habitualNetSalaryCents([link(employment())], '2026-08')!;

describe('automaticIncomeBase: salary plus the cash benefits of the reference month', () => {
  it('a future month uses the forecast by business days: 20 and 22 business days give different bases', () => {
    // Oct/2026 has 22 business days, Feb/2027 has 20 (no holiday calendar on the employment)
    const oct = automaticIncomeBase([withBenefit()], [], '2026-10')!;
    const feb = automaticIncomeBase([withBenefit()], [], '2027-02')!;
    expect(oct.benefits).toEqual([{ name: 'Vale teste', amountCents: 22 * 3000, source: 'forecast' }]);
    expect(feb.benefits).toEqual([{ name: 'Vale teste', amountCents: 20 * 3000, source: 'forecast' }]);
    expect(oct.totalCents - feb.totalCents).toBe(2 * 3000);
    expect(oct.totalCents).toBe(oct.salaryCents + 22 * 3000);
    expect(oct.salaryCents).toBe(salaryOnly);
  });

  it('a benefit already received uses the received amount, found by the competence month (paid in the month before)', () => {
    const received = [{ recurringTransactionId: 'rec-va', paidMonth: '2026-11', competenceMonth: '2026-12', amountCents: 71000 }];
    const dec = automaticIncomeBase([withBenefit()], received, '2026-12')!;
    expect(dec.benefits).toEqual([{ name: 'Vale teste', amountCents: 71000, source: 'received' }]);
    expect(dec.totalCents).toBe(salaryOnly + 71000);
    // the same payment says nothing about the months around it: they are still forecast
    expect(automaticIncomeBase([withBenefit()], received, '2026-11')!.benefits[0]).toMatchObject({ source: 'forecast' });
    expect(automaticIncomeBase([withBenefit()], received, '2027-01')!.benefits[0]).toMatchObject({ source: 'forecast' });
  });

  it('without a competence month the reference month comes from the payment date and the offset of the item', () => {
    const received = [{ recurringTransactionId: 'rec-va', paidMonth: '2026-11', competenceMonth: null, amountCents: 71000 }];
    expect(automaticIncomeBase([withBenefit()], received, '2026-12')!.benefits[0]).toEqual({ name: 'Vale teste', amountCents: 71000, source: 'received' });
    expect(automaticIncomeBase([withBenefit()], received, '2026-11')!.benefits[0]).toMatchObject({ source: 'forecast' });
    // offset 0: paid in the very month it counts
    const sameMonth = withBenefit(benefit({ referenceMonthOffset: 0 }));
    const r0 = [{ recurringTransactionId: 'rec-va', paidMonth: '2026-11', competenceMonth: null, amountCents: 65000 }];
    expect(automaticIncomeBase([sameMonth], r0, '2026-11')!.benefits[0]).toMatchObject({ amountCents: 65000, source: 'received' });
  });

  it('adds several payments of the same reference month, and ignores payments of other recurrences', () => {
    const received = [
      { recurringTransactionId: 'rec-va', paidMonth: '2026-11', competenceMonth: '2026-12', amountCents: 50000 },
      { recurringTransactionId: 'rec-va', paidMonth: '2026-11', competenceMonth: '2026-12', amountCents: 21000 },
      { recurringTransactionId: 'rec-other', paidMonth: '2026-11', competenceMonth: '2026-12', amountCents: 99999 },
    ];
    expect(automaticIncomeBase([withBenefit()], received, '2026-12')!.benefits[0]!.amountCents).toBe(71000);
  });

  it('a benefit that is not cash is left out, and so is the forecast of a benefit whose recurrence is off', () => {
    expect(automaticIncomeBase([withBenefit(benefit({ isAvailableCash: false }))], [], '2026-10')).toMatchObject({ benefits: [], totalCents: salaryOnly });
    expect(automaticIncomeBase([withBenefit(benefit({ recurrenceActive: false }))], [], '2026-10')!.benefits).toEqual([]);
  });

  it('a benefit with no recurrence has no received payment to look for: it is forecast', () => {
    expect(automaticIncomeBase([withBenefit(benefit({ recurringTransactionId: null, recurrenceActive: false }))], [], '2026-10')!.benefits[0]).toMatchObject({ amountCents: 22 * 3000, source: 'forecast' });
  });

  it('the 13th and the vacation of December do not change the base', () => {
    const vac = employment({ vacations: [{ id: 'v1', sellDays: 0, items: [], start: '2026-11-03', days: 15 } as never] });
    expect(automaticIncomeBase([link(vac)], [], '2026-12')!.totalCents).toBe(salaryOnly);
    expect(automaticIncomeBase([link(employment())], [], '2026-12')!.totalCents).toBe(salaryOnly);
  });

  it('no salary: nothing to calculate (null), benefits alone do not make a base', () => {
    expect(automaticIncomeBase([], [], '2026-10')).toBeNull();
    expect(automaticIncomeBase([link(employment({ benefits: [benefit()] }), { recurringTransactionId: null, recurrenceActive: false })], [], '2026-10')).toBeNull();
  });
});

describe('buildIncomeBaseSet: what a ceiling reads for a month', () => {
  const links = [withBenefit()];
  const manual = [{ month: '2026-12', amountCents: 600000 }];

  it('the value typed by hand wins in its own month only; the next month goes back to the automatic one', () => {
    const set = buildIncomeBaseSet({ manual, links, received: [] });
    expect(set.baseCents('2026-12')).toBe(600000);
    expect(set.baseCents('2027-01')).toBe(automaticIncomeBase(links, [], '2027-01')!.totalCents);
    expect(set.baseCents('2026-11')).toBe(automaticIncomeBase(links, [], '2026-11')!.totalCents);
  });

  it('with no salary and no hand value there is no base', () => {
    expect(buildIncomeBaseSet({ manual: [], links: [], received: [] }).baseCents('2026-12')).toBeNull();
    expect(buildIncomeBaseSet({ manual, links: [], received: [] }).baseCents('2026-12')).toBe(600000);
    expect(buildIncomeBaseSet({ manual, links: [], received: [] }).baseCents('2027-01')).toBeNull();
  });

  it('calculates a month once, however many readers ask', () => {
    let calls = 0;
    const counting = { get recurrenceActive() { calls += 1; return true; }, recurringTransactionId: 'rec-1', data: employment() };
    const set = buildIncomeBaseSet({ manual: [], links: [counting], received: [] });
    set.baseCents('2026-10');
    const first = calls;
    expect(first).toBeGreaterThan(0);
    set.baseCents('2026-10');
    set.automatic('2026-10');
    expect(calls).toBe(first);
    set.baseCents('2026-11');
    expect(calls).toBeGreaterThan(first);
  });

  it('a month that has a hand value does not calculate the automatic one to answer the base', () => {
    let calls = 0;
    const counting = { get recurrenceActive() { calls += 1; return true; }, recurringTransactionId: 'rec-1', data: employment() };
    expect(buildIncomeBaseSet({ manual, links: [counting], received: [] }).baseCents('2026-12')).toBe(600000);
    expect(calls).toBe(0);
  });
});

describe('describeIncomeBase: what the screen reads', () => {
  const links = [withBenefit()];
  const received = [{ recurringTransactionId: 'rec-va', paidMonth: '2026-11', competenceMonth: '2026-12', amountCents: 71000 }];
  const reais = (c: number) => c / 100;

  it('automatic month: effective = automatic, with the salary and the benefits listed; compatible fields follow', () => {
    const set = buildIncomeBaseSet({ manual: [], links, received });
    const auto = automaticIncomeBase(links, received, '2026-12')!;
    const r = describeIncomeBase({ bases: set, month: '2026-12' });
    expect(r).toMatchObject({
      month: '2026-12',
      effective: reais(auto.totalCents),
      source: 'automatic',
      manual: null,
      automatic: { amount: reais(auto.totalCents), salary: reais(auto.salaryCents), benefits: [{ name: 'Vale teste', amount: 710, source: 'received' }] },
      current: { amount: reais(auto.totalCents), since: '2026-12' },
      suggestion: { amount: reais(auto.totalCents) },
      differs: false,
    });
  });

  it('hand value: effective = manual, the automatic one still shown, and "differs" is never raised', () => {
    const set = buildIncomeBaseSet({ manual: [{ month: '2026-12', amountCents: 600000 }], links, received });
    const r = describeIncomeBase({ bases: set, month: '2026-12' });
    expect(r).toMatchObject({ effective: 6000, source: 'manual', manual: { amount: 6000 }, current: { amount: 6000, since: '2026-12' }, differs: false });
    expect(r.automatic).not.toBeNull();
    expect(r.suggestion).toEqual({ amount: r.automatic!.amount });
    // the next month is automatic again
    expect(describeIncomeBase({ bases: set, month: '2027-01' })).toMatchObject({ source: 'automatic', manual: null });
  });

  it('nothing to calculate and nothing typed: all empty', () => {
    expect(describeIncomeBase({ bases: buildIncomeBaseSet({ manual: [], links: [], received: [] }), month: '2026-12' })).toMatchObject({
      effective: null, source: null, automatic: null, manual: null, current: null, suggestion: null, differs: false,
    });
  });

  it('a hand value with no salary: effective is the hand value', () => {
    const r = describeIncomeBase({ bases: buildIncomeBaseSet({ manual: [{ month: '2026-12', amountCents: 600000 }], links: [], received: [] }), month: '2026-12' });
    expect(r).toMatchObject({ effective: 6000, source: 'manual', automatic: null, suggestion: null });
  });

  it('the history is the hand values, newest first, in reais', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ month: `2026-0${i + 1}`, amountCents: 100000 + i * 1000 }));
    const r = describeIncomeBase({ bases: buildIncomeBaseSet({ manual: many, links: [], received: [] }), month: '2026-08' });
    expect(r.history).toHaveLength(6);
    expect(r.history[0]).toEqual({ month: '2026-08', amount: 1070 });
    expect(r.history[5]).toEqual({ month: '2026-03', amount: 1020 });
  });
});
