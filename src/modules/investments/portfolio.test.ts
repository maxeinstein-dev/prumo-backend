import { describe, expect, it } from 'vitest';

import type { CalcMovement, MovementType } from './investments.calc.js';
import { buildPortfolio, sharesPct, type PortfolioPositionInput } from './portfolio.js';
import { SEEDED_TAX_RATES } from './tax-rates.fixture.js';

// Invented data only.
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
  assetClass: 'REAL_ESTATE_FUND',
  ticker: 'TEST11',
  name: 'Fundo Exemplo',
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

/** The worked example of specs/investimentos-carteira.md, section 4. */
const example = () =>
  pos(
    {
      id: 'p1',
      quantity: 50,
      avgPrice: 98.5,
      movements: [
        mv('OPENING', '2026-01-10', 500000, 50),
        mv('BUY', '2026-02-10', 91000, 10),
        mv('SELL', '2026-03-10', 105000, 10),
        mv('INCOME', '2026-04-10', 30000),
      ],
    },
    471000, // 50 x 94,20
    492500, // 50 x 98,50
  );

describe('sharesPct: one decimal, always adding up to 100,0', () => {
  it('three equal parts: the remainder goes to the first of the largest', () => {
    expect(sharesPct([1, 1, 1])).toEqual([33.4, 33.3, 33.3]);
  });
  it('the remainder goes to the largest value', () => {
    const shares = sharesPct([3001660, 1115000, 740505]);
    expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 9);
    expect(shares).toEqual([61.8, 23, 15.2]);
  });
  it('a zero part stays zero; an empty or all-zero list is all zeros', () => {
    expect(sharesPct([5, 0, 5])).toEqual([50, 0, 50]);
    expect(sharesPct([0, 0])).toEqual([0, 0]);
    expect(sharesPct([])).toEqual([]);
  });
});

describe('figures of one position (the worked example of the spec)', () => {
  const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [example()] });
  const f = p.groups.find((g) => g.group === 'VARIABLE_INCOME')!.classes.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!.positions[0]!;

  it('contributed 5.910,00, withdrawn 1.050,00, income 300,00', () => {
    expect(f).toMatchObject({ contributedCents: 591000, withdrawnCents: 105000, incomeCents: 30000 });
  });
  it('profit = value + withdrawn + income - contributed = 150,00', () => {
    expect(f.profitCents).toBe(15000);
  });
  it('capital gain = profit - income = -150,00: unrealized -215,00 and realized +65,00', () => {
    expect(f).toMatchObject({ capitalGainCents: -15000, unrealizedCents: -21500, realizedCents: 6500 });
  });
  it('variation is price only: 4.710 / 4.925 - 1 = -4,4%', () => {
    expect(f.variationPct).toBe(-4.4);
  });
  it('return counts income and sales: 150 / 5.910 = 2,5%', () => {
    expect(f.returnPct).toBe(2.5);
  });
  it('the income of the last 12 months counts up to the day asked', () => {
    expect(f.income12mCents).toBe(30000);
    const later = buildPortfolio({ asOf: '2027-04-10', cashCents: 0, positions: [example()] });
    expect(later.summary.income12mCents).toBe(0); // 2026-04-10 is exactly one year before: outside
    expect(later.summary.incomeCents).toBe(30000);
  });
});

describe('funds without income (carteira L6, spec 4.10)', () => {
  const fund = (id: string, opening: string, incomes: string[] = [], over: Partial<PortfolioPositionInput> = {}) =>
    pos({ id, ticker: id.toUpperCase(), movements: [mv('OPENING', opening, 100000, 10), ...incomes.map((d) => mv('INCOME', d, 500))], ...over }, 100000, 100000);
  const warn = (positions: PortfolioPositionInput[], asOf: string) =>
    buildPortfolio({ asOf, cashCents: 0, positions }).incomeWarnings.map((w) => [w.positionId, w.lastIncomeDate, w.since]);

  it('a fund held for more than 45 days with no income in the last 45 is listed, with its last income', () => {
    // last income 2026-10-20: on 2026-12-05 it is 46 days old
    expect(warn([fund('f1', '2026-06-01', ['2026-09-15', '2026-10-20'])], '2026-12-05')).toEqual([['f1', '2026-10-20', '2026-10-20']]);
  });
  it('45 days is still fine; the 46th day is not', () => {
    expect(warn([fund('f1', '2026-06-01', ['2026-10-20'])], '2026-12-04')).toEqual([]);
  });
  it('a fund that never paid counts from its first movement, and a young one is left alone', () => {
    expect(warn([fund('f1', '2026-10-20')], '2026-12-05')).toEqual([['f1', null, '2026-10-20']]);
    expect(warn([fund('f2', '2026-10-21')], '2026-12-05')).toEqual([]);
  });
  it('an income today clears the warning', () => {
    expect(warn([fund('f1', '2026-06-01', ['2026-12-05'])], '2026-12-05')).toEqual([]);
  });
  it('stocks, fixed income and closed positions are never listed', () => {
    const stock = fund('s1', '2026-01-01', [], { assetClass: 'STOCK' });
    const fixed = fund('r1', '2026-01-01', [], { assetClass: 'FIXED_INCOME', kind: 'FIXED_INCOME' });
    const closed = fund('c1', '2026-01-01', [], { closedAt: '2026-03-01' });
    expect(warn([stock, fixed, closed], '2026-12-05')).toEqual([]);
  });
});

describe('the plan in the portfolio (carteira L4)', () => {
  // value 10.000,00: 7.000 in fixed income, 3.000 in real-estate funds
  const fixed = pos({ id: 'f', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, movements: [mv('OPENING', '2026-01-01', 700000)] }, 700000, 700000);
  const fund = pos({ id: 'r', movements: [mv('OPENING', '2026-01-01', 300000, 30)] }, 300000, 300000);
  const plan = { TREASURY: 20, FIXED_INCOME: 35, REAL_ESTATE_FUND: 25, STOCK: 20 };

  it('each class carries its planned share, its status and what is missing', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, fund], plan });
    const by = Object.fromEntries(p.groups.flatMap((g) => g.classes).map((c) => [c.assetClass, [c.plannedPct, c.status, c.missingCents]]));
    expect(by).toEqual({
      TREASURY: [20, 'BELOW', 200000],
      FIXED_INCOME: [35, 'ABOVE', 0],
      REAL_ESTATE_FUND: [25, 'ABOVE', 0],
      STOCK: [20, 'BELOW', 200000],
    });
  });

  it('the planned share of a group is the sum of its classes', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, fund], plan });
    expect(p.groups.map((g) => [g.group, g.plannedPct])).toEqual([
      ['FIXED_INCOME', 55],
      ['VARIABLE_INCOME', 45],
    ]);
    expect(p.hasPlan).toBe(true);
  });

  it('without a plan: no planned share and no status anywhere', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, fund] });
    expect(p.hasPlan).toBe(false);
    expect(p.groups.every((g) => g.plannedPct === null)).toBe(true);
    expect(p.groups.flatMap((g) => g.classes).every((c) => c.plannedPct === null && c.status === null && c.missingCents === 0)).toBe(true);
  });

  it('a class left out of the plan is planned at zero; "other" has no plan', () => {
    const other = pos({ id: 'o', assetClass: 'OTHER', ticker: 'TEST3', movements: [mv('OPENING', '2026-01-01', 100, 1)] }, 100, 100);
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, fund, other], plan: { FIXED_INCOME: 70, REAL_ESTATE_FUND: 30 } });
    const classes = p.groups.flatMap((g) => g.classes);
    expect(classes.find((c) => c.assetClass === 'STOCK')).toMatchObject({ plannedPct: 0, status: 'ON' });
    expect(classes.find((c) => c.assetClass === 'OTHER')).toMatchObject({ plannedPct: null, status: null });
    expect(p.groups.find((g) => g.group === 'OTHER')!.plannedPct).toBeNull();
  });
});

describe('the portfolio', () => {
  const cdb = pos(
    { id: 'p2', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'CDB Exemplo', indexer: 'CDI', rate: 110, movements: [mv('OPENING', '2026-02-01', 600000)] },
    684000,
    600000,
  );
  cdb.valuation = { ...cdb.valuation, valueMark: 'ESTIMATED', estimated: true };
  const closed = pos(
    { id: 'p3', ticker: 'VELH11', closedAt: '2026-06-30', movements: [mv('OPENING', '2025-11-03', 150000, 15), mv('INCOME', '2026-01-15', 7200), mv('SELL', '2026-06-30', 162000, 15)] },
    0,
    0,
  );
  const p = buildPortfolio({ asOf: ASOF, cashCents: 3820, positions: [example(), cdb, closed] });

  it('value and cost are of the open positions; the cash is apart', () => {
    expect(p.summary).toMatchObject({ valueCents: 1155000, costCents: 1092500, cashCents: 3820, positionsCount: 2 });
    expect(p.summary.variationPct).toBe(5.7); // 1.155.000 / 1.092.500 - 1
  });

  it('a closed position leaves the value but keeps its profit: 1.620 + 72 - 1.500 = 192', () => {
    // example 150,00 + CDB 840,00 + closed 192,00
    expect(p.summary.profitCents).toBe(15000 + 84000 + 19200);
    expect(p.summary.incomeCents).toBe(30000 + 7200);
    expect(p.summary.capitalGainCents).toBe(p.summary.profitCents - p.summary.incomeCents);
    expect(p.summary.capitalGainCents).toBe(p.summary.unrealizedCents + p.summary.realizedCents);
  });

  it('closed positions are not listed nor counted, but count in the figures of their class', () => {
    const fii = p.groups.find((g) => g.group === 'VARIABLE_INCOME')!.classes.find((c) => c.assetClass === 'REAL_ESTATE_FUND')!;
    expect(fii.positions.map((x) => x.id)).toEqual(['p1']);
    expect(fii.positionsCount).toBe(1);
    expect(fii.profitCents).toBe(15000 + 19200);
  });

  it('groups: fixed income (treasury, fixed income) and variable income (real-estate funds, stocks), empty classes included', () => {
    expect(p.groups.map((g) => [g.group, g.classes.map((c) => c.assetClass)])).toEqual([
      ['FIXED_INCOME', ['TREASURY', 'FIXED_INCOME']],
      ['VARIABLE_INCOME', ['REAL_ESTATE_FUND', 'STOCK']],
    ]);
    const stock = p.groups[1]!.classes[1]!;
    expect(stock).toMatchObject({ positionsCount: 0, valueCents: 0, sharePct: 0, variationPct: null, returnPct: null, positions: [] });
  });

  it('"other" shows up as a group of its own only when a position is there', () => {
    const withOther = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [example(), pos({ id: 'p9', assetClass: 'OTHER', ticker: 'TEST3', movements: [mv('OPENING', '2026-05-05', 10000, 10)] }, 10000, 10000)] });
    expect(withOther.groups.map((g) => g.group)).toEqual(['FIXED_INCOME', 'VARIABLE_INCOME', 'OTHER']);
  });

  it('shares: of the class and of the position in the portfolio, and of the position inside its class, each adding up to 100,0', () => {
    const classes = p.groups.flatMap((g) => g.classes);
    expect(classes.map((c) => [c.assetClass, c.sharePct])).toEqual([
      ['TREASURY', 0],
      ['FIXED_INCOME', 59.2], // 684.000 / 1.155.000
      ['REAL_ESTATE_FUND', 40.8],
      ['STOCK', 0],
    ]);
    expect(p.groups.map((g) => g.sharePct)).toEqual([59.2, 40.8]);
    const positions = classes.flatMap((c) => c.positions);
    expect(positions.map((x) => [x.id, x.sharePct, x.shareInClassPct])).toEqual([
      ['p2', 59.2, 100],
      ['p1', 40.8, 100],
    ]);
  });

  it('says when something is estimated or has no quote, and since when the history goes', () => {
    expect(p.summary.hasEstimates).toBe(true);
    expect(p.summary.hasNoQuote).toBe(false);
    expect(p.since).toBe('2025-11-03');
    expect(p.asOf).toBe(ASOF);
  });

  it('an empty portfolio has zeros and no percentages', () => {
    const empty = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [] });
    expect(empty.summary).toMatchObject({ valueCents: 0, costCents: 0, profitCents: 0, variationPct: null, returnPct: null, positionsCount: 0 });
    expect(empty.since).toBeNull();
    expect(empty.groups.flatMap((g) => g.classes).every((c) => c.sharePct === 0)).toBe(true);
  });

  it('sums cents, never floats: 0,10 + 0,20 of income is 0,30', () => {
    const tiny = buildPortfolio({
      asOf: ASOF,
      cashCents: 0,
      positions: [pos({ id: 'a', movements: [mv('OPENING', '2026-01-01', 1000, 1), mv('INCOME', '2026-02-01', 10), mv('INCOME', '2026-03-01', 20)] }, 1000, 1000)],
    });
    expect(tiny.summary.incomeCents).toBe(30);
    expect(tiny.summary.profitCents).toBe(30);
  });
});

describe('IR estimado e líquido (carteira L15)', () => {
  // CDB of 1.000,00 applied 200 days before ASOF, worth 1.100,00: IR of 20,00 (20%). LCA alike: exempt.
  const cdb = pos({ id: 'cdb', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'CDB Banco Exemplo', movements: [mv('OPENING', '2026-05-21', 100000)] }, 110000, 100000);
  const lca = pos({ id: 'lca', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'LCA Banco Verde', movements: [mv('OPENING', '2026-05-21', 100000)] }, 110000, 100000);
  const fund = pos({ id: 'r', movements: [mv('OPENING', '2026-01-01', 100000, 10), mv('SELL', '2026-12-01', 66000, 5)] }, 50000, 50000);

  it('each fixed-income position carries its tax; the stock exchange has none (taxed only on the sale)', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [cdb, lca, fund], taxRates: SEEDED_TAX_RATES });
    const all = p.groups.flatMap((g) => g.classes).flatMap((c) => c.positions);
    const byId = Object.fromEntries(all.map((x) => [x.id, x]));
    expect(byId.cdb!.tax).toMatchObject({ estimatedCents: 2000, ratePct: 20, days: 200, exempt: false });
    expect(byId.cdb!.netValueCents).toBe(108000);
    expect(byId.lca!.tax).toMatchObject({ estimatedCents: 0, exempt: true });
    expect(byId.r!.tax).toBeNull();
    expect(byId.r!.netValueCents).toBe(50000);
  });

  it('a title that matures before its rate drops shows no next rate', () => {
    const short = { ...cdb, maturityDate: '2026-12-31' };
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [short], taxRates: SEEDED_TAX_RATES });
    expect(p.groups.flatMap((g) => g.classes).flatMap((c) => c.positions)[0]!.tax!.nextRate).toBeNull();
  });

  it('the summary and the classes have the gross and, next to it, the net of the estimated tax', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [cdb, lca, fund], taxRates: SEEDED_TAX_RATES });
    expect(p.summary).toMatchObject({ valueCents: 270000, estimatedTaxCents: 2000, netValueCents: 268000 });
    expect(p.summary.netProfitCents).toBe(p.summary.profitCents - 2000);
    const fixedClass = p.groups.flatMap((g) => g.classes).find((c) => c.assetClass === 'FIXED_INCOME')!;
    expect(fixedClass).toMatchObject({ estimatedTaxCents: 2000, netValueCents: 218000 });
  });

  it('the DARF of the sales with gain comes with the portfolio', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [cdb, lca, fund], taxRates: SEEDED_TAX_RATES });
    // 5 quotas at 100,00 sold for 660,00: gain 160,00, 20% = 32,00, due on the last business day of January
    expect(p.darf).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 3200, gainCents: 16000, tickers: ['TEST11'] }]);
  });

  it('without the table no tax is invented: zero tax, net equals gross, no DARF', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [cdb, fund] });
    expect(p.summary).toMatchObject({ estimatedTaxCents: 0, netValueCents: p.summary.valueCents, netProfitCents: p.summary.profitCents });
    expect(p.darf).toEqual([]);
    expect(p.hasTaxTable).toBe(false);
  });
});

describe('taxas da renda fixa (carteira L18)', () => {
  const MARKET = { cdiDailyPct: 0.05, selicDailyPct: 0.049, ipca12mPct: 4 };
  const lca = pos(
    { id: 'lca', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'LCA Banco Verde', indexer: 'CDI', rate: 92, maturityDate: '2027-10-03', movements: [mv('OPENING', '2026-05-21', 100000)] },
    110000,
    100000,
  );
  const fund = pos({ id: 'r', movements: [mv('OPENING', '2026-01-01', 100000, 10)] }, 100000, 100000);

  it('each open fixed-income position carries its equivalent CDB and the value at the maturity; the stock exchange has none', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [lca, fund], taxRates: SEEDED_TAX_RATES, marketLevels: MARKET });
    const all = p.groups.flatMap((g) => g.classes).flatMap((c) => c.positions);
    const byId = Object.fromEntries(all.map((x) => [x.id, x]));
    // 300 days to the maturity: IR of a CDB 20%, 92 / 0,8 = 115
    expect(byId.lca!.rates).toMatchObject({ equivalentCdiPct: 115, exempt: true, remainingDays: 300, irRatePct: 20 });
    expect(byId.lca!.rates!.maturity!.netCents).toBe(byId.lca!.rates!.maturity!.grossCents);
    expect(byId.r!.rates).toBeNull();
  });

  it('without the levels nothing is shown', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [lca], taxRates: SEEDED_TAX_RATES });
    expect(p.groups.flatMap((g) => g.classes).flatMap((c) => c.positions)[0]!.rates).toBeNull();
  });
});

describe('the new classes in the portfolio (P43 L1)', () => {
  const fixed = pos({ id: 'f', kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, movements: [mv('OPENING', '2026-01-01', 700000)] }, 700000, 700000);
  const etf = pos({ id: 'e', assetClass: 'ETF', ticker: 'BOVA11', name: 'ETF Exemplo', movements: [mv('OPENING', '2026-01-01', 300000, 30)] }, 300000, 300000);
  const classesOf = (p: ReturnType<typeof buildPortfolio>) => p.groups.flatMap((g) => g.classes);

  it('an ETF shows as its own class, in variable income, with its slice of the portfolio', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, etf] });
    const variable = p.groups.find((g) => g.group === 'VARIABLE_INCOME')!;
    expect(variable.classes.map((c) => c.assetClass)).toContain('ETF');
    expect(classesOf(p).find((c) => c.assetClass === 'ETF')).toMatchObject({ valueCents: 300000, sharePct: 30, positionsCount: 1 });
    expect(variable.sharePct).toBe(30);
  });
  it('a new class with no position and no plan does not clutter the screen', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed], plan: { FIXED_INCOME: 100 } });
    expect(classesOf(p).map((c) => c.assetClass)).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
  });
  it('planned above 0, a new class shows even with nothing in it, and is below the plan', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed], plan: { FIXED_INCOME: 90, CRYPTO: 10 } });
    expect(classesOf(p).find((c) => c.assetClass === 'CRYPTO')).toMatchObject({ plannedPct: 10, status: 'BELOW', missingCents: 70000 });
  });
  it('planned at 0 with nothing in it: no "below" warning (on the plan)', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, etf], plan: { FIXED_INCOME: 70, STOCK: 30, ETF: 0, BDR: 0, CRYPTO: 0 } });
    const by = Object.fromEntries(classesOf(p).map((c) => [c.assetClass, c]));
    expect(by.BDR).toBeUndefined(); // no position, planned 0: not listed
    expect(classesOf(p).every((c) => c.status !== 'BELOW' || c.plannedPct! > 0)).toBe(true);
  });
  it('money in a class planned at 0 is above the plan, with how much, and not a "below" anywhere for it', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, etf], plan: { FIXED_INCOME: 70, STOCK: 30, ETF: 0 } });
    const e = classesOf(p).find((c) => c.assetClass === 'ETF')!;
    expect(e).toMatchObject({ plannedPct: 0, status: 'ABOVE', missingCents: 0, aboveCents: 300000 });
    // The other classes carry the field too: zero when not above.
    expect(classesOf(p).find((c) => c.assetClass === 'FIXED_INCOME')).toMatchObject({ aboveCents: 0 });
  });
  it('a class left out of a plan that exists counts as planned at 0 (the same as 0 typed)', () => {
    const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [fixed, etf], plan: { FIXED_INCOME: 100 } });
    expect(classesOf(p).find((c) => c.assetClass === 'ETF')).toMatchObject({ plannedPct: 0, status: 'ABOVE', aboveCents: 300000 });
  });
});
