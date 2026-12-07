import { describe, expect, it } from 'vitest';
import { buildIncome, type IncomePosition } from './portfolio-income.js';

// Invented data only.
const TODAY = '2026-12-07';
let seq = 0;
const inc = (date: string, amountCents: number) => ({ id: `m${++seq}`, type: 'INCOME' as const, date, amountCents });
const buy = (date: string, amountCents: number) => ({ id: `m${++seq}`, type: 'BUY' as const, date, amountCents });

const pos = (id: string, label: string, movements: IncomePosition['movements']): IncomePosition => ({ id, label, assetClass: 'REAL_ESTATE_FUND', movements });

describe('buildIncome: income month by month and the map (carteira L13)', () => {
  const positions = [
    pos('a', 'TEST11', [buy('2025-10-02', 100000), inc('2025-11-14', 999), inc('2025-12-15', 3400), inc('2026-06-15', 3800), inc('2026-12-05', 4200)]),
    pos('b', 'MOCK11', [buy('2026-05-02', 50000), inc('2026-06-20', 640), inc('2026-12-06', 680), inc('2026-12-20', 7777)]),
    pos('c', 'DEMO11', [buy('2026-01-10', 30000)]),
  ];

  it('12m: the current month and the 11 before it, oldest first, zero where nothing was paid', () => {
    const r = buildIncome({ positions, today: TODAY, period: '12m' });
    expect(r.months.map((m) => m.month)).toEqual([
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12',
    ]);
    expect(r.months.find((m) => m.month === '2026-06')!.totalCents).toBe(4440);
    expect(r.months.find((m) => m.month === '2026-03')!.totalCents).toBe(0);
    expect(r.short).toBe(false);
  });

  it('the month of an income is the month of its date; income after today is out', () => {
    const r = buildIncome({ positions, today: TODAY, period: '12m' });
    expect(r.months.at(-1)).toEqual({
      month: '2026-12',
      totalCents: 4880,
      payers: [
        { positionId: 'a', label: 'TEST11', amountCents: 4200 },
        { positionId: 'b', label: 'MOCK11', amountCents: 680 },
      ],
    });
  });

  it('the last 12 months: total (= the sum of the 12 bars), monthly average and the month that paid most', () => {
    const r = buildIncome({ positions, today: TODAY, period: '12m' });
    const bars = r.months.reduce((s, m) => s + m.totalCents, 0);
    expect(r.last12m.totalCents).toBe(bars);
    expect(r.last12m.totalCents).toBe(9320);
    expect(r.last12m.averageCents).toBe(777); // 9320 / 12 = 776,67
    expect(r.last12m.best).toEqual({ month: '2026-12', totalCents: 4880 });
  });

  it('the map: one row per asset that paid in the 12 months, largest first, null where it did not pay', () => {
    const r = buildIncome({ positions, today: TODAY, period: '12m' });
    expect(r.map.months).toEqual(r.months.map((m) => m.month));
    expect(r.map.rows.map((x) => x.label)).toEqual(['TEST11', 'MOCK11']);
    const a = r.map.rows[0]!;
    expect(a.totalCents).toBe(8000);
    expect(a.cells).toHaveLength(12);
    expect(a.cells[0]).toBeNull();
    expect(a.cells[5]).toBe(3800);
    expect(a.cells[11]).toBe(4200);
  });

  it('the map is always the last 12 months, whatever period the bars show', () => {
    const r = buildIncome({ positions, today: TODAY, period: 'start' });
    expect(r.map.months[0]).toBe('2026-01');
    expect(r.map.months).toHaveLength(12);
  });

  it('start: from the month of the first movement; a longer period than the history is marked short', () => {
    const start = buildIncome({ positions, today: TODAY, period: 'start' });
    expect(start.months[0]!.month).toBe('2025-10');
    expect(start.months).toHaveLength(15);
    expect(start.months[1]!.totalCents).toBe(999);
    expect(start.short).toBe(false);
    const long = buildIncome({ positions, today: TODAY, period: '24m' });
    expect(long.months).toHaveLength(15);
    expect(long.short).toBe(true);
    expect(long.since).toBe('2025-11-14');
  });

  it('a month that paid the same as an earlier one: the latest is the best', () => {
    const r = buildIncome({ positions: [pos('a', 'TEST11', [inc('2026-03-10', 500), inc('2026-08-10', 500)])], today: TODAY, period: '12m' });
    expect(r.last12m.best).toEqual({ month: '2026-08', totalCents: 500 });
  });

  it('nothing paid: zero bars, no best month, an empty map', () => {
    const r = buildIncome({ positions: [pos('c', 'DEMO11', [buy('2026-01-10', 30000)])], today: TODAY, period: '12m' });
    expect(r.last12m).toEqual({ totalCents: 0, averageCents: 0, best: null });
    expect(r.map.rows).toEqual([]);
    expect(r.since).toBeNull();
  });

  it('no position at all: no bars', () => {
    const r = buildIncome({ positions: [], today: TODAY, period: '12m' });
    expect(r.months).toEqual([]);
    expect(r.map.rows).toEqual([]);
  });
});
