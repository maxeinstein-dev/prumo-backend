import { CodedError } from '../../shared/errors/index.js';
import { appliesToType, type AnalysisType } from './analysis.js';
import { vacancyOf, type FiiVacancy, type RentedProperty, type VacancyMissing } from './fii-vacancy.js';
import { evaluateStockRule, STOCK_INDICATORS, type StockIndicator, type StockRuleData } from './stock-data.js';

/**
 * Carteira L19 (specs/investimentos-carteira-fase2.md, section 8d): the yes/no questions of the rating (L16) answered
 * from public data. Pure: no network, no database.
 *
 * Sources (no login): the informe mensal of the CVM (geral: ISIN and start date; complemento: net worth, holders, book
 * value of the quota, yield and equity return of the month), the informe trimestral (imóvel: the share of the revenue
 * of each property) and the monthly quotes file of the B3 (COTAHIST: the traded volume, for the daily liquidity).
 *
 * Rule of the user (07/12/2026): an automatic answer follows EXACTLY what the question asks. The user links a question
 * to one indicator of a fixed list, a comparison and a limit; a value the fund left blank (or zeroed in every month), a
 * missing month or a missing quote leaves the question pending, never "no". Rates and a stable income have no indicator:
 * they stay manual. The vacancy has one since 30/12/2026, only for the funds whose informe holds together (fii-vacancy.ts).
 */

export const INDICATORS = [
  'NET_WORTH', // patrimônio líquido, R$ (latest informe mensal)
  'AVG_DAILY_LIQUIDITY', // volume financeiro médio por pregão no último mês, R$ (COTAHIST)
  'MONTHS_WITH_INCOME_12M', // meses com rendimento (DY > 0) nos 12 últimos informes
  'PRICE_TO_BOOK', // cotação do app ÷ valor patrimonial da cota do último informe
  'FUND_AGE_YEARS', // anos desde o início do funcionamento
  'HOLDERS', // número de cotistas (latest informe)
  'EQUITY_RETURN_12M', // rentabilidade patrimonial acumulada nos 12 últimos informes, %
  'TOP_PROPERTY_REVENUE', // maior imóvel, em % da receita do fundo (último informe trimestral)
  'ADMIN_FEE_12M', // despesa com taxa de administração nos 12 últimos informes, % do patrimônio (soma dos meses)
  'DY_MIN_OVER_AVG_12M', // menor dividend yield dos 12 últimos informes, em % da média deles
  'CONCENTRATION_BY_TYPE', // com imóveis: maior imóvel em % da receita; sem imóveis: maior ativo em % dos ativos
  // Carteira L20: Σ (DY do mês × valor patrimonial da cota do mês) nos 12 últimos informes ÷ cotação do app, %. O DY da
  // CVM é sobre o valor patrimonial (conferido em 08/12/2026); este é o DY sobre o preço, o dos sites de FIIs.
  'DY_12M_ON_PRICE',
  // Graham e Gordon 05: esse DY menos o juro do Tesouro IPCA+ de cerca de 10 anos, em pontos.
  'DY_MINUS_IPCA',
  // Graham e Gordon 07: área vaga dos imóveis prontos para renda, % (último informe trimestral, fii-vacancy.ts).
  'VACANCY',
] as const;
export type Indicator = (typeof INDICATORS)[number];
export const OPS = ['>=', '<=', '>', '<'] as const;
export type Op = (typeof OPS)[number];

export interface QuestionRule {
  /** An indicator of FIIs (this file) or, for a question of stocks, of stocks (stock-data.ts, carteira L21). */
  indicator: Indicator | StockIndicator;
  op: Op;
  limit: number;
}

/** A fund traded on the exchange: what does not change month by month. */
export interface FiiFund {
  ticker: string;
  cnpj: string;
  isin: string;
  /** 'YYYY-MM-DD' (Data_Funcionamento), null when blank. */
  startDate: string | null;
  /** The latest informe trimestral with properties, 'YYYY-MM-DD'; null with none. */
  quarterEnd: string | null;
  /** The largest share of the revenue of one property in that quarter, in %; null when not (fully) filled. */
  topPropertyRevenuePct: number | null;
  /** 'YYYY-MM' of the exchange file the liquidity comes from; null when the fund did not trade in it. */
  liquidityMonth: string | null;
  /** Traded volume over the trading days of that month, in reais. */
  avgDailyLiquidity: number | null;
  /** The latest informe trimestral with assets (carteira L19b), 'YYYY-MM-DD'; null with none. */
  assetQuarterEnd: string | null;
  /** Its largest asset in % of the sum of its assets (same informe); null when a value is blank. */
  topAssetPct: number | null;
  /** Graham e Gordon 07; null without a finished property for rent in the latest informe. */
  vacancy: FiiVacancy | null;
}

/** One informe mensal of a fund. Fractions as the CVM files them (0.008 = 0.8%). Blank = null. */
export interface FiiMonth {
  ticker: string;
  /** 'YYYY-MM' */
  month: string;
  netWorth: number | null;
  holders: number | null;
  navPerShare: number | null;
  dividendYield: number | null;
  equityReturn: number | null;
  /** Percentual_Despesas_Taxa_Administracao of the month (L19b). */
  adminFee: number | null;
}

export type Missing = 'no_data' | 'not_filled' | 'missing_months' | 'no_quote' | 'split' | 'missing_years' | 'not_applicable' | 'not_for_type' | 'no_source' | 'no_rate' | 'old_report' | VacancyMissing;
export interface AutoAnswer {
  yes: boolean | null;
  value: number | null;
  /** The informe (or file) the value comes from: 'YYYY-MM', or the end of the quarter 'YYYY-MM-DD'. */
  ref: string | null;
  missing: Missing | null;
  /** CONCENTRATION_BY_TYPE only: which measure answered (by the properties in the latest informe trimestral). */
  /** loss: PE_12M_WITH_PROFIT of a company with a loss (stock-data.ts), answered "no". */
  basis?: 'property_revenue' | 'asset_share' | 'loss';
}

// ----------------------------------------------------------------------------------------------------- reading files

type Row = Record<string, string>;

const KEY_COLUMNS = ['CNPJ_Fundo_Classe', 'Data_Referencia', 'Versao'];
const GERAL_COLUMNS = ['Data_Funcionamento', 'Codigo_ISIN', 'Mercado_Negociacao_Bolsa'];
const VACANCY_COLUMNS = ['Classe', 'Nome_Imovel', 'Area', 'Percentual_Vacancia', 'Percentual_Receitas_FII'];
const COMPLEMENTO_COLUMNS = ['Patrimonio_Liquido', 'Total_Numero_Cotistas', 'Valor_Patrimonial_Cotas', 'Percentual_Dividend_Yield_Mes', 'Percentual_Rentabilidade_Patrimonial_Mes', 'Percentual_Despesas_Taxa_Administracao'];

/**
 * The rows of a CVM csv (';', no quotes) with only the columns asked for: the files have dozens of columns and the
 * server little memory, so a row never holds what is not read. Goes line by line without splitting the whole file.
 */
function* csvRows(csv: string, columns: readonly string[]): Generator<Row> {
  let start = 0;
  let head: Array<[string, number]> | null = null;
  const wanted = [...new Set([...KEY_COLUMNS, ...columns])];
  while (start < csv.length) {
    let end = csv.indexOf('\n', start);
    if (end === -1) end = csv.length;
    const line = csv.slice(start, end).replace(/\r$/, '');
    start = end + 1;
    if (line.trim() === '') continue;
    const cells = line.split(';');
    if (!head) {
      head = wanted.map((c) => [c, cells.indexOf(c)]);
      continue;
    }
    const row: Row = {};
    for (const [c, i] of head) row[c] = i < 0 ? '' : (cells[i] ?? '').trim();
    yield row;
  }
}

/** Rows of a CVM csv, keeping the highest Versao of each fund and Data_Referencia. */
function cvmRows(csv: string, columns: readonly string[]): Row[] {
  const best = new Map<string, Row>();
  for (const row of csvRows(csv, columns)) {
    const key = `${row.CNPJ_Fundo_Classe}|${row.Data_Referencia}`;
    const prev = best.get(key);
    if (!prev || Number(row.Versao ?? 0) >= Number(prev.Versao ?? 0)) best.set(key, row);
  }
  return [...best.values()];
}

/** Rows of a CVM csv with many lines per fund and date (one per property): only the highest version is kept. */
function cvmRowsMany(csv: string, columns: readonly string[]): Row[] {
  const rows = [...csvRows(csv, columns)];
  const topVersion = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.CNPJ_Fundo_Classe}|${r.Data_Referencia}`;
    topVersion.set(key, Math.max(topVersion.get(key) ?? 0, Number(r.Versao ?? 0)));
  }
  return rows.filter((r) => Number(r.Versao ?? 0) === topVersion.get(`${r.CNPJ_Fundo_Classe}|${r.Data_Referencia}`));
}

const num = (s: string | undefined): number | null => {
  if (s === undefined || s.trim() === '') return null;
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

const ISIN_FII = /^BR([A-Z0-9]{4})CTF/;

export interface CotahistLiquidity {
  /** 'YYYY-MM' */
  month: string;
  tradingDays: number;
  /** ISIN -> ticker and the volume of the month, in reais. */
  byIsin: Map<string, { ticker: string; volume: number }>;
  /** Carteira L21: stocks (round lot, BDI 02) by ticker -> volume of the month, in reais. */
  stocks: Map<string, number>;
}

/**
 * The monthly quotes file of the B3 (fixed width, layout of the COTAHIST): the volume of the cash market (TPMERC 010)
 * of each FII (ISIN BR....CTF...), and the trading days (the dates of the file). Reads the bytes line by line, without
 * turning ~70 MB into one string.
 */
export function liquidityFromCotahist(file: Buffer): CotahistLiquidity {
  const reader = cotahistReader();
  reader.push(file);
  return reader.result();
}

/**
 * The same reading, fed in pieces as the file unzips (fii-data.loader.ts streams it): the server never holds the ~70 MB
 * at once. A line cut between two pieces is kept until its end arrives.
 */
export function cotahistReader(): { push(piece: Buffer): void; result(): CotahistLiquidity } {
  const days = new Set<string>();
  const byIsin = new Map<string, { ticker: string; volume: number }>();
  const stocks = new Map<string, number>();
  let carry: Buffer = Buffer.alloc(0);

  const line = (file: Buffer, start: number, end: number) => {
    if (end - start < 242 || file[start] !== 0x30 || file[start + 1] !== 0x31) return;
    const text = file.toString('latin1', start, Math.min(end, start + 245));
    days.add(text.slice(2, 10));
    const isin = text.slice(230, 242);
    if (text.slice(24, 27) === '010' && ISIN_FII.test(isin)) {
      const volume = Number(text.slice(170, 188)) / 100;
      const prev = byIsin.get(isin);
      byIsin.set(isin, { ticker: prev?.ticker ?? text.slice(12, 24).trim(), volume: (prev?.volume ?? 0) + volume });
    } else if (text.slice(24, 27) === '010' && text.slice(10, 12) === '02') {
      const ticker = text.slice(12, 24).trim();
      stocks.set(ticker, (stocks.get(ticker) ?? 0) + Number(text.slice(170, 188)) / 100);
    }
  };

  return {
    push(piece: Buffer) {
      const file = carry.length ? Buffer.concat([carry, piece]) : piece;
      let start = 0;
      for (let end = file.indexOf(10, start); end !== -1; end = file.indexOf(10, start)) {
        line(file, start, end);
        start = end + 1;
      }
      carry = Buffer.from(file.subarray(start));
    },
    result() {
      if (carry.length) line(carry, 0, carry.length);
      carry = Buffer.alloc(0);
      const first = [...days].sort()[0] ?? '';
      return { month: first ? `${first.slice(0, 4)}-${first.slice(4, 6)}` : '', tradingDays: days.size, byIsin, stocks };
    },
  };
}

/**
 * The funds traded on the exchange and their informes mensais, from the csv files of the CVM (one complemento per
 * year read), and, when given, the largest property of the latest informe trimestral and the liquidity of the B3.
 */
export function fiiDataFromCvm(input: {
  geral: string[];
  complemento: string[];
  imovel?: string;
  /** The same file of the year before: only for the vacancy (the quarter before the first one of the year). */
  imovelBefore?: string;
  /** inf_trimestral_fii_ativo (L19b): the financial assets of each fund, with their value. */
  ativoTrimestral?: string;
  cotahist?: CotahistLiquidity;
}): { funds: FiiFund[]; months: FiiMonth[] } {
  // The latest informe geral of each fund.
  const general = new Map<string, Row>();
  for (const csv of input.geral) {
    for (const row of cvmRows(csv, GERAL_COLUMNS)) {
      const prev = general.get(row.CNPJ_Fundo_Classe!);
      if (!prev || (row.Data_Referencia ?? '') > (prev.Data_Referencia ?? '')) general.set(row.CNPJ_Fundo_Classe!, row);
    }
  }
  const properties = new Map<string, Row[]>();
  for (const row of input.imovel ? cvmRowsMany(input.imovel, ['Percentual_Receitas_FII']) : []) {
    const list = properties.get(row.CNPJ_Fundo_Classe!) ?? [];
    list.push(row);
    properties.set(row.CNPJ_Fundo_Classe!, list);
  }

  // Graham e Gordon 07: fund -> quarter -> its finished properties for rent (a quarter with none stays, empty).
  const rented = new Map<string, Map<string, RentedProperty[]>>();
  for (const csv of [input.imovelBefore, input.imovel]) {
    for (const r of csv ? cvmRowsMany(csv, VACANCY_COLUMNS) : []) {
      const quarters = rented.get(r.CNPJ_Fundo_Classe!) ?? new Map<string, RentedProperty[]>();
      rented.set(r.CNPJ_Fundo_Classe!, quarters);
      const list = quarters.get(r.Data_Referencia!) ?? [];
      quarters.set(r.Data_Referencia!, list);
      if (r.Classe === 'Imóveis para renda acabados') list.push({ name: r.Nome_Imovel!, area: num(r.Area), vacancy: num(r.Percentual_Vacancia), revenueShare: num(r.Percentual_Receitas_FII) });
    }
  }

  const assets = new Map<string, Row[]>();
  for (const row of input.ativoTrimestral ? cvmRowsMany(input.ativoTrimestral, ['Valor']) : []) {
    const list = assets.get(row.CNPJ_Fundo_Classe!) ?? [];
    list.push(row);
    assets.set(row.CNPJ_Fundo_Classe!, list);
  }

  const funds: FiiFund[] = [];
  const tickerOf = new Map<string, string>();
  for (const [cnpj, g] of general) {
    if (g.Mercado_Negociacao_Bolsa !== 'S') continue;
    const isin = (g.Codigo_ISIN ?? '').trim();
    const root = ISIN_FII.exec(isin)?.[1];
    if (!root) continue;
    const traded = input.cotahist?.byIsin.get(isin);
    const ticker = traded?.ticker ?? `${root}11`;
    tickerOf.set(cnpj, ticker);

    // The latest quarter with properties; its largest share only when every property has one and one is above zero.
    const rows = properties.get(cnpj) ?? [];
    const quarterEnd = rows.reduce<string | null>((max, r) => (!max || r.Data_Referencia! > max ? r.Data_Referencia! : max), null);
    let top: number | null = null;
    if (quarterEnd) {
      const shares = rows.filter((r) => r.Data_Referencia === quarterEnd).map((r) => num(r.Percentual_Receitas_FII));
      if (shares.every((s) => s !== null) && shares.some((s) => s! > 0)) top = Math.max(...(shares as number[])) * 100;
    }
    // L19b: the largest asset of the latest quarter over the sum of the assets of that quarter, every value filed.
    const own = assets.get(cnpj) ?? [];
    const assetQuarterEnd = own.reduce<string | null>((max, r) => (!max || r.Data_Referencia! > max ? r.Data_Referencia! : max), null);
    let topAsset: number | null = null;
    if (assetQuarterEnd) {
      const values = own.filter((r) => r.Data_Referencia === assetQuarterEnd).map((r) => num(r.Valor));
      const sum = values.reduce<number>((t, v) => t + (v ?? 0), 0);
      if (values.every((v) => v !== null && v >= 0) && sum > 0) topAsset = (Math.max(...(values as number[])) / sum) * 100;
    }
    const quarters = rented.get(cnpj) ?? new Map<string, RentedProperty[]>();
    const [last, previous] = [...quarters.keys()].sort().reverse();
    const tradingDays = input.cotahist?.tradingDays ?? 0;
    funds.push({
      ticker,
      cnpj,
      isin,
      startDate: /^\d{4}-\d{2}-\d{2}$/.test(g.Data_Funcionamento ?? '') ? g.Data_Funcionamento! : null,
      quarterEnd,
      topPropertyRevenuePct: top,
      liquidityMonth: traded && tradingDays > 0 ? input.cotahist!.month : null,
      avgDailyLiquidity: traded && tradingDays > 0 ? Math.round((traded.volume / tradingDays) * 100) / 100 : null,
      assetQuarterEnd,
      topAssetPct: topAsset === null ? null : Math.round(topAsset * 10000) / 10000,
      vacancy: last ? vacancyOf(last, quarters.get(last)!, previous ? quarters.get(previous)! : []) : null,
    });
  }

  // Two registrations of the CVM with the same ticker (the same ISIN filed by two CNPJs, as after the move from fund
  // to class): which one the exchange trades is unknown, so the ticker is left out and its questions stay pending.
  const owners = new Map<string, number>();
  for (const f of funds) owners.set(f.ticker, (owners.get(f.ticker) ?? 0) + 1);
  const ambiguous = new Set([...owners].filter(([, n]) => n > 1).map(([t]) => t));

  const months: FiiMonth[] = [];
  for (const csv of input.complemento) {
    for (const r of cvmRows(csv, COMPLEMENTO_COLUMNS)) {
      const ticker = tickerOf.get(r.CNPJ_Fundo_Classe!);
      if (!ticker || ambiguous.has(ticker) || !/^\d{4}-\d{2}/.test(r.Data_Referencia ?? '')) continue;
      months.push({
        ticker,
        month: r.Data_Referencia!.slice(0, 7),
        netWorth: num(r.Patrimonio_Liquido),
        holders: num(r.Total_Numero_Cotistas),
        navPerShare: num(r.Valor_Patrimonial_Cotas),
        dividendYield: num(r.Percentual_Dividend_Yield_Mes),
        equityReturn: num(r.Percentual_Rentabilidade_Patrimonial_Mes),
        adminFee: num(r.Percentual_Despesas_Taxa_Administracao),
      });
    }
  }
  months.sort((a, b) => (a.ticker === b.ticker ? a.month.localeCompare(b.month) : a.ticker.localeCompare(b.ticker)));
  return { funds: funds.filter((f) => !ambiguous.has(f.ticker)), months };
}

// ------------------------------------------------------------------------------------------------------------ rules

/** A rule of a question of FIIs takes an indicator of FIIs; of stocks, one of stocks (carteira L21). */
export function validateRule(rule: unknown, assetClass: 'REAL_ESTATE_FUND' | 'STOCK' = 'REAL_ESTATE_FUND'): QuestionRule {
  const r = rule as Partial<QuestionRule> | null;
  const allowed: readonly string[] = assetClass === 'STOCK' ? STOCK_INDICATORS : INDICATORS;
  if (!r || !allowed.includes(r.indicator as string)) throw new CodedError('RATING_RULE_INVALID', 'Unknown indicator for this type of asset');
  if (!OPS.includes(r.op as Op)) throw new CodedError('RATING_RULE_INVALID', 'The comparison is one of >=, <=, >, <');
  if (typeof r.limit !== 'number' || !Number.isFinite(r.limit)) throw new CodedError('RATING_RULE_INVALID', 'The limit must be a number');
  return { indicator: r.indicator as Indicator, op: r.op as Op, limit: r.limit };
}

const compare = (value: number, op: Op, limit: number): boolean =>
  op === '>=' ? value >= limit : op === '<=' ? value <= limit : op === '>' ? value > limit : value < limit;

const pending = (missing: Missing, ref: string | null = null): AutoAnswer => ({ yes: null, value: null, ref, missing });

const monthIndex = (m: string): number => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;

/** Years from start to today, counting the fraction of the year under way. */
function yearsSince(start: string, today: string): number {
  const [sy, sm, sd] = start.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  let years = ty - sy;
  if (tm < sm || (tm === sm && td < sd)) years -= 1;
  const last = Date.UTC(sy + years, sm - 1, sd);
  const next = Date.UTC(sy + years + 1, sm - 1, sd);
  return years + (Date.UTC(ty, tm - 1, td) - last) / (next - last);
}

export interface RuleData {
  fund: FiiFund | null;
  /** Its informes mensais, any order. */
  months: readonly FiiMonth[];
  /** The latest quote the app has for the ticker. */
  quote: { close: number; date: string } | null;
  /** The latest rate of the Tesouro IPCA+ the app has (treasury-rate.ts). */
  realRate?: { date: string; ratePct: number } | null;
  /** 'YYYY-MM-DD' */
  today: string;
}

/** An informe trimestral comes up to 45 days after its quarter: past this age the fund skipped one. */
const REPORT_MAX_AGE_DAYS = 200;
/** A rate older than this does not compare with the quote of today. */
const RATE_MAX_AGE_DAYS = 10;
/** The rate when it is recent enough, else null. */
export const freshRate = (rate: { date: string; ratePct: number } | null | undefined, today: string): number | null =>
  rate && Date.parse(today) - Date.parse(rate.date) <= RATE_MAX_AGE_DAYS * 86_400_000 ? rate.ratePct : null;

/**
 * The dividend yield of 12 months on the price (carteira L20): the income per quota of the 12 latest informes (the DY
 * of each month x the book value of the quota of that month, since the CVM files the DY on the book value) over the
 * latest quote, in %. Pending with a missing month, a blank yield or book value, yields zeroed in every month or no quote.
 */
/** Book value of a quota moving by this factor between two informes = a split or a grouping (a 2:1 is the smallest). */
const SPLIT_RATIO = 1.8;
/** A quote below half or above twice the latest book value of the quota = a split or grouping after that informe. */
const QUOTE_SPLIT_RATIO = 2;

export function dy12mOnPricePct(months: readonly FiiMonth[], quote: { close: number } | null): { value: number } | { missing: Missing } {
  const sorted = [...months].sort((a, b) => a.month.localeCompare(b.month));
  const latest = sorted[sorted.length - 1];
  if (!latest) return { missing: 'no_data' };
  const end = monthIndex(latest.month);
  const window = sorted.filter((m) => monthIndex(m.month) > end - 12);
  if (window.length !== 12) return { missing: 'missing_months' };
  if (window.some((m) => m.dividendYield === null || m.navPerShare === null || m.navPerShare <= 0) || window.every((m) => m.dividendYield === 0)) {
    return { missing: 'not_filled' };
  }
  if (!quote || !(quote.close > 0)) return { missing: 'no_quote' };
  // A split or a grouping of the quotas changes the book value of one quota by a multiple: the income per quota of the
  // months before it is not comparable with the quote of today. Seen as a jump of the book value between two informes,
  // or a quote far from the latest book value (a split after the latest informe). Then it stays pending.
  const jump = (a: number, b: number): boolean => a / b >= SPLIT_RATIO || b / a >= SPLIT_RATIO;
  if (window.some((m, i) => i > 0 && jump(m.navPerShare!, window[i - 1]!.navPerShare!))) return { missing: 'split' };
  const ptb = quote.close / latest.navPerShare!;
  if (ptb < 1 / QUOTE_SPLIT_RATIO || ptb > QUOTE_SPLIT_RATIO) return { missing: 'split' };
  const perQuota = window.reduce((t, m) => t + m.dividendYield! * m.navPerShare!, 0);
  return { value: Math.round((perQuota / quote.close) * 100 * 1e8) / 1e8 };
}

/** The answer of a rule for one fund, or why it stays pending. */
export function evaluateRule(rule: QuestionRule, data: RuleData): AutoAnswer {
  const sorted = [...data.months].sort((a, b) => a.month.localeCompare(b.month));
  const latest = sorted[sorted.length - 1];
  const answer = (value: number, ref: string): AutoAnswer => ({ yes: compare(value, rule.op, rule.limit), value, ref, missing: null });

  /** The twelve informes up to the latest one, or null when one of them is missing. */
  const twelve = (): FiiMonth[] | null => {
    if (!latest) return null;
    const end = monthIndex(latest.month);
    const window = sorted.filter((m) => monthIndex(m.month) > end - 12);
    return window.length === 12 ? window : null;
  };

  if (!(INDICATORS as readonly string[]).includes(rule.indicator)) return pending('no_data');
  switch (rule.indicator as Indicator) {
    case 'NET_WORTH':
    case 'HOLDERS': {
      if (!latest) return pending('no_data');
      const v = rule.indicator === 'NET_WORTH' ? latest.netWorth : latest.holders;
      return v === null || v <= 0 ? pending('not_filled', latest.month) : answer(v, latest.month);
    }
    case 'PRICE_TO_BOOK': {
      if (!latest) return pending('no_data');
      if (latest.navPerShare === null || latest.navPerShare <= 0) return pending('not_filled', latest.month);
      if (!data.quote || !(data.quote.close > 0)) return pending('no_quote', latest.month);
      return answer(Math.round((data.quote.close / latest.navPerShare) * 10000) / 10000, latest.month);
    }
    case 'FUND_AGE_YEARS': {
      if (!data.fund) return pending('no_data');
      const ref = latest?.month ?? null;
      if (!data.fund.startDate) return pending('not_filled', ref);
      return answer(Math.round(yearsSince(data.fund.startDate, data.today) * 100) / 100, ref ?? data.fund.startDate);
    }
    case 'MONTHS_WITH_INCOME_12M': {
      if (!latest) return pending('no_data');
      const window = twelve();
      if (!window) return pending('missing_months', latest.month);
      if (window.every((m) => !m.dividendYield)) return pending('not_filled', latest.month);
      return answer(window.filter((m) => (m.dividendYield ?? 0) > 0).length, latest.month);
    }
    case 'EQUITY_RETURN_12M': {
      if (!latest) return pending('no_data');
      const window = twelve();
      if (!window) return pending('missing_months', latest.month);
      if (window.some((m) => m.equityReturn === null) || window.every((m) => m.equityReturn === 0)) return pending('not_filled', latest.month);
      const total = window.reduce((acc, m) => acc * (1 + m.equityReturn!), 1) - 1;
      return answer(Math.round(total * 100 * 1e8) / 1e8, latest.month);
    }
    case 'AVG_DAILY_LIQUIDITY': {
      if (!data.fund?.liquidityMonth || data.fund.avgDailyLiquidity === null) return pending(data.fund ? 'not_filled' : 'no_data');
      return answer(data.fund.avgDailyLiquidity, data.fund.liquidityMonth);
    }
    case 'ADMIN_FEE_12M': {
      if (!latest) return pending('no_data');
      const window = twelve();
      if (!window) return pending('missing_months', latest.month);
      if (window.some((m) => m.adminFee === null) || window.every((m) => m.adminFee === 0)) return pending('not_filled', latest.month);
      return answer(Math.round(window.reduce((t, m) => t + m.adminFee!, 0) * 100 * 1e8) / 1e8, latest.month);
    }
    case 'DY_MIN_OVER_AVG_12M': {
      if (!latest) return pending('no_data');
      const window = twelve();
      if (!window) return pending('missing_months', latest.month);
      if (window.some((m) => m.dividendYield === null) || window.every((m) => m.dividendYield === 0)) return pending('not_filled', latest.month);
      const yields = window.map((m) => m.dividendYield!);
      const average = yields.reduce((t, v) => t + v, 0) / yields.length;
      return answer(Math.round((Math.min(...yields) / average) * 100 * 1e8) / 1e8, latest.month);
    }
    case 'CONCENTRATION_BY_TYPE': {
      // The type comes from the latest informe trimestral: properties in it -> by revenue; none -> by assets.
      const fund = data.fund;
      const quarter = [fund?.quarterEnd ?? null, fund?.assetQuarterEnd ?? null].reduce<string | null>((m, q) => (q && (!m || q > m) ? q : m), null);
      if (!fund || !quarter) return pending('no_data');
      const basis = fund.quarterEnd === quarter ? 'property_revenue' : 'asset_share';
      const value = basis === 'property_revenue' ? fund.topPropertyRevenuePct : fund.topAssetPct;
      if (value === null) return { ...pending('not_filled', quarter), basis };
      return { ...answer(value, quarter), basis };
    }
    case 'DY_12M_ON_PRICE': {
      const v = dy12mOnPricePct(sorted, data.quote);
      return 'missing' in v ? pending(v.missing, latest?.month ?? null) : answer(v.value, latest!.month);
    }
    case 'DY_MINUS_IPCA': {
      const dy = dy12mOnPricePct(sorted, data.quote);
      if ('missing' in dy) return pending(dy.missing, latest?.month ?? null);
      const rate = freshRate(data.realRate, data.today);
      return rate === null ? pending('no_rate', latest!.month) : answer(Math.round((dy.value - rate) * 1e8) / 1e8, latest!.month);
    }
    case 'VACANCY': {
      const v = data.fund?.vacancy;
      if (!v) return pending('no_data');
      if (Date.parse(data.today) - Date.parse(v.quarterEnd) > REPORT_MAX_AGE_DAYS * 86_400_000) return pending('old_report', v.quarterEnd);
      return v.pct === null ? pending(v.missing ?? 'not_filled', v.quarterEnd) : answer(v.pct, v.quarterEnd);
    }
    case 'TOP_PROPERTY_REVENUE': {
      if (!data.fund?.quarterEnd) return pending('no_data');
      if (data.fund.topPropertyRevenuePct === null) return pending('not_filled', data.fund.quarterEnd);
      return answer(data.fund.topPropertyRevenuePct, data.fund.quarterEnd);
    }
  }
}

/**
 * The answer used for a question of one asset. Without a rule: the user's answer, as in L16. With a rule: the data
 * answers; a change by the user wins until the next informe (it remembers the ref the data had when it was made). With
 * no data, the user's answer stays: the data never replaces an answer with something less exact.
 */
export function resolveAnswer(input: { auto: AutoAnswer | null; manual: { yes: boolean; autoRef: string | null } | null }): { yes: boolean | null; origin: 'AUTO' | 'MANUAL' | null } {
  const { auto, manual } = input;
  if (auto && auto.yes !== null) {
    if (manual && manual.autoRef !== null && manual.autoRef === auto.ref) return { yes: manual.yes, origin: 'MANUAL' };
    return { yes: auto.yes, origin: 'AUTO' };
  }
  return manual ? { yes: manual.yes, origin: 'MANUAL' } : { yes: null, origin: null };
}

export interface AnsweredQuestion {
  id: string;
  /** The answer used: the data's, or the user's. */
  yes: boolean | null;
  origin: 'AUTO' | 'MANUAL' | null;
  /** What the data says for a question with a rule (with why it is pending); null without a rule. */
  auto: AutoAnswer | null;
}

/** The answers of one asset to the questions of its type: by rule where there is one, the user's otherwise. */
export function answerQuestions(
  questions: ReadonlyArray<{ id: string; rule: QuestionRule | null }>,
  manual: ReadonlyMap<string, { yes: boolean; autoRef: string | null }>,
  data: RuleData | StockRuleData | null,
  /** Graham e Gordon 02: a question whose indicator does not serve the type of the asset has no answer at all. */
  type: AnalysisType | null = null,
): AnsweredQuestion[] {
  return questions.map((q) => {
    if (q.rule && !appliesToType(q.rule.indicator, type)) return { id: q.id, yes: null, origin: null, auto: pending('not_for_type') };
    const auto = !q.rule
      ? null
      : !data
        ? pending('no_data')
        : 'kind' in data && data.kind === 'stock'
          ? (STOCK_INDICATORS as readonly string[]).includes(q.rule.indicator)
            ? evaluateStockRule(q.rule as { indicator: StockIndicator; op: Op; limit: number }, data)
            : pending('no_data')
          : evaluateRule(q.rule, data as RuleData);
    return { id: q.id, ...resolveAnswer({ auto, manual: manual.get(q.id) ?? null }), auto };
  });
}
