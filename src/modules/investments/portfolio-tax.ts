import { isBusinessDay } from '../recurring-transactions/br-calendar.js';
import type { AssetClass } from './investments.asset-class.js';
import { divRound, sortMovements, toQtyUnits, type CalcMovement, type PositionKind } from './investments.calc.js';

/**
 * Estimated taxes of the portfolio (carteira L15, specs/investimentos-carteira-fase2.md section 6). Pure: no database, no
 * clock. Money in integer cents. Every rate comes from the dated table investment_tax_rates (a change of law is a new
 * row), never from this file: without a row in force the functions return no tax rather than invent one.
 *
 * - Fixed income: IR on the yield (value - cost) by the days of each application, after the IOF of the first 29 days.
 *   The interest already paid (INCOME) had its IR withheld at the source and is not in value - cost, so nothing is
 *   charged twice. LCA and LCI are exempt (a row of rate zero for the product).
 * - Sales (stock exchange and coins): no tax while held. A sale with gain owes a DARF by the last business day of the
 *   next month. FII: 20% of the gain. Stocks: 15% when the stock sales of the month go over the monthly exemption
 *   (R$ 20 mil). P43 L4: ETF and BDR: 15% from the first real, with no exemption (BDR is treated as the ETF); coins: 15%,
 *   exempt while the sales of the month of every coin add up to R$ 35 mil or less (above it, the whole gain is taxed;
 *   the higher brackets, from R$ 5 million of gain, are left out). Gains and losses of the same month and rule offset
 *   each other, never across rules. "Other" is left out. Losses of past months are not carried (spec: out of scope).
 * Everything here is an estimate, never a payment slip.
 */

export type TaxRule = 'IR_FIXED_INCOME' | 'IOF' | 'FII_SALE' | 'STOCK_SALE' | 'ETF_SALE' | 'BDR_SALE' | 'CRYPTO_SALE';

export interface TaxRate {
  rule: TaxRule;
  /** A product the row is about (LCA, LCI, CRA, CRI); null = every product. A product row wins over the general ones. */
  product: string | null;
  /** Days since the application, both ends included; null = open. */
  minDays: number | null;
  maxDays: number | null;
  ratePct: number;
  /** STOCK_SALE and CRYPTO_SALE: sales of the month up to this amount are exempt. */
  monthlyExemptionCents: number | null;
  /** 'YYYY-MM-DD', both ends included; validTo null = still in force. */
  validFrom: string;
  validTo: string | null;
}

export interface PositionTax {
  estimatedCents: number;
  /** The IR rate when every open application is in the same bracket; null otherwise. */
  ratePct: number | null;
  /** Days of the application when there is only one; null otherwise. */
  days: number | null;
  exempt: boolean;
  /** When the single application moves to the next bracket, and its rate (by the table of today); null when the title matures first. */
  nextRate: { date: string; ratePct: number } | null;
}

export interface DarfEstimate {
  /** 'YYYY-MM' of the sales. */
  month: string;
  /** Last business day of the next month. */
  dueDate: string;
  amountCents: number;
  /** The taxable gain of the month (net of the losses of the same rule). */
  gainCents: number;
  tickers: string[];
}

const DAY_MS = 86_400_000;
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, n: number): string => new Date(dayMs(day) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);

const inForce = (r: TaxRate, day: string): boolean => r.validFrom <= day && (r.validTo === null || day <= r.validTo);
const inRange = (r: TaxRate, days: number): boolean => (r.minDays === null || days >= r.minDays) && (r.maxDays === null || days <= r.maxDays);

/** The row of a rule in force on `day` for `days` of application; a product row wins over the general ones. */
function rowOf(rates: readonly TaxRate[], rule: TaxRule, day: string, days: number, product: string | null = null): TaxRate | null {
  const candidates = rates.filter((r) => r.rule === rule && inForce(r, day) && inRange(r, days));
  return (product !== null ? candidates.find((r) => r.product === product) : undefined) ?? candidates.find((r) => r.product === null) ?? null;
}

/** The general IR rate of fixed income (a CDB) for `days` of application, in force on `day` (carteira L18). */
export function fixedIncomeIrPct(rates: readonly TaxRate[], day: string, days: number): number | null {
  return rowOf(rates, 'IR_FIXED_INCOME', day, days)?.ratePct ?? null;
}

export type ExemptProduct ='LCA' | 'LCI' | 'CRA' | 'CRI';

/** The acronym as a word of its own ("LCA Banco Verde", not "Placa"), or the name written out (accents ignored). */
const ACRONYM = /(?:^|[^\p{L}\p{N}])(LCA|LCI|CRA|CRI)(?![\p{L}\p{N}])/iu;
const WRITTEN_OUT: ReadonlyArray<[RegExp, ExemptProduct]> = [
  [/letra de credito do agronegocio/, 'LCA'],
  [/letra de credito imobiliari[ao]/, 'LCI'],
  [/certificado de recebiveis do agronegocio/, 'CRA'],
  [/certificado de recebiveis imobiliarios?/, 'CRI'],
];

/**
 * The product a fixed-income title is, read from its name: the position has no field for it. Only the products that
 * have rows of their own in the tax table matter (LCA, LCI, CRA, CRI: exempt for individuals); null for any other,
 * which then pays the general IR. A title named otherwise is taxed: the screen shows "isento" so the user can check.
 */
export function productOf(name: string): ExemptProduct | null {
  const m = ACRONYM.exec(name);
  if (m) return m[1]!.toUpperCase() as ExemptProduct;
  const plain = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ');
  return WRITTEN_OUT.find(([re]) => re.test(plain))?.[1] ?? null;
}

/** The applications still open: OPENING and BUY add, a redemption consumes the oldest first (FIFO, by amount). */
function openLots(movements: readonly CalcMovement[], asOf: string): Array<{ date: string; principalCents: number }> {
  const lots: Array<{ date: string; principalCents: number }> = [];
  for (const m of sortMovements([...movements].filter((x) => x.date <= asOf))) {
    if (m.type === 'OPENING' || m.type === 'BUY') lots.push({ date: m.date, principalCents: m.amountCents });
    else if (m.type === 'SELL') {
      let left = m.amountCents;
      while (left > 0 && lots.length > 0) {
        const take = Math.min(left, lots[0]!.principalCents);
        lots[0]!.principalCents -= take;
        left -= take;
        if (lots[0]!.principalCents === 0) lots.shift();
      }
    }
  }
  return lots.filter((l) => l.principalCents > 0);
}

/** Splits `total` by the weights, in whole cents adding up to it (the leftover cents go to the largest weights). */
function split(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const exact = weights.map((w) => {
    const scaled = BigInt(total) * BigInt(w);
    return { floor: Number(scaled / BigInt(sum)), rest: Number(scaled % BigInt(sum)) };
  });
  let left = total - exact.reduce((s, e) => s + e.floor, 0);
  const parts = exact.map((e) => e.floor);
  const order = weights.map((_, i) => i).sort((a, b) => exact[b]!.rest - exact[a]!.rest || weights[b]! - weights[a]! || a - b);
  for (const i of order) {
    if (left <= 0) break;
    parts[i]! += 1;
    left -= 1;
  }
  return parts;
}

const pctOf = (cents: number, pct: number): number => Math.round((cents * pct) / 100);

/**
 * The IR (and IOF) a fixed-income title would pay if redeemed on `asOf`. The yield (value - cost) is split among the
 * open applications by principal x days held (an application held longer earned more of it), and each part pays the
 * rate of its own days. Null when the table has no row in force for some application.
 */
export function fixedIncomeTax(
  input: { name: string; movements: readonly CalcMovement[]; valueCents: number; costCents: number; maturityDate?: string | null },
  rates: readonly TaxRate[],
  asOf: string,
): PositionTax | null {
  const product = productOf(input.name);
  const lots = openLots(input.movements, asOf).map((l) => ({ ...l, days: Math.max(0, daysBetween(l.date, asOf)) }));
  if (lots.length === 0) return { estimatedCents: 0, ratePct: null, days: null, exempt: product !== null, nextRate: null };

  const irRows = lots.map((l) => rowOf(rates, 'IR_FIXED_INCOME', asOf, l.days, product));
  if (irRows.some((r) => r === null)) return null;
  const exempt = irRows.every((r) => r!.ratePct === 0);

  const gain = Math.max(0, input.valueCents - input.costCents);
  const gains = split(gain, lots.map((l) => l.principalCents * Math.max(1, l.days)));
  let estimated = 0;
  lots.forEach((l, i) => {
    if (exempt) return;
    const iof = rowOf(rates, 'IOF', asOf, l.days);
    const iofCents = iof ? pctOf(gains[i]!, iof.ratePct) : 0;
    estimated += iofCents + pctOf(gains[i]! - iofCents, irRows[i]!.ratePct);
  });

  const sameRate = irRows.every((r) => r!.ratePct === irRows[0]!.ratePct);
  const single = lots.length === 1 ? lots[0]! : null;
  let nextRate: PositionTax['nextRate'] = null;
  const row = irRows[0]!;
  if (single && !exempt && row.maxDays !== null) {
    const next = rowOf(rates, 'IR_FIXED_INCOME', asOf, row.maxDays + 1, product);
    const date = addDays(single.date, row.maxDays + 1);
    // A title that matures before the bracket changes is redeemed at the rate of today: no next rate to show.
    const before = !input.maturityDate || date < input.maturityDate;
    if (next && next.ratePct !== row.ratePct && before) nextRate = { date, ratePct: next.ratePct };
  }
  return { estimatedCents: estimated, ratePct: sameRate ? row.ratePct : null, days: single ? single.days : null, exempt, nextRate };
}

/** No bank service on 31 December: a DARF due then is paid on the day before. */
const DARF_CALENDAR = { nonWorkingDays: ['12-31'] };

/** Last business day of a month ('YYYY-MM'): weekends, national holidays and 31/12 skipped. */
export function lastBusinessDayOfMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  let day = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  while (!isBusinessDay(day, DARF_CALENDAR)) day = addDays(day, -1);
  return day;
}

const nextMonth = (month: string): string => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

type SaleRule = Exclude<TaxRule, 'IR_FIXED_INCOME' | 'IOF'>;

/** The sale rule of an asset class held on the exchange or as a coin; null for the classes with no tax on sale here. */
const SALE_RULE: Partial<Record<AssetClass, SaleRule>> = {
  REAL_ESTATE_FUND: 'FII_SALE',
  STOCK: 'STOCK_SALE',
  ETF: 'ETF_SALE',
  BDR: 'BDR_SALE',
  CRYPTO: 'CRYPTO_SALE',
};
const SALE_RULES: readonly SaleRule[] = ['FII_SALE', 'STOCK_SALE', 'ETF_SALE', 'BDR_SALE', 'CRYPTO_SALE'];

interface Sale {
  month: string;
  date: string;
  rule: SaleRule;
  ticker: string;
  amountCents: number;
  gainCents: number;
}

/** Every sale of a stock-exchange position with its gain over the average cost at the moment of the sale. */
function salesOf(p: { assetClass: AssetClass; ticker: string | null; movements: readonly CalcMovement[] }, rule: SaleRule, asOf: string): Sale[] {
  const out: Sale[] = [];
  let qty = 0;
  let cost = 0;
  for (const m of sortMovements([...p.movements].filter((x) => x.date <= asOf))) {
    if (m.type === 'INCOME') continue;
    const q = toQtyUnits(m.quantity ?? 0);
    if (m.type === 'SELL') {
      if (q <= 0 || qty <= 0) continue;
      const sold = Math.min(q, qty);
      const soldCost = Number(divRound(BigInt(cost) * BigInt(sold), BigInt(qty)));
      out.push({ month: m.date.slice(0, 7), date: m.date, rule, ticker: p.ticker ?? '', amountCents: m.amountCents, gainCents: m.amountCents - soldCost });
      cost -= soldCost;
      qty -= sold;
    } else {
      qty += q;
      cost += m.amountCents;
    }
  }
  return out;
}

/**
 * The DARFs still to pay on `asOf`: one per month of sales whose due date (last business day of the next month) has
 * not passed, with the parts of each rule added up. Months with nothing to pay are left out.
 */
export function darfEstimates(
  positions: ReadonlyArray<{ kind: PositionKind; assetClass: AssetClass; ticker: string | null; movements: readonly CalcMovement[] }>,
  rates: readonly TaxRate[],
  asOf: string,
): DarfEstimate[] {
  const sales: Sale[] = [];
  for (const p of positions) {
    if (p.kind !== 'STOCK_EXCHANGE' && p.kind !== 'CRYPTO') continue;
    const rule = SALE_RULE[p.assetClass];
    if (rule) sales.push(...salesOf(p, rule, asOf));
  }
  const months = [...new Set(sales.map((s) => s.month))].sort();
  const out: DarfEstimate[] = [];
  for (const month of months) {
    const dueDate = lastBusinessDayOfMonth(nextMonth(month));
    if (dueDate < asOf) continue;
    let amount = 0;
    let gain = 0;
    const tickers: string[] = [];
    for (const rule of SALE_RULES) {
      const ofRule = sales.filter((s) => s.month === month && s.rule === rule);
      if (ofRule.length === 0) continue;
      const lastDay = ofRule.reduce((max, s) => (s.date > max ? s.date : max), ofRule[0]!.date);
      const row = rowOf(rates, rule, lastDay, 0);
      if (!row) continue;
      const net = ofRule.reduce((s, x) => s + x.gainCents, 0);
      const salesCents = ofRule.reduce((s, x) => s + x.amountCents, 0);
      if (net <= 0) continue;
      if (row.monthlyExemptionCents !== null && salesCents <= row.monthlyExemptionCents) continue;
      const tax = pctOf(net, row.ratePct);
      if (tax <= 0) continue;
      amount += tax;
      gain += net;
      for (const s of ofRule) if (s.ticker && !tickers.includes(s.ticker)) tickers.push(s.ticker);
    }
    if (amount > 0) out.push({ month, dueDate, amountCents: amount, gainCents: gain, tickers });
  }
  return out;
}
