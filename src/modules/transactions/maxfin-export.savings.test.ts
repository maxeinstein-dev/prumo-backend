import { describe, expect, it } from 'vitest';
import type { CashFlowEvent } from '../dashboard/cash-flow.js';
import { forecastDays, projectedSavingsCents } from './maxfin-export.savings.js';

// All data below is invented.
function event(over: Partial<CashFlowEvent>): CashFlowEvent {
  return {
    date: '2026-12-20',
    description: 'Item',
    amount: -10,
    source: 'recurrence',
    certainty: 'expected',
    overdue: false,
    originalDate: null,
    sourceId: 's1',
    accountId: 'chk',
    invoiceMonth: null,
    ...over,
  } as CashFlowEvent;
}

describe('forecastDays (the same reach as the "Saldo previsto" card of Início)', () => {
  it('the current month uses 30 days', () => {
    expect(forecastDays('2026-12-03', '2026-12')).toBe(30);
  });

  it('a past month has no forecast', () => {
    expect(forecastDays('2026-12-03', '2026-11')).toBeNull();
  });

  it('a future month uses the shortest period that reaches its last day', () => {
    expect(forecastDays('2026-12-03', '2027-01')).toBe(60);
    expect(forecastDays('2026-12-03', '2027-02')).toBe(90);
  });

  it('a month past 90 days is not reached', () => {
    expect(forecastDays('2026-12-03', '2027-04')).toBeNull();
  });
});

describe('projectedSavingsCents', () => {
  const posted = { income: 5000, expense: -3000 };

  it('the current month: what is posted plus the recurrences, payroll and invoices still to come in it', () => {
    const events = [
      event({ source: 'recurrence', amount: -400 }),
      event({ source: 'invoice', amount: -1200.5 }),
      event({ source: 'payroll', amount: 800 }),
    ];
    expect(projectedSavingsCents({ ...posted, events, today: '2026-12-03', month: '2026-12' })).toBe(500000 - 300000 - 40000 - 120050 + 80000);
  });

  it('leaves out pending entries (already posted), reserves and events of other months', () => {
    const events = [
      event({ source: 'pending', amount: -100 }),
      event({ source: 'reserve', amount: -200 }),
      event({ source: 'recurrence', amount: -300, date: '2027-01-05' }),
    ];
    expect(projectedSavingsCents({ ...posted, events, today: '2026-12-03', month: '2026-12' })).toBe(200000);
  });

  it('a past month is only what was posted', () => {
    const events = [event({ source: 'recurrence', amount: -400, date: '2026-11-20' })];
    expect(projectedSavingsCents({ ...posted, events, today: '2026-12-03', month: '2026-11' })).toBe(200000);
  });

  it('takes the expense as a positive or negative number alike', () => {
    expect(projectedSavingsCents({ income: 100, expense: 30, events: [], today: '2026-12-03', month: '2026-12' })).toBe(7000);
  });
});
