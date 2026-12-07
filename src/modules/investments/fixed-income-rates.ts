import type { CalcMovement } from './investments.calc.js';
import type { RateRow } from './investments.value.js';
import { fixedIncomeIrPct, fixedIncomeTax, productOf, type TaxRate } from './portfolio-tax.js';

/**
 * How to read the rate of a fixed-income title (carteira L18, specs/investimentos-carteira-fase2.md section 8b). Pure: no
 * database, no clock. Money in integer cents. Every figure is an estimate that keeps today's levels constant: the CDI
 * (and the Selic) of the last stored day and the IPCA of the last 12 stored months. It is arithmetic, not advice: issuer
 * risk and liquidity are not in it.
 *
 * - Equivalent CDB: the % of the CDI a taxed CDB would need to give the same. A CDI title is its own rate; an exempt one
 *   (LCA, LCI, CRA, CRI) is divided by (1 - the IR of a CDB for the days left to the maturity). Prefixed, IPCA+ and
 *   Selic titles turn their yearly yield into % of today's CDI (252 business days), marked as an estimate.
 * - At the maturity: today's value grown to the maturity (CDI and Selic by business day = weekday; yearly rates by 365
 *   days), and the net after the IR of each application by its days at the maturity (fixedIncomeTax, L15).
 */

export interface MarketLevels {
  /** Percent a day of the last stored day; null when nothing is stored. */
  cdiDailyPct: number | null;
  selicDailyPct: number | null;
  /** IPCA compounded over the last 12 stored months, in percent; null with fewer than 12 months. */
  ipca12mPct: number | null;
}

export interface MaturityProjection {
  date: string;
  grossCents: number;
  taxCents: number;
  netCents: number;
}

export interface TitleRates {
  /** The % of the CDI a taxed CDB would need; one decimal. Null when it cannot be told. */
  equivalentCdiPct: number | null;
  /** Not a CDI title: the equivalence depends on today's levels. */
  estimated: boolean;
  exempt: boolean;
  /** Days from today to the maturity; null without one (or already matured). */
  remainingDays: number | null;
  /** The IR of a CDB for the days left; null without a maturity. */
  irRatePct: number | null;
  maturity: MaturityProjection | null;
}

const DAY_MS = 86_400_000;
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, n: number): string => new Date(dayMs(day) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
const round1 = (x: number): number => Math.round(x * 10) / 10;

/** Weekdays in [from, to). */
function businessDays(from: string, to: string): number {
  let n = 0;
  for (let t = dayMs(from); t < dayMs(to); t += DAY_MS) {
    const w = new Date(t).getUTCDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  return n;
}

/** The IPCA of the last 12 stored months (rows dated on the 1st), compounded; null with fewer than 12. */
export function ipca12mPct(rows: readonly RateRow[]): number | null {
  if (rows.length < 12) return null;
  const last = [...rows].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-12);
  return (last.reduce((f, r) => f * (1 + r.value / 100), 1) - 1) * 100;
}

type Indexer = 'CDI' | 'SELIC' | 'IPCA' | 'PREFIXED';
const isIndexer = (x: string | null): x is Indexer => x === 'CDI' || x === 'SELIC' || x === 'IPCA' || x === 'PREFIXED';

/** Growth factor over [from, to) at today's levels; null when a needed level is missing. */
function growth(indexer: Indexer, rate: number, from: string, to: string, m: MarketLevels): number | null {
  const days = daysBetween(from, to);
  if (days <= 0) return 1;
  switch (indexer) {
    case 'CDI':
    case 'SELIC': {
      const daily = indexer === 'CDI' ? m.cdiDailyPct : m.selicDailyPct;
      if (daily === null) return null;
      return (1 + (daily / 100) * (rate / 100)) ** businessDays(from, to);
    }
    case 'IPCA':
      if (m.ipca12mPct === null) return null;
      return ((1 + m.ipca12mPct / 100) * (1 + rate / 100)) ** (days / 365);
    case 'PREFIXED':
      return (1 + rate / 100) ** (days / 365);
  }
}

/** The gross % of today's CDI the title yields (a CDI title: its own rate). */
function grossCdiPct(indexer: Indexer, rate: number, m: MarketLevels): number | null {
  if (indexer === 'CDI') return rate;
  if (m.cdiDailyPct === null) return null;
  let yearly: number;
  if (indexer === 'SELIC') {
    if (m.selicDailyPct === null) return null;
    yearly = (1 + (m.selicDailyPct / 100) * (rate / 100)) ** 252;
  } else if (indexer === 'IPCA') {
    if (m.ipca12mPct === null) return null;
    yearly = (1 + m.ipca12mPct / 100) * (1 + rate / 100);
  } else {
    yearly = 1 + rate / 100;
  }
  return ((yearly ** (1 / 252) - 1) / (m.cdiDailyPct / 100)) * 100;
}

/** Gross % of the CDI turned into the % a taxed CDB needs: divided by (1 - IR) when exempt. */
function equivalent(gross: number | null, exempt: boolean, irPct: number | null): number | null {
  if (gross === null) return null;
  if (!exempt) return round1(gross);
  if (irPct === null || irPct >= 100) return null;
  return round1(gross / (1 - irPct / 100));
}

export interface TitleInput {
  name: string;
  indexer: string | null;
  rate: number | null;
  maturityDate: string | null;
  valueCents: number;
  costCents: number;
  movements: readonly CalcMovement[];
}

/** Null when the title has no indexer or rate (nothing to compare). */
export function titleRates(input: TitleInput, market: MarketLevels, taxRates: readonly TaxRate[], asOf: string): TitleRates | null {
  if (!isIndexer(input.indexer) || input.rate === null) return null;
  const exempt = productOf(input.name) !== null;
  const remainingDays = input.maturityDate && input.maturityDate > asOf ? daysBetween(asOf, input.maturityDate) : null;
  const irRatePct = remainingDays === null ? null : fixedIncomeIrPct(taxRates, asOf, remainingDays);
  const gross = grossCdiPct(input.indexer, input.rate, market);

  let maturity: MaturityProjection | null = null;
  if (remainingDays !== null) {
    const f = growth(input.indexer, input.rate, asOf, input.maturityDate!, market);
    if (f !== null) {
      const grossCents = Math.round(input.valueCents * f);
      const tax = fixedIncomeTax({ name: input.name, movements: input.movements, valueCents: grossCents, costCents: input.costCents }, taxRates, input.maturityDate!);
      const taxCents = tax?.estimatedCents ?? 0;
      maturity = { date: input.maturityDate!, grossCents, taxCents, netCents: grossCents - taxCents };
    }
  }
  return {
    equivalentCdiPct: equivalent(gross, exempt, irRatePct),
    estimated: input.indexer !== 'CDI',
    exempt,
    remainingDays,
    irRatePct,
    maturity,
  };
}

export type OfferProduct = 'CDB' | 'LCA' | 'LCI';

export interface Offer {
  product: OfferProduct;
  indexer: Indexer;
  /** % of the CDI/Selic, or % a year for IPCA+ and prefixed. */
  rate: number;
  /** Days from the application (today) to the maturity. */
  days: number;
  amountCents: number;
}

export interface OfferResult extends Offer {
  maturityDate: string;
  grossCents: number;
  taxCents: number;
  netCents: number;
  equivalentCdiPct: number | null;
}

/**
 * Each offer applied today and held to its maturity: gross, tax (IOF and IR by its days, exempt products pay none) and
 * net, side by side; `bestIndex` is the one with the largest net gain over the amount (ties: the first). Null when an
 * offer needs a level that is not stored.
 */
export function compareOffers(
  offers: readonly Offer[],
  market: MarketLevels,
  taxRates: readonly TaxRate[],
  asOf: string,
): { offers: OfferResult[]; bestIndex: number } | null {
  const out: OfferResult[] = [];
  for (const o of offers) {
    const maturityDate = addDays(asOf, o.days);
    const f = growth(o.indexer, o.rate, asOf, maturityDate, market);
    if (f === null) return null;
    const grossCents = Math.round(o.amountCents * f);
    const movements: CalcMovement[] = [{ id: 'offer', type: 'OPENING', date: asOf, createdAt: new Date(0), quantity: null, amountCents: o.amountCents }];
    const name = o.product === 'CDB' ? 'CDB' : o.product;
    const tax = fixedIncomeTax({ name, movements, valueCents: grossCents, costCents: o.amountCents }, taxRates, maturityDate);
    const taxCents = tax?.estimatedCents ?? 0;
    const exempt = o.product !== 'CDB';
    out.push({
      ...o,
      maturityDate,
      grossCents,
      taxCents,
      netCents: grossCents - taxCents,
      equivalentCdiPct: equivalent(grossCdiPct(o.indexer, o.rate, market), exempt, fixedIncomeIrPct(taxRates, asOf, o.days)),
    });
  }
  let bestIndex = 0;
  const gain = (r: OfferResult) => (r.netCents - r.amountCents) / Math.max(1, r.amountCents);
  out.forEach((r, i) => {
    if (gain(r) > gain(out[bestIndex]!)) bestIndex = i;
  });
  return { offers: out, bestIndex };
}
