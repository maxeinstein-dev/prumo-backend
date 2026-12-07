import { describe, expect, it } from 'vitest';

import type { CalcMovement, MovementType } from './investments.calc.js';
import { buildEvolution, periodReturns, type EvolutionPosition, type ValueAt } from './portfolio-evolution.js';

// Invented data only.
let seq = 0;
const mv = (type: MovementType, date: string, amountCents: number): CalcMovement => ({
  id: `m${++seq}`,
  type,
  date,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
  quantity: null,
  amountCents,
});

/**
 * A fake valuation: the cost on a day is what was applied minus what was sold up to it, and the value is the cost times
 * the factor of the month of the day (1 when not given). Enough to drive the series and the returns exactly.
 */
type Fake = EvolutionPosition & { factors?: Record<string, number> };
const pos = (id: string, movements: CalcMovement[], factors: Record<string, number> = {}): Fake => ({ id, movements, factors });
const valueAt: ValueAt = (p, day) => {
  let cost = 0;
  for (const m of p.movements) {
    if (m.date > day) continue;
    if (m.type === 'SELL') cost -= m.amountCents;
    else if (m.type !== 'INCOME') cost += m.amountCents;
  }
  const factor = (p as Fake).factors?.[day.slice(0, 7)] ?? 1;
  return { valueCents: Math.round(cost * factor), costCents: cost, noQuote: false, estimated: false };
};

describe('periodReturns: Modified Dietz month by month (spec 4.6)', () => {
  it('one month, no flow: the change of the value', () => {
    const p = pos('a', [mv('OPENING', '2025-12-15', 100000)], { '2026-01': 1.05 });
    const jan = periodReturns([p], valueAt, '2026-02-10').find((r) => r.end === '2026-01-31')!;
    expect(jan.rate).toBeCloseTo(0.05, 10);
  });

  it('a big contribution on the last day of the month does not change the return of the month', () => {
    const old = pos('a', [mv('OPENING', '2025-12-15', 100000)], { '2026-01': 1.05, '2026-02': 1.05 });
    const late = pos('b', [mv('OPENING', '2026-01-31', 100000)]);
    const jan = periodReturns([old, late], valueAt, '2026-02-10').find((r) => r.end === '2026-01-31')!;
    // the simple ratio would be 5.000 / 200.000 = 2,5%
    expect(jan.rate).toBeCloseTo(0.05, 10);
  });

  it('a contribution weighs by the days it stayed in the month', () => {
    const p = pos('a', [mv('OPENING', '2026-01-01', 100000)], { '2026-01': 1.1 });
    const jan = periodReturns([p], valueAt, '2026-02-10').find((r) => r.end === '2026-01-31')!;
    // the period starts the day before the first movement: 31 days; the money stayed 30 of them
    expect(jan.rate).toBeCloseTo(10000 / ((100000 * 30) / 31), 10);
  });

  it('income counts as return: 10,00 paid on 1.000,00 that kept its value', () => {
    const p = pos('a', [mv('OPENING', '2025-12-15', 100000), mv('INCOME', '2026-01-10', 1000)]);
    const jan = periodReturns([p], valueAt, '2026-02-10').find((r) => r.end === '2026-01-31')!;
    // the income leaves the portfolio on the 10th: weight 21/31
    expect(jan.rate).toBeCloseTo(1000 / (100000 - (1000 * 21) / 31), 10);
  });

  it('the last period ends today and is not closed; the ones before are', () => {
    const p = pos('a', [mv('OPENING', '2026-01-10', 100000)]);
    const periods = periodReturns([p], valueAt, '2026-03-07');
    expect(periods.map((r) => [r.end, r.closed])).toEqual([
      ['2026-01-31', true],
      ['2026-02-28', true],
      ['2026-03-07', false],
    ]);
  });

  it('nothing held and nothing moved: a zero return, never a division by zero', () => {
    const p = pos('a', [mv('OPENING', '2026-01-10', 100000), mv('SELL', '2026-01-20', 100000), mv('OPENING', '2026-04-02', 5000)]);
    const periods = periodReturns([p], valueAt, '2026-04-10');
    expect(periods.find((r) => r.end === '2026-02-28')!.rate).toBe(0);
    expect(periods.every((r) => Number.isFinite(r.rate))).toBe(true);
  });
});

describe('buildEvolution: the returns of the screen', () => {
  it('the total chains the months: about +10,3%, then -10%, then 0% = -0,7% (the simple ratio would say -1,0%)', () => {
    const p = pos('a', [mv('OPENING', '2026-01-01', 100000)], { '2026-01': 1.1, '2026-02': 0.99, '2026-03': 0.99 });
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-03-10', period: 'start' });
    expect(e.returns.totalPct).toBe(-0.7);
    expect(e.returns.since).toBe('2026-01-01');
  });

  it('12 months stays empty without 12 whole closed months, and says from when it shows', () => {
    const recent = pos('a', [mv('OPENING', '2026-11-25', 100000)]);
    const e = buildEvolution({ positions: [recent], valueAt, today: '2026-12-07', period: '12m' });
    expect(e.returns.last12mPct).toBeNull();
    expect(e.returns.last12mAvailableFrom).toBe('2027-12');
    // November is closed, so the total exists
    expect(e.returns.totalPct).toBe(0);
  });

  it('a portfolio started on the first day of a month has that month whole', () => {
    const p = pos('a', [mv('OPENING', '2025-12-01', 100000)], { '2026-11': 1.1, '2026-12': 1.1 });
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: '12m' });
    expect(e.returns.last12mPct).toBe(10);
    expect(e.returns.last12mAvailableFrom).toBeNull();
    const dayLater = pos('b', [mv('OPENING', '2025-12-02', 100000)]);
    const e2 = buildEvolution({ positions: [dayLater], valueAt, today: '2026-12-07', period: '12m' });
    expect(e2.returns.last12mPct).toBeNull();
    expect(e2.returns.last12mAvailableFrom).toBe('2027-01');
  });

  it('12 months leaves out the current month and what is older than the window', () => {
    const p = pos('a', [mv('OPENING', '2025-06-01', 100000)], { '2025-11': 2, '2026-12': 3 });
    // November 2025 doubles and December 2025 halves back: outside the window (Dec/2025..Nov/2026) only the halving is
    // in, and the current month is out. The window: 2 -> 1 in December 2025 = -50%.
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: '12m' });
    expect(e.returns.last12mPct).toBe(-50);
  });

  it('no movement at all: no return, no history', () => {
    const e = buildEvolution({ positions: [], valueAt, today: '2026-12-07', period: '12m' });
    expect(e.returns).toEqual({ last12mPct: null, last12mAvailableFrom: null, totalPct: null, since: null });
    expect(e.points).toEqual([]);
  });

  it('only the first month, not closed yet: no total either', () => {
    const p = pos('a', [mv('OPENING', '2026-12-02', 100000)]);
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: '12m' });
    expect(e.returns.totalPct).toBeNull();
  });
});

describe('buildEvolution: the bars', () => {
  it('one point per month end from the first movement, the last one today', () => {
    const p = pos('a', [mv('OPENING', '2026-09-15', 100000)]);
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: 'start' });
    expect(e.granularity).toBe('month');
    expect(e.points.map((x) => x.date)).toEqual(['2026-09-30', '2026-10-31', '2026-11-30', '2026-12-07']);
  });

  it('applied is the cost on the day, gain is value minus cost, and the gain can be negative', () => {
    const p = pos('a', [mv('OPENING', '2026-09-15', 100000), mv('BUY', '2026-10-10', 50000)], { '2026-10': 0.9 });
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-11-07', period: 'start' });
    expect(e.points.map((x) => [x.date, x.appliedCents, x.gainCents, x.valueCents])).toEqual([
      ['2026-09-30', 100000, 0, 100000],
      ['2026-10-31', 150000, -15000, 135000],
      ['2026-11-07', 150000, 0, 150000],
    ]);
  });

  it('a month with nothing held is an empty bar, and the axis keeps it', () => {
    const p = pos('a', [mv('OPENING', '2026-01-10', 100000), mv('SELL', '2026-03-05', 100000)]);
    const q = pos('b', [mv('OPENING', '2026-06-02', 20000)]);
    const e = buildEvolution({ positions: [p, q], valueAt, today: '2026-06-20', period: 'start' });
    expect(e.points.map((x) => [x.date.slice(0, 7), x.empty])).toEqual([
      ['2026-01', false],
      ['2026-02', false],
      ['2026-03', true],
      ['2026-04', true],
      ['2026-05', true],
      ['2026-06', false],
    ]);
  });

  it('12 months is the last 12 points; a period longer than the history shows what exists and says so', () => {
    const p = pos('a', [mv('OPENING', '2024-07-10', 100000)]);
    const twelve = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: '12m' });
    expect(twelve.points).toHaveLength(12);
    expect(twelve.points[11]!.date).toBe('2026-12-07');
    expect(twelve.short).toBe(false);
    const ten = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: '120m' });
    expect(ten.points).toHaveLength(30);
    expect(ten.short).toBe(true);
    expect(buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: 'start' }).points).toHaveLength(30);
  });

  it('30 days is one point a day ending today; days before the first movement are empty', () => {
    const p = pos('a', [mv('OPENING', '2026-11-25', 100000)]);
    const e = buildEvolution({ positions: [p], valueAt, today: '2026-12-07', period: '30d' });
    expect(e.granularity).toBe('day');
    expect(e.points).toHaveLength(30);
    expect(e.points[0]!.date).toBe('2026-11-08');
    expect(e.points[29]!.date).toBe('2026-12-07');
    expect(e.points.filter((x) => x.empty).map((x) => x.date).at(-1)).toBe('2026-11-24');
    expect(e.short).toBe(true);
  });

  it('a point says when a value in it is an estimate or has no quote', () => {
    const noQuote: ValueAt = (p, day) => ({ ...valueAt(p, day), noQuote: p.id === 'b', estimated: p.id === 'a' });
    const e = buildEvolution({
      positions: [pos('a', [mv('OPENING', '2026-10-10', 100)]), pos('b', [mv('OPENING', '2026-11-10', 100)])],
      valueAt: noQuote,
      today: '2026-11-20',
      period: 'start',
    });
    expect(e.points.map((x) => [x.date, x.estimated, x.noQuote])).toEqual([
      ['2026-10-31', true, false],
      ['2026-11-20', true, true],
    ]);
  });
});
