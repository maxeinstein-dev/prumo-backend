import { describe, expect, it } from 'vitest';
import type { CashFlowEventInput } from './cash-flow.js';
import { buildMonthForecast, monthsFrom } from './month-forecast.js';

// P45 L3, the pure part. Invented data only. Today is 2026-12-14.
const TODAY = '2026-12-14';
const CHK = '00000000-0000-4000-8000-000000000001';

const ev = (over: Partial<CashFlowEventInput> & Pick<CashFlowEventInput, 'date' | 'amountCents' | 'source'>): CashFlowEventInput => ({
  description: 'x',
  certainty: 'expected',
  sourceId: 'id',
  accountId: CHK,
  ...over,
});
const build = (events: CashFlowEventInput[], over: Partial<Parameters<typeof buildMonthForecast>[0]> = {}) =>
  buildMonthForecast({ from: '2027-04', months: 1, today: TODAY, events, posted: new Map(), outsideCash: [], paidByOthers: [], unassignedInvoices: [], ...over });

describe('monthsFrom', () => {
  it('lists the months from the first one, across the year end', () => {
    expect(monthsFrom('2026-11', 3)).toEqual(['2026-11', '2026-12', '2027-01']);
  });
});

describe('buildMonthForecast', () => {
  it('receive, pay and leftover of a month, with the salary and the benefit on separate lines', () => {
    const [april] = build([
      ev({ date: '2027-04-05', amountCents: 300000, source: 'recurrence', payrollKind: 'salary', description: 'Salary' }),
      ev({ date: '2027-04-01', amountCents: 40000, source: 'payroll', payrollKind: 'benefit', description: 'Meal voucher' }),
      ev({ date: '2027-04-10', amountCents: -100000, source: 'recurrence', description: 'Rent' }),
      ev({ date: '2027-04-15', amountCents: -55000, source: 'invoice', description: 'Fatura Card', invoiceMonth: '2027-03', sourceId: 'card-1' }),
    ]).months;
    expect(april!.month).toBe('2027-04');
    expect(april!.receive.total).toBe(3400);
    expect(april!.receive.lines.map((l) => [l.kind, l.amount])).toEqual([
      ['benefit', 400],
      ['salary', 3000],
    ]);
    expect(april!.pay.total).toBe(1550);
    expect(april!.pay.lines.map((l) => [l.kind, l.amount])).toEqual([
      ['recurrence', 1000],
      ['invoice', 550],
    ]);
    expect(april!.leftover).toBe(1850);
  });

  it('the invoice counts in the month of its due date, whatever month it refers to', () => {
    const out = build([ev({ date: '2027-05-05', amountCents: -30000, source: 'invoice', invoiceMonth: '2027-04' })], { from: '2027-04', months: 2 }).months;
    expect(out.map((m) => m.pay.total)).toEqual([0, 300]);
  });

  it('a reserve of a goal goes to "save", outside the pay total', () => {
    const [m] = build([
      ev({ date: '2027-04-10', amountCents: -100000, source: 'recurrence' }),
      ev({ date: '2027-04-15', amountCents: -50000, source: 'reserve', description: 'Guardar: Emergency' }),
    ]).months;
    expect(m!.pay.total).toBe(1000);
    expect(m!.save.total).toBe(500);
    expect(m!.save.lines.map((l) => l.description)).toEqual(['Guardar: Emergency']);
    expect(m!.leftover).toBe(-1000);
    expect(m!.afterSaving).toBe(-1500);
  });

  it('a pending entry is already in the posted figure: only one carried from an earlier month, still unpaid, adds up', () => {
    const events = [
      ev({ date: '2026-11-20', amountCents: -20000, source: 'pending', overdue: true }),
      ev({ date: '2026-12-02', amountCents: -7000, source: 'pending', overdue: true }),
      ev({ date: '2026-12-20', amountCents: -9000, source: 'pending' }),
    ];
    const [dec] = buildMonthForecast({ from: '2026-12', months: 1, today: TODAY, events, posted: new Map([['2026-12', { income: 0, expense: 160 }]]), outsideCash: [], paidByOthers: [], unassignedInvoices: [] }).months;
    expect(dec!.pay.total).toBe(360); // 160 posted (holds the two of December) + 200 carried
    expect(dec!.pay.lines.map((l) => l.kind)).toEqual(['posted', 'pending']);
  });

  it('an event due before today is placed today (as the cash flow does): it counts in the current month', () => {
    const out = build([ev({ date: '2026-11-30', amountCents: -10000, source: 'recurrence' })], { from: '2026-11', months: 2 }).months;
    expect(out.map((m) => m.pay.total)).toEqual([0, 100]);
  });

  it('the posted income and expense of the month are lines of their own and enter the totals', () => {
    const [m] = build([ev({ date: '2026-12-20', amountCents: 200000, source: 'payroll', payrollKind: 'thirteenth' })], {
      from: '2026-12',
      posted: new Map([['2026-12', { income: 5000, expense: 1200.5 }]]),
    }).months;
    expect(m!.receive.lines.map((l) => [l.kind, l.amount])).toEqual([
      ['posted', 5000],
      ['thirteenth', 2000],
    ]);
    expect(m!.receive.total).toBe(7000);
    expect(m!.pay.total).toBe(1200.5);
    expect(m!.posted).toEqual({ income: 5000, expense: 1200.5 });
  });

  it('the settlements with people are money that moved: received is a line of "receive", paid a line of "pay", each on its own', () => {
    const [m] = build([ev({ date: '2026-12-20', amountCents: 200000, source: 'payroll', payrollKind: 'thirteenth' })], {
      from: '2026-12',
      posted: new Map([['2026-12', { income: 5000, expense: 1200.5 }]]),
      settlements: new Map([['2026-12', { received: 300.25, paid: 80 }]]),
    }).months;
    expect(m!.receive.lines.map((l) => [l.kind, l.amount])).toEqual([
      ['posted', 5000],
      ['settlement', 300.25],
      ['thirteenth', 2000],
    ]);
    expect(m!.receive.total).toBe(7300.25);
    expect(m!.pay.lines.map((l) => [l.kind, l.amount])).toEqual([
      ['posted', 1200.5],
      ['settlement', 80],
    ]);
    expect(m!.pay.total).toBe(1280.5);
    expect(m!.leftover).toBe(6019.75);
    // the posted figure is still the cash summary of the Início: a settlement is neither income nor expense there
    expect(m!.posted).toEqual({ income: 5000, expense: 1200.5 });
  });

  it('a month without settlements has no settlement line', () => {
    const [m] = build([], { from: '2026-12', settlements: new Map([['2026-11', { received: 10, paid: 5 }]]) }).months;
    expect([...m!.receive.lines, ...m!.pay.lines]).toEqual([]);
  });

  it('a benefit that is not available cash stays in the list and out of the total', () => {
    const [m] = build([ev({ date: '2027-04-05', amountCents: 300000, source: 'recurrence', payrollKind: 'salary' })], {
      outsideCash: [ev({ date: '2027-04-01', amountCents: 25000, source: 'payroll', payrollKind: 'benefit', description: 'Food card', outsideCash: true })],
    }).months;
    expect(m!.receive.total).toBe(3000);
    expect(m!.receive.lines.find((l) => l.description === 'Food card')).toMatchObject({ amount: 250, inTotal: false, kind: 'benefit' });
  });

  it('what another person pays is listed apart and never enters pay', () => {
    const [m] = build([ev({ date: '2027-04-10', amountCents: -100000, source: 'recurrence' })], {
      paidByOthers: [ev({ date: '2027-04-12', amountCents: -6000, source: 'recurrence', description: 'Internet', sourceId: 'rec-9' })],
    }).months;
    expect(m!.pay.total).toBe(1000);
    expect(m!.paidByOthers.total).toBe(60);
    expect(m!.paidByOthers.lines.map((l) => l.description)).toEqual(['Internet']);
    expect(m!.leftover).toBe(-1000);
  });

  it('an invoice without a payer account is listed on its due month and not summed (as the cash flow)', () => {
    const [m] = build([], { unassignedInvoices: [{ accountId: 'c', accountName: 'Card X', month: '2027-03', dueDate: '2027-04-08', amountCents: 12000, reason: 'no_payer_account' }] }).months;
    expect(m!.pay.total).toBe(0);
    expect(m!.unassignedInvoices).toEqual([{ accountName: 'Card X', dueDate: '2027-04-08', invoiceMonth: '2027-03', amount: 120, reason: 'no_payer_account' }]);
  });

  it('events past the last month are left out, and a month with nothing is all zeros', () => {
    const out = build([ev({ date: '2027-06-01', amountCents: -100, source: 'recurrence' })], { months: 2 }).months;
    expect(out.map((m) => [m.receive.total, m.pay.total, m.leftover])).toEqual([[0, 0, 0], [0, 0, 0]]);
  });

  it('zero-value lines are not listed (a month with no salary earned)', () => {
    const [m] = build([ev({ date: '2027-04-05', amountCents: 0, source: 'recurrence', payrollKind: 'salary' })]).months;
    expect(m!.receive.lines).toEqual([]);
  });
});
