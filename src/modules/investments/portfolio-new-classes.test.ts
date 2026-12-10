import { describe, expect, it } from 'vitest';

import type { CalcMovement, MovementType } from './investments.calc.js';
import { buildBenchmarks } from './portfolio-benchmarks.js';
import { buildPortfolio, type PortfolioPositionInput } from './portfolio.js';

// P43 L3: what the ETF, BDR and Crypto classes do in the figures of the portfolio. Invented data only.
let seq = 0;
const mv = (type: MovementType, date: string, amountCents: number, quantity: number | null = null): CalcMovement => ({
  id: `m${++seq}`,
  type,
  date,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
  quantity,
  amountCents,
});

const pos = (over: Partial<PortfolioPositionInput> & Pick<PortfolioPositionInput, 'id' | 'movements'>, valueCents: number, costCents: number): PortfolioPositionInput => ({
  accountId: 'acc-1',
  accountName: 'Corretora Exemplo',
  kind: 'STOCK_EXCHANGE',
  assetClass: 'STOCK',
  ticker: 'TEST3',
  name: 'Ativo Exemplo',
  indexer: null,
  rate: null,
  maturityDate: null,
  closedAt: null,
  quantity: null,
  avgPrice: null,
  valuation: { valueCents, costCents, valueMark: 'MARKET', valueDate: '2026-12-04', estimated: false, noQuote: false, lastQuote: null },
  ...over,
});

const ASOF = '2026-12-07';
const classesOf = (p: ReturnType<typeof buildPortfolio>) => p.groups.flatMap((g) => g.classes);

// Eight classes at once: 1.000.000 in total, each with its own sector typed on the variable-income ones.
const everything = () => [
  pos({ id: 'td', kind: 'FIXED_INCOME', assetClass: 'TREASURY', ticker: null, name: 'Tesouro Exemplo', movements: [mv('OPENING', '2026-01-01', 200000)] }, 200000, 200000),
  pos({ id: 'rf', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'CDB Exemplo', movements: [mv('OPENING', '2026-01-01', 300000)] }, 300000, 300000),
  pos({ id: 'fii', assetClass: 'REAL_ESTATE_FUND', ticker: 'TEST11', sector: 'Logística', movements: [mv('OPENING', '2026-01-01', 100000, 10), mv('INCOME', '2026-06-01', 5000)] }, 100000, 100000),
  pos({ id: 'acao', assetClass: 'STOCK', ticker: 'TEST3', sector: 'Bancos', movements: [mv('OPENING', '2026-01-01', 100000, 10)] }, 150000, 100000),
  pos({ id: 'etf', assetClass: 'ETF', ticker: 'BOVA11', sector: 'Indice', movements: [mv('OPENING', '2026-01-01', 100000, 10), mv('INCOME', '2026-06-01', 2000)] }, 120000, 100000),
  pos({ id: 'bdr', assetClass: 'BDR', ticker: 'TEST34', sector: 'Tecnologia', movements: [mv('OPENING', '2026-01-01', 50000, 5)] }, 60000, 50000),
  pos({ id: 'btc', kind: 'CRYPTO', assetClass: 'CRYPTO', ticker: 'BTC', name: 'Bitcoin', movements: [mv('OPENING', '2026-01-01', 50000, 0.001)] }, 70000, 50000),
];

describe('the new classes in the figures of the portfolio (P43 L3)', () => {
  const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: everything(), plan: { TREASURY: 20, FIXED_INCOME: 30, REAL_ESTATE_FUND: 20, STOCK: 30, ETF: 0, BDR: 0, CRYPTO: 0 } });
  const by = Object.fromEntries(classesOf(p).map((c) => [c.assetClass, c]));

  it('the allocation lists the eight classes and adds up to exactly 100,0', () => {
    expect(classesOf(p).map((c) => c.assetClass)).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK', 'ETF', 'BDR', 'CRYPTO']);
    expect(classesOf(p).reduce((s, c) => s + c.sharePct, 0)).toBeCloseTo(100, 9);
    expect(by.CRYPTO!.sharePct).toBe(7);
  });

  it('each class has its own return, and the total is the sum of all of them', () => {
    expect(by.ETF).toMatchObject({ valueCents: 120000, contributedCents: 100000, incomeCents: 2000, profitCents: 22000, returnPct: 22 });
    expect(by.BDR).toMatchObject({ profitCents: 10000, returnPct: 20 });
    expect(by.CRYPTO).toMatchObject({ profitCents: 20000, returnPct: 40, incomeCents: 0 });
    const sum = classesOf(p).reduce((s, c) => s + c.profitCents, 0);
    expect(p.summary.profitCents).toBe(sum);
    expect(p.summary.contributedCents).toBe(900000);
  });

  it('income: an ETF counts its income in the class and in the portfolio, a coin has none', () => {
    expect(p.summary.incomeCents).toBe(7000);
    expect(by.ETF!.income12mCents).toBe(2000);
    expect(by.CRYPTO!.income12mCents).toBe(0);
  });

  it('the plan at 0 shows the new classes as above the plan, never below', () => {
    for (const c of ['ETF', 'BDR', 'CRYPTO'] as const) expect(by[c]).toMatchObject({ plannedPct: 0, status: 'ABOVE', missingCents: 0 });
    expect(by.CRYPTO!.aboveCents).toBe(70000);
  });

  it('the "no income lately" warning is only for real-estate funds: an ETF with no income is never listed', () => {
    const quiet = pos({ id: 'quiet', assetClass: 'ETF', ticker: 'BOVA11', movements: [mv('OPENING', '2026-01-01', 100000, 10)] }, 100000, 100000);
    expect(buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [quiet] }).incomeWarnings).toEqual([]);
  });
});

describe('the view by sector (P43 L3): only stocks and real-estate funds, plus fixed income', () => {
  const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: everything() });

  it('ETF, BDR and crypto are out, even when a sector is typed, and out of "no sector" too', () => {
    expect(p.bySector.map((s) => [s.sector, s.valueCents, s.positionsCount])).toEqual([
      ['Renda fixa', 500000, 2],
      ['Bancos', 150000, 1],
      ['Logística', 100000, 1],
    ]);
    expect(p.bySector.some((s) => s.sector === null)).toBe(false);
  });

  it('the shares add up to 100,0 over what is in the view, not over the whole portfolio', () => {
    expect(p.bySector.map((s) => s.sharePct)).toEqual([66.7, 20, 13.3]);
    expect(p.bySector.reduce((s, x) => s + x.sharePct, 0)).toBeCloseTo(100, 9);
  });

  it('a portfolio of only the new classes has no sectors at all', () => {
    const only = everything().filter((x) => ['etf', 'bdr', 'btc'].includes(x.id));
    expect(buildPortfolio({ asOf: ASOF, cashCents: 0, positions: only }).bySector).toEqual([]);
  });

  it('a stock or fund with no sector still falls in "no sector"', () => {
    const noSector = [...everything(), pos({ id: 'x', assetClass: 'STOCK', ticker: 'TEST4', movements: [mv('OPENING', '2026-01-01', 10000, 1)] }, 10000, 10000)];
    expect(buildPortfolio({ asOf: ASOF, cashCents: 0, positions: noSector }).bySector.find((s) => s.sector === null)).toMatchObject({ valueCents: 10000, positionsCount: 1 });
  });
});

describe('the comparison with the indexes (P43 L3): the portfolio as a whole, no index for the new classes', () => {
  const positions = [
    { id: 'a', movements: [mv('OPENING', '2025-06-01', 100000)] },
    { id: 'c', movements: [mv('OPENING', '2025-06-01', 100000)] },
  ];
  const valueAt = (position: { id: string }) => ({ valueCents: position.id === 'c' ? 200000 : 100000, costCents: 100000, noQuote: false, estimated: false });
  const classOf = (id: string) => (id === 'c' ? ('CRYPTO' as const) : ('FIXED_INCOME' as const));
  const b = buildBenchmarks({ positions, valueAt, today: '2026-12-07', classOf, cdi: [], ibov: [] });

  it('the total is the return of everything the portfolio holds, coin included, whatever the class', () => {
    expect(b.total.sinceStart).toMatchObject({ benchmark: 'CDI' });
    const withoutCoin = buildBenchmarks({ positions: positions.slice(0, 1), valueAt, today: '2026-12-07', classOf, cdi: [], ibov: [] });
    expect(b.total.sinceStart!.pct).toBeGreaterThan(withoutCoin.total.sinceStart!.pct);
    const allStock = buildBenchmarks({ positions, valueAt, today: '2026-12-07', classOf: () => 'STOCK', cdi: [], ibov: [] });
    expect(allStock.total).toEqual(b.total);
  });

  it('the comparison by class lists only classes with an index: crypto, ETF and BDR have none', () => {
    expect(b.byClass.map((x) => x.assetClass)).toEqual(['FIXED_INCOME']);
  });
});
