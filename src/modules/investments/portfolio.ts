import { aboveCents, planStatus, type PlanStatus } from './allocation.js';
import type { Industry } from './analysis.js';
import type { AssetClass } from './investments.asset-class.js';
import { incomeLast12MonthsCents, type CalcMovement, type PositionKind } from './investments.calc.js';
import { titleRates, type MarketLevels, type TitleRates } from './fixed-income-rates.js';
import { darfEstimates, fixedIncomeTax, type PositionTax, type TaxRate } from './portfolio-tax.js';

/**
 * The figures of the portfolio (carteira L2, specs/investimentos-carteira.md section 4). Pure: no database, no clock.
 * Money is integer cents everywhere; percentages have one decimal.
 *
 * For any set of positions (one, a class, the whole portfolio):
 *   contributed = OPENING + BUY          withdrawn = SELL          income = INCOME
 *   value and cost come from the valuation of the open positions (a closed one is worth and costs zero)
 *   profit       = value + withdrawn + income - contributed
 *   capital gain = profit - income       unrealized = value - cost       realized = capital gain - unrealized
 *   variation    = value / cost - 1      (price only)
 *   return       = profit / contributed  (price, sales and income)
 * A closed position leaves the value and the lists but keeps counting in the profit of its class and of the portfolio.
 * For fixed income a partial redemption lowers the cost by its whole amount, so its gain shows as unrealized until the
 * title is fully redeemed; the profit does not depend on that split.
 *
 * The cash at the broker is not an asset: it is reported apart and is in no value or percentage here.
 */

export type PortfolioGroup = 'FIXED_INCOME' | 'VARIABLE_INCOME' | 'OTHER';

/** The classes of each group, in the order the screen lists them. OTHER is its own group, shown only when used. */
const GROUPS: ReadonlyArray<{ group: PortfolioGroup; classes: readonly AssetClass[] }> = [
  { group: 'FIXED_INCOME', classes: ['TREASURY', 'FIXED_INCOME'] },
  { group: 'VARIABLE_INCOME', classes: ['REAL_ESTATE_FUND', 'STOCK', 'ETF', 'BDR', 'CRYPTO'] },
  { group: 'OTHER', classes: ['OTHER'] },
];

/**
 * The classes of P43 L1: they are listed only when they hold a position (open or closed) or the plan gives them a share
 * above 0, so the screen of someone who does not use them stays as it was.
 */
const OPTIONAL_CLASSES: readonly AssetClass[] = ['ETF', 'BDR', 'CRYPTO'];

export interface PortfolioPositionInput {
  id: string;
  accountId: string;
  accountName: string;
  kind: PositionKind;
  /** The effective class (effectiveAssetClass): never null here. */
  assetClass: AssetClass;
  ticker: string | null;
  name: string;
  indexer: string | null;
  rate: number | null;
  /** 'YYYY-MM-DD' */
  maturityDate: string | null;
  closedAt: string | null;
  /** Carteira L17: the sector the user typed; null when not set. */
  sector?: string | null;
  /** Graham e Gordon 01: what the asset is, in words, and who said it; null when not known. */
  industry?: Industry | null;
  quantity: number | null;
  avgPrice: number | null;
  /** Every movement of the position, closed or not. */
  movements: CalcMovement[];
  valuation: {
    valueCents: number;
    costCents: number;
    valueMark: string;
    valueDate: string | null;
    estimated: boolean;
    noQuote: boolean;
    lastQuote: { price: number; date: string } | null;
  };
}

export interface Figures {
  valueCents: number;
  costCents: number;
  contributedCents: number;
  withdrawnCents: number;
  incomeCents: number;
  income12mCents: number;
  profitCents: number;
  capitalGainCents: number;
  unrealizedCents: number;
  realizedCents: number;
  variationPct: number | null;
  returnPct: number | null;
  /** Carteira L15: the IR (and IOF) the open fixed income would pay if redeemed today, and the net next to the gross. */
  estimatedTaxCents: number;
  netValueCents: number;
  netProfitCents: number;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * Each value as a percentage of the total with one decimal, adding up to exactly 100,0 (largest remainder: the tenths
 * left over go to the largest fractions, then to the largest value, then to the first). All zeros when the total is zero.
 */
export function sharesPct(values: readonly number[]): number[] {
  const total = values.reduce((s, v) => s + v, 0);
  if (total <= 0) return values.map(() => 0);
  // Integer arithmetic in tenths of a percent: value x 1000 / total.
  const exact = values.map((v) => {
    const scaled = BigInt(v) * 1000n;
    const t = BigInt(total);
    return { floor: Number(scaled / t), rest: Number(scaled % t) };
  });
  let left = 1000 - exact.reduce((s, e) => s + e.floor, 0);
  const order = values.map((v, i) => i).sort((a, b) => exact[b]!.rest - exact[a]!.rest || values[b]! - values[a]! || a - b);
  const tenths = exact.map((e) => e.floor);
  for (const i of order) {
    if (left <= 0) break;
    tenths[i]! += 1;
    left -= 1;
  }
  return tenths.map((t) => t / 10);
}

function figuresOf(parts: ReadonlyArray<{ valueCents: number; costCents: number; taxCents: number; movements: readonly CalcMovement[] }>, asOf: string): Figures {
  let value = 0;
  let tax = 0;
  let cost = 0;
  let contributed = 0;
  let withdrawn = 0;
  let income = 0;
  let income12m = 0;
  for (const p of parts) {
    value += p.valueCents;
    tax += p.taxCents;
    cost += p.costCents;
    const upTo = p.movements.filter((m) => m.date <= asOf);
    for (const m of upTo) {
      if (m.type === 'INCOME') income += m.amountCents;
      else if (m.type === 'SELL') withdrawn += m.amountCents;
      else contributed += m.amountCents;
    }
    income12m += incomeLast12MonthsCents(upTo, asOf);
  }
  const profit = value + withdrawn + income - contributed;
  const capitalGain = profit - income;
  const unrealized = value - cost;
  return {
    valueCents: value,
    costCents: cost,
    contributedCents: contributed,
    withdrawnCents: withdrawn,
    incomeCents: income,
    income12mCents: income12m,
    profitCents: profit,
    capitalGainCents: capitalGain,
    unrealizedCents: unrealized,
    realizedCents: capitalGain - unrealized,
    variationPct: cost > 0 ? round1((value / cost - 1) * 100) : null,
    returnPct: contributed > 0 ? round1((profit / contributed) * 100) : null,
    estimatedTaxCents: tax,
    netValueCents: value - tax,
    netProfitCents: profit - tax,
  };
}

/**
 * The estimated tax of an open fixed-income position (carteira L15); null for the stock exchange (taxed only on the
 * sale, see darfEstimates), for a closed position and when the table has no row in force.
 */
function taxOf(p: PortfolioPositionInput, rates: readonly TaxRate[], asOf: string): PositionTax | null {
  if (p.closedAt !== null || p.kind !== 'FIXED_INCOME' || rates.length === 0) return null;
  return fixedIncomeTax({ name: p.name, movements: p.movements, valueCents: p.valuation.valueCents, costCents: p.valuation.costCents, maturityDate: p.maturityDate }, rates, asOf);
}

const part = (p: PortfolioPositionInput, tax: PositionTax | null = null) => ({
  // A closed position is out of the value whatever its valuation says.
  valueCents: p.closedAt === null ? p.valuation.valueCents : 0,
  costCents: p.closedAt === null ? p.valuation.costCents : 0,
  taxCents: tax?.estimatedCents ?? 0,
  movements: p.movements,
});

export function buildPortfolio(input: {
  asOf: string;
  cashCents: number;
  positions: readonly PortfolioPositionInput[];
  /** Planned share of each class (carteira L4); a class left out is planned at zero. Null or absent: no plan. */
  plan?: Partial<Record<AssetClass, number>> | null;
  /** The dated rows of investment_tax_rates (carteira L15). Absent or empty: no tax is estimated. */
  taxRates?: readonly TaxRate[];
  /** Today's CDI, Selic and IPCA (carteira L18). Absent: no rates of fixed income are shown. */
  marketLevels?: MarketLevels | null;
}) {
  const { asOf } = input;
  const plan = input.plan ?? null;
  const taxRates = input.taxRates ?? [];
  const taxes = new Map(input.positions.map((p) => [p.id, taxOf(p, taxRates, asOf)]));
  const partOf = (p: PortfolioPositionInput) => part(p, taxes.get(p.id) ?? null);
  const market = input.marketLevels ?? null;
  const ratesOf = (p: PortfolioPositionInput): TitleRates | null =>
    market === null || p.kind !== 'FIXED_INCOME' || p.closedAt !== null
      ? null
      : titleRates({ name: p.name, indexer: p.indexer, rate: p.rate, maturityDate: p.maturityDate, valueCents: p.valuation.valueCents, costCents: p.valuation.costCents, movements: p.movements }, market, taxRates, asOf);
  const open = input.positions.filter((p) => p.closedAt === null);

  const listed0 = (c: AssetClass) => !OPTIONAL_CLASSES.includes(c) || input.positions.some((p) => p.assetClass === c) || (plan !== null && (plan[c] ?? 0) > 0);
  const used = GROUPS.filter((g) => g.group !== 'OTHER' || input.positions.some((p) => p.assetClass === 'OTHER')).map((g) => ({ ...g, classes: g.classes.filter(listed0) }));
  const classOrder = used.flatMap((g) => g.classes);
  const openOf = (c: AssetClass) => open.filter((p) => p.assetClass === c);
  const classValues = classOrder.map((c) => openOf(c).reduce((s, p) => s + p.valuation.valueCents, 0));
  const totalValue = open.reduce((s, p) => s + p.valuation.valueCents, 0);
  const classShares = sharesPct(classValues);

  // The share of each position in the portfolio, over every open position at once so the whole adds up to 100,0.
  const listed = classOrder.flatMap((c) => openOf(c));
  const positionShares = new Map(listed.map((p, i) => [p.id, sharesPct(listed.map((x) => x.valuation.valueCents))[i]!]));

  const groups = used.map((g) => {
    const classes = g.classes.map((assetClass) => {
      const all = input.positions.filter((p) => p.assetClass === assetClass);
      const mine = openOf(assetClass);
      const inClass = sharesPct(mine.map((p) => p.valuation.valueCents));
      const plannedPct = plan === null || assetClass === 'OTHER' ? null : (plan[assetClass] ?? 0);
      const classValue = mine.reduce((s, p) => s + p.valuation.valueCents, 0);
      const versus: { status: PlanStatus | null; missingCents: number } = plannedPct === null ? { status: null, missingCents: 0 } : planStatus(classValue, totalValue, plannedPct);
      return {
        assetClass,
        plannedPct,
        status: versus.status,
        missingCents: versus.missingCents,
        /** P43 L1: how much the class holds over its planned share (a plan of 0 makes it the whole value); 0 when not over. */
        aboveCents: plannedPct === null || versus.status !== 'ABOVE' ? 0 : aboveCents(classValue, totalValue, plannedPct),
        positionsCount: mine.length,
        ...figuresOf(all.map(partOf), asOf),
        sharePct: classShares[classOrder.indexOf(assetClass)]!,
        positions: mine.map((p, i) => ({
          id: p.id,
          accountId: p.accountId,
          accountName: p.accountName,
          kind: p.kind,
          assetClass: p.assetClass,
          ticker: p.ticker,
          name: p.name,
          indexer: p.indexer,
          rate: p.rate,
          maturityDate: p.maturityDate,
          sector: p.sector ?? null,
          industry: p.industry ?? null,
          quantity: p.quantity,
          avgPrice: p.avgPrice,
          lastQuote: p.valuation.lastQuote,
          valueMark: p.valuation.valueMark,
          valueDate: p.valuation.valueDate,
          estimated: p.valuation.estimated,
          noQuote: p.valuation.noQuote,
          ...figuresOf([partOf(p)], asOf),
          tax: taxes.get(p.id) ?? null,
          rates: ratesOf(p),
          sharePct: positionShares.get(p.id)!,
          shareInClassPct: inClass[i]!,
        })),
      };
    });
    return {
      group: g.group,
      valueCents: classes.reduce((s, c) => s + c.valueCents, 0),
      sharePct: round1(classes.reduce((s, c) => s + c.sharePct, 0)),
      plannedPct: plan === null || g.group === 'OTHER' ? null : round1(classes.reduce((s, c) => s + (c.plannedPct ?? 0), 0)),
      classes,
    };
  });

  const dates = input.positions.flatMap((p) => p.movements.map((m) => m.date)).sort();
  return {
    asOf,
    hasPlan: plan !== null,
    /** Day of the first movement of the portfolio: the figures count from there. */
    since: dates[0] ?? null,
    summary: {
      ...figuresOf(input.positions.map(partOf), asOf),
      positionsCount: open.length,
      cashCents: input.cashCents,
      hasEstimates: open.some((p) => p.valuation.estimated),
      hasNoQuote: open.some((p) => p.valuation.noQuote),
    },
    groups,
    /** Carteira L17: where the money is by sector. */
    bySector: bySector(open),
    /** Funds with no income for more than INCOME_SILENCE_DAYS (spec 4.10). */
    incomeWarnings: incomeWarnings(input.positions, asOf),
    /** Whether a tax table was given: without it every tax is zero and the screen says nothing about tax. */
    hasTaxTable: taxRates.length > 0,
    /** DARFs of sales with gain still to pay (carteira L15): an estimate, never a payment slip. */
    darf: taxRates.length > 0 ? darfEstimates(input.positions, taxRates, asOf) : [],
  };
}

const FIXED_INCOME_CLASSES: readonly AssetClass[] = ['TREASURY', 'FIXED_INCOME'];

/** P43 L3: ETF, BDR and crypto are in the allocation and the figures but not in the view by sector (like the questions and notes). */
const SECTOR_EXCLUDED_CLASSES: readonly AssetClass[] = OPTIONAL_CLASSES;

/**
 * The open positions by sector (carteira L17): fixed income and treasury are one sector, "Renda fixa", whatever they
 * carry; the others by the sector the user typed (case and spaces ignored), null when not set. Largest value first;
 * the shares add up to 100,0. P43 L3: ETF, BDR and crypto are left out (only stocks, real-estate funds and fixed income
 * are here), so the shares are over what the view holds, not over the whole portfolio.
 */
export function bySector(open: readonly PortfolioPositionInput[]) {
  const buckets = new Map<string, { sector: string | null; fixedIncome: boolean; valueCents: number; positionsCount: number }>();
  for (const p of open) {
    if (SECTOR_EXCLUDED_CLASSES.includes(p.assetClass)) continue;
    const fixedIncome = FIXED_INCOME_CLASSES.includes(p.assetClass);
    const typed = p.sector?.trim().replace(/\s+/g, ' ') || null;
    const sector = fixedIncome ? 'Renda fixa' : typed;
    const key = fixedIncome ? '#fixed' : typed === null ? '#none' : typed.toLocaleLowerCase('pt-BR');
    const b = buckets.get(key) ?? { sector, fixedIncome, valueCents: 0, positionsCount: 0 };
    b.valueCents += p.valuation.valueCents;
    b.positionsCount += 1;
    buckets.set(key, b);
  }
  const list = [...buckets.values()].sort((a, b) => b.valueCents - a.valueCents || (a.sector === null ? 1 : b.sector === null ? -1 : 0));
  const shares = sharesPct(list.map((b) => b.valueCents));
  return list.map((b, i) => ({ ...b, sharePct: shares[i]! }));
}

export type Portfolio = ReturnType<typeof buildPortfolio>;

/** A fund that pays every month and has paid nothing for longer than this is listed (spec 4.10). */
export const INCOME_SILENCE_DAYS = 45;

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);

/**
 * Real-estate funds held with no income lately: the income the capture of the broker may have missed. Counts from the
 * last income, or from the first movement of a fund that never paid. Stocks and fixed income do not pay every month and
 * are never listed.
 */
export function incomeWarnings(positions: readonly PortfolioPositionInput[], asOf: string) {
  const out: Array<{ positionId: string; ticker: string | null; name: string; lastIncomeDate: string | null; since: string; days: number }> = [];
  for (const p of positions) {
    if (p.closedAt !== null || p.assetClass !== 'REAL_ESTATE_FUND') continue;
    const upTo = p.movements.filter((m) => m.date <= asOf);
    if (upTo.length === 0) continue;
    const first = upTo.reduce((min, m) => (m.date < min ? m.date : min), upTo[0]!.date);
    const incomes = upTo.filter((m) => m.type === 'INCOME').map((m) => m.date).sort();
    const lastIncomeDate = incomes.at(-1) ?? null;
    const since = lastIncomeDate ?? first;
    const days = Math.round((dayMs(asOf) - dayMs(since)) / 86_400_000);
    if (days > INCOME_SILENCE_DAYS) out.push({ positionId: p.id, ticker: p.ticker, name: p.name, lastIncomeDate, since, days });
  }
  return out;
}
