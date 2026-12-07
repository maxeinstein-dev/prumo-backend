import { describe, expect, it } from 'vitest';

import type { AssetClass } from './investments.asset-class.js';
import type { CalcMovement, MovementType } from './investments.calc.js';
import type { QuoteRow, RateRow } from './investments.value.js';
import { annualized, buildBenchmarks, cdiAccumulated, closeVariation } from './portfolio-benchmarks.js';
import type { EvolutionPosition, ValueAt } from './portfolio-evolution.js';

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

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysInMonth = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate();

/** CDI of 1% a month, one row for every calendar day (percent per day, as the Banco Central gives it). */
function cdiOnePctAMonth(from: string, to: string): RateRow[] {
  const out: RateRow[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push({ date: d, value: (Math.pow(1.01, 1 / daysInMonth(d)) - 1) * 100 });
  return out;
}

/**
 * A fake valuation: the cost held on the day, grown by `grow` for each day d with first-movement <= d < day (money earns
 * from the day it arrives to the next). `grow(d)` = 1 + the daily rate of the day.
 */
function valuation(grow: (d: string) => number): ValueAt {
  return (p, day) => {
    let cost = 0;
    let first: string | null = null;
    for (const m of p.movements) {
      if (m.date > day) continue;
      if (first === null || m.date < first) first = m.date;
      if (m.type === 'SELL') cost -= m.amountCents;
      else if (m.type !== 'INCOME') cost += m.amountCents;
    }
    let factor = 1;
    if (first !== null) for (let d = first; d < day; d = addDays(d, 1)) factor *= grow(d);
    return { valueCents: Math.round(cost * factor), costCents: cost, noQuote: false, estimated: false };
  };
}

const TODAY = '2026-12-07';
const CDI = cdiOnePctAMonth('2024-01-01', TODAY);
const cdiOf = new Map(CDI.map((r) => [r.date, 1 + r.value / 100]));
const likeCdi = valuation((d) => cdiOf.get(d) ?? 1);
const flat = valuation(() => 1);
const pos = (id: string, movements: CalcMovement[]): EvolutionPosition => ({ id, movements });

describe('index accumulated in a window (spec L14: definitions)', () => {
  it('CDI: the product of the daily factors of the days from the start up to the day before the end', () => {
    const rates: RateRow[] = [
      { date: '2026-01-05', value: 0.05 },
      { date: '2026-01-06', value: 0.05 },
      { date: '2026-01-07', value: 0.05 },
    ];
    expect(cdiAccumulated(rates, '2026-01-05', '2026-01-07')).toBeCloseTo(1.0005 * 1.0005 - 1, 12);
  });

  it('CDI: null when the stored series starts well after the start of the window (history missing)', () => {
    const rates: RateRow[] = [{ date: '2026-03-02', value: 0.05 }];
    expect(cdiAccumulated(rates, '2026-01-05', '2026-06-01')).toBeNull();
    expect(cdiAccumulated([], '2026-01-05', '2026-06-01')).toBeNull();
  });

  it('IBOV: the change of the close, from the last close up to the start to the last close up to the end', () => {
    const closes: QuoteRow[] = [
      { date: '2026-01-02', close: 98765 },
      { date: '2026-06-30', close: 103703.25 },
      { date: '2026-12-04', close: 108641.5 },
    ];
    expect(closeVariation(closes, '2026-01-03', TODAY)).toBeCloseTo(0.1, 12);
  });

  it('IBOV: null without a close near the start of the window', () => {
    const closes: QuoteRow[] = [{ date: '2026-06-30', close: 103703.25 }, { date: '2026-12-04', close: 108641.5 }];
    expect(closeVariation(closes, '2026-01-03', TODAY)).toBeNull();
    expect(closeVariation([{ date: '2025-10-01', close: 1 }, { date: '2026-12-04', close: 2 }], '2026-01-03', TODAY)).toBeNull();
  });
});

describe('annualized return: (1 + total)^(365 / days) - 1, only past one year', () => {
  it('two years at 21% in total is 10% a year', () => {
    expect(annualized(0.21, 730)).toBeCloseTo(0.1, 10);
  });
  it('one year or less: null', () => {
    expect(annualized(0.1, 365)).toBeNull();
    expect(annualized(0.05, 200)).toBeNull();
  });
});

describe('buildBenchmarks: the portfolio against the CDI (spec section 10, check 3)', () => {
  const classOf = (): AssetClass => 'FIXED_INCOME';

  it('with the CDI at 1% a month and the portfolio earning the same, the portfolio gives 100% of the CDI', () => {
    const p = pos('a', [mv('OPENING', '2024-12-02', 123456)]);
    const b = buildBenchmarks({ positions: [p], valueAt: likeCdi, today: TODAY, classOf, cdi: CDI, ibov: [] });
    expect(b.total.last12m).not.toBeNull();
    expect(b.total.last12m!.benchmark).toBe('CDI');
    expect(b.total.last12m!.pctOfCdi).toBe(100);
    expect(b.total.last12m!.pct).toBe(b.total.last12m!.benchmarkPct);
    expect(b.total.last12m!.benchmarkPct).toBeCloseTo((Math.pow(1.01, 12) - 1) * 100, 1);
    expect(b.total.sinceStart!.pctOfCdi).toBe(100);
    expect(b.total.sinceStart!.pct).toBe(b.total.sinceStart!.benchmarkPct);
  });

  it('a portfolio that did not move gives 0% of the CDI', () => {
    const p = pos('a', [mv('OPENING', '2024-12-02', 123456)]);
    const b = buildBenchmarks({ positions: [p], valueAt: flat, today: TODAY, classOf, cdi: CDI, ibov: [] });
    expect(b.total.last12m!.pct).toBe(0);
    expect(b.total.last12m!.pctOfCdi).toBe(0);
  });

  it('the annualized return shows with more than 365 days of history and is the yearly rate of the total', () => {
    const p = pos('a', [mv('OPENING', '2024-12-02', 123456)]);
    const b = buildBenchmarks({ positions: [p], valueAt: likeCdi, today: TODAY, classOf, cdi: CDI, ibov: [] });
    expect(b.days).toBeGreaterThan(365);
    expect(b.total.annualizedPct).toBeCloseTo((Math.pow(1.01, 12) - 1) * 100, 0);
  });

  it('with less than a year: no 12 months, no annualized, but the comparison since the start', () => {
    const p = pos('a', [mv('OPENING', '2026-03-02', 123456)]);
    const b = buildBenchmarks({ positions: [p], valueAt: likeCdi, today: TODAY, classOf, cdi: CDI, ibov: [] });
    expect(b.total.last12m).toBeNull();
    expect(b.total.annualizedPct).toBeNull();
    expect(b.total.sinceStart!.pctOfCdi).toBe(100);
  });

  it('without the CDI of the window stored, the portfolio return still shows and the comparison is null', () => {
    const p = pos('a', [mv('OPENING', '2024-12-02', 123456)]);
    const b = buildBenchmarks({ positions: [p], valueAt: flat, today: TODAY, classOf, cdi: cdiOnePctAMonth('2026-11-01', TODAY), ibov: [] });
    expect(b.total.sinceStart!.pct).toBe(0);
    expect(b.total.sinceStart!.benchmarkPct).toBeNull();
    expect(b.total.sinceStart!.pctOfCdi).toBeNull();
  });

  it('no position: nothing to compare', () => {
    const b = buildBenchmarks({ positions: [], valueAt: flat, today: TODAY, classOf, cdi: CDI, ibov: [] });
    expect(b.total.last12m).toBeNull();
    expect(b.total.sinceStart).toBeNull();
    expect(b.byClass).toEqual([]);
  });
});

describe('buildBenchmarks: by type', () => {
  const classes: Record<string, AssetClass> = { cdb: 'FIXED_INCOME', fii: 'REAL_ESTATE_FUND', acao: 'STOCK', outro: 'OTHER' };
  const classOf = (id: string): AssetClass => classes[id]!;
  const ibov: QuoteRow[] = [
    { date: '2025-12-05', close: 98765 },
    { date: '2026-12-04', close: 108641.5 },
  ];
  const positions = [
    pos('cdb', [mv('OPENING', '2024-12-02', 123456)]),
    pos('fii', [mv('OPENING', '2024-12-02', 65432)]),
    pos('acao', [mv('OPENING', '2024-12-02', 43210)]),
    pos('outro', [mv('OPENING', '2024-12-02', 12345)]),
  ];

  it('fixed income and FIIs against the CDI, stocks against the IBOV; "other" is left out', () => {
    const b = buildBenchmarks({ positions, valueAt: likeCdi, today: TODAY, classOf, cdi: CDI, ibov });
    expect(b.byClass.map((c) => [c.assetClass, c.benchmark])).toEqual([
      ['FIXED_INCOME', 'CDI'],
      ['REAL_ESTATE_FUND', 'CDI'],
      ['STOCK', 'IBOV'],
    ]);
    const fii = b.byClass.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!;
    expect(fii.last12m!.pctOfCdi).toBe(100);
    const stock = b.byClass.find((c) => c.assetClass === 'STOCK')!;
    expect(stock.last12m!.benchmarkPct).toBe(10);
    expect(stock.last12m!.pctOfCdi).toBeNull();
    // the stocks earned 12,7% against 10% of the IBOV: 2,7 points above
    expect(stock.last12m!.diffPoints).toBeCloseTo(2.7, 1);
  });

  it('the IFIX has no free source: the answer says so', () => {
    const b = buildBenchmarks({ positions, valueAt: likeCdi, today: TODAY, classOf, cdi: CDI, ibov });
    expect(b.ifixAvailable).toBe(false);
  });

  it('a type with no position does not show', () => {
    const b = buildBenchmarks({ positions: positions.filter((p) => p.id === 'cdb'), valueAt: likeCdi, today: TODAY, classOf, cdi: CDI, ibov });
    expect(b.byClass.map((c) => c.assetClass)).toEqual(['FIXED_INCOME']);
  });
});
