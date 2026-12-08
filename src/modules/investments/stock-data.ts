import type { AutoAnswer, CotahistLiquidity, Missing, Op } from './fii-data.js';

/**
 * Carteira L21: the yes/no questions of stocks answered from public data. Pure: no network, no database.
 *
 * Sources (no login):
 *   - the registration form of the CVM (FCA, valor_mobiliario): ticker -> company, class of the share, listing segment
 *     and the date the company was listed;
 *   - the annual statements of the CVM (DFP): revenue, EBIT, net income, earnings per share, equity, loans, cash and
 *     the dividends and interest on equity of the year (DVA, value added). The consolidated statement when the company files one, the
 *     individual otherwise (a company without subsidiaries files only that one);
 *   - the quarterly statements of the CVM (ITR, carteira L21b): with the DFP of the year before, the last twelve months
 *     up to the latest quarter (ttmOf) and the balance at its end;
 *   - the monthly quotes file of the B3 (COTAHIST): traded volume of the round lot, for the daily liquidity.
 *
 * Same rule as the FIIs (fii-data.ts): an answer follows EXACTLY what the question asks. Accounts are matched by code
 * AND description, so a statement in another layout (banks, insurers) leaves them empty and the question pending,
 * never a number read from an account that means something else.
 */

export const STOCK_INDICATORS = [
  'PROFIT_YEARS_5Y', // anos com lucro líquido positivo entre os 5 últimos exercícios
  'ROE_12M', // lucro líquido dos últimos 12 meses ÷ patrimônio líquido no fim do período, %
  'NET_DEBT_TO_EBIT_12M', // (empréstimos e financiamentos − caixa e aplicações) no fim do período ÷ EBIT de 12 meses, vezes
  'DIVIDEND_YEARS_5Y', // anos com dividendos ou JCP declarados entre os 5 últimos exercícios
  'REVENUE_GROWTH_5Y', // receita do último exercício sobre a de 5 anos antes, % de variação
  'NET_MARGIN_12M', // lucro líquido ÷ receita dos últimos 12 meses, %
  'NOVO_MERCADO', // 1 no segmento Novo Mercado, 0 em outro
  'STOCK_LIQUIDITY', // volume financeiro médio por pregão no último mês, R$ (COTAHIST, lote padrão)
  'LISTED_YEARS', // anos desde o início da listagem
  'PE_12M_WITH_PROFIT', // cotação ÷ lucro por ação da classe em 12 meses; com prejuízo responde "não"
] as const;
export type StockIndicator = (typeof STOCK_INDICATORS)[number];

export interface StockCompany {
  ticker: string;
  cnpj: string;
  shareClass: 'ON' | 'PN' | 'UNIT' | null;
  segment: string | null;
  /** 'YYYY-MM-DD' (Data_Inicio_Listagem), null when blank. */
  listingStart: string | null;
  /** Data_Referencia of the FCA it comes from, 'YYYY-MM-DD'. */
  fcaRef: string;
  liquidityMonth: string | null;
  avgDailyLiquidity: number | null;
}

/** One fiscal year of a company. Amounts in the scale of the DFP (thousands): only ratios are taken from them. */
export interface StockYear {
  cnpj: string;
  year: number;
  revenue: number | null;
  ebit: number | null;
  netIncome: number | null;
  equity: number | null;
  loans: number | null;
  cash: number | null;
  /** Dividends and interest on equity of the year (DVA, 7.xx.04.01/02); 0 = none; null = no DVA read. */
  dividends: number | null;
  epsOn: number | null;
  epsPn: number | null;
}

/**
 * The last twelve months of a company up to its latest period (carteira L21b): flows of twelve months and the balance at
 * the end of the period. Built by ttmOf from the DFP and the ITR.
 */
export interface StockTtm {
  cnpj: string;
  /** 'YYYY-MM-DD': the end of the latest quarter (ITR) or of the latest fiscal year (DFP). */
  periodEnd: string;
  revenue: number | null;
  ebit: number | null;
  netIncome: number | null;
  equity: number | null;
  loans: number | null;
  cash: number | null;
  epsOn: number | null;
  epsPn: number | null;
}

export interface StockRuleData {
  kind: 'stock';
  company: StockCompany | null;
  years: readonly StockYear[];
  /** L21b: the last twelve months; null when they do not close exactly. */
  ttm: StockTtm | null;
  quote: { close: number; date: string } | null;
  /** 'YYYY-MM-DD' */
  today: string;
}

type Row = Record<string, string>;

const num = (s: string | undefined): number | null => {
  if (s === undefined || s.trim() === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const dateOrNull = (s: string | undefined): string | null => (s && /^\d{4}-\d{2}-\d{2}$/.test(s.trim()) ? s.trim() : null);

function rowsOf(csv: string): Row[] {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const head = (lines.shift() ?? '').split(';');
  return lines.map((l) => {
    const cells = l.split(';');
    return Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? '').trim()]));
  });
}

const CLASS_OF: Record<string, StockCompany['shareClass']> = {
  'ações ordinárias': 'ON',
  'ações preferenciais': 'PN',
  units: 'UNIT',
};

/**
 * The tickers traded on the exchange, from fca_cia_aberta_valor_mobiliario (the latest filing of each ticker), with the
 * liquidity of the B3 when given. A ticker filed by two companies is left out: which one it is, is unknown.
 */
export function companiesFromFca(csv: string, liquidity?: Pick<CotahistLiquidity, 'month' | 'tradingDays' | 'stocks'>): StockCompany[] {
  const latest = new Map<string, Row>();
  const owners = new Map<string, Set<string>>();
  for (const r of rowsOf(csv)) {
    const ticker = (r.Codigo_Negociacao ?? '').toUpperCase();
    if (!ticker || r.Mercado !== 'Bolsa' || (r.Data_Fim_Negociacao ?? '') !== '') continue;
    owners.set(ticker, (owners.get(ticker) ?? new Set()).add(r.CNPJ_Companhia ?? ''));
    const prev = latest.get(ticker);
    const key = (x: Row) => `${x.Data_Referencia}|${String(Number(x.Versao ?? 0)).padStart(6, '0')}`;
    if (!prev || key(r) >= key(prev)) latest.set(ticker, r);
  }
  const out: StockCompany[] = [];
  for (const [ticker, r] of latest) {
    if ((owners.get(ticker)?.size ?? 0) > 1) continue;
    const volume = liquidity?.stocks.get(ticker);
    const days = liquidity?.tradingDays ?? 0;
    out.push({
      ticker,
      cnpj: r.CNPJ_Companhia!,
      shareClass: CLASS_OF[(r.Valor_Mobiliario ?? '').toLocaleLowerCase('pt-BR')] ?? null,
      segment: (r.Segmento ?? '') === '' ? null : r.Segmento!,
      listingStart: dateOrNull(r.Data_Inicio_Listagem),
      fcaRef: r.Data_Referencia!,
      liquidityMonth: volume !== undefined && days > 0 ? liquidity!.month : null,
      avgDailyLiquidity: volume !== undefined && days > 0 ? Math.round((volume / days) * 100) / 100 : null,
    });
  }
  return out;
}

type Kind = 'DRE' | 'BPA' | 'BPP' | 'DVA';
type Field = Exclude<keyof StockYear, 'cnpj' | 'year'>;

/** Which account fills which field: by code AND description (other layouts, as banks', fill none of these). */
function fieldOf(kind: Kind, code: string, desc: string): Field | 'loans' | 'cash' | null {
  const d = desc.trim();
  if (kind === 'DRE') {
    if (code === '3.01' && d.startsWith('Receita de Venda')) return 'revenue';
    if (code === '3.05' && d.startsWith('Resultado Antes do Resultado Financeiro')) return 'ebit';
    if (code === '3.11' && d.toLocaleLowerCase('pt-BR').startsWith('lucro')) return 'netIncome';
    if (code.startsWith('3.99.01.') && d === 'ON') return 'epsOn';
    if (code.startsWith('3.99.01.') && d === 'PN') return 'epsPn';
    return null;
  }
  if (kind === 'BPP') {
    if (/^2\.\d\d$/.test(code) && d.startsWith('Patrimônio Líquido')) return 'equity';
    if ((code === '2.01.04' || code === '2.02.01') && d.startsWith('Empréstimos e Financiamentos')) return 'loans';
    return null;
  }
  if (kind === 'BPA') {
    if ((code === '1.01.01' && d.startsWith('Caixa e Equivalentes')) || (code === '1.01.02' && d.startsWith('Aplicações Financeiras'))) return 'cash';
    return null;
  }
  return null;
}

/** loans and cash add two accounts each: both must be there. */
const PARTS: Partial<Record<Field, string[]>> = { loans: ['2.01.04', '2.02.01'], cash: ['1.01.01', '1.01.02'] };

/**
 * Reads the DFP csv files line by line (fii-data.loader.ts streams them as they unzip). Call file() before the lines of
 * each file (its first line is the header). A value seen in two files keeps the one of the newer DFP (DT_REFER); the
 * consolidated statement wins over the individual.
 */
/** The accounts each statement is read for: a line without one of them is skipped before it is split. */
const WANTED_LINE: Record<Kind, RegExp> = {
  DRE: /;3\.(01|05|11|99\.01\.\d\d);/,
  BPA: /;1\.01\.0[12];/,
  BPP: /;2\.\d\d(\.0[14])?;/,
  DVA: /;7\.\d\d\.04\.0[12];/,
};

export function dfpReader(companies?: ReadonlySet<string>) {
  type Cell = { value: number; refer: string; consolidated: boolean };
  const cells = new Map<string, Map<string, Cell>>(); // cnpj|year -> field(+code) -> value
  const dvaSeen = new Set<string>(); // cnpj|year|consolidated with a DVA
  let kind: Kind = 'DRE';
  let consolidated = true;
  let head: Record<string, number> | null = null;

  const keep = (key: string, slot: string, cell: Cell) => {
    const m = cells.get(key) ?? new Map<string, Cell>();
    const prev = m.get(slot);
    const better = !prev || (cell.consolidated && !prev.consolidated) || (cell.consolidated === prev.consolidated && cell.refer > prev.refer);
    if (better) m.set(slot, cell);
    cells.set(key, m);
  };

  return {
    file(k: Kind, isConsolidated: boolean) {
      kind = k;
      consolidated = isConsolidated;
      head = null;
    },
    line(line: string) {
      const text = line.replace(/\r$/, '');
      if (text.trim() === '') return;
      if (!head) {
        head = Object.fromEntries(text.split(';').map((h, i) => [h, i]));
        return;
      }
      // Lines of ~700 MB of text pass here: a company or an account not read is left out before splitting the line.
      if (companies && !companies.has(text.slice(0, text.indexOf(';')))) return;
      if (kind === 'DVA') {
        // A DVA of the year was filed: without lines of dividends or interest on equity it declared none (0).
        const end = head['DT_FIM_EXERC'] ?? 10;
        dvaSeen.add(`${text.slice(0, text.indexOf(';'))}|${Number(text.split(';', end + 1)[end]?.slice(0, 4))}|${consolidated}`);
      }
      if (!WANTED_LINE[kind].test(text)) return;
      const c = text.split(';');
      const get = (name: string) => (head![name] === undefined ? '' : (c[head![name]!] ?? '').trim());
      const code = get('CD_CONTA');
      const year = Number(get('DT_FIM_EXERC').slice(0, 4));
      if (!year) return;
      const key = `${get('CNPJ_CIA')}|${year}`;
      const refer = get('DT_REFER');
      const value = num(get('VL_CONTA'));
      if (kind === 'DVA') {
        const desc = get('DS_CONTA');
        if (!/^7\.\d\d\.04\.0[12]$/.test(code) || !(desc.startsWith('Dividendos') || desc.startsWith('Juros sobre o Capital'))) return;
        // Interest on equity and dividends of the year add up: one slot per code.
        keep(key, `dividends|${code}|${consolidated}`, { value: value ?? 0, refer, consolidated });
        return;
      }
      const field = fieldOf(kind, code, get('DS_CONTA'));
      if (!field || value === null) return;
      keep(key, PARTS[field] ? `${field}|${code}` : field, { value, refer, consolidated });
    },
    result(): StockYear[] {
      const out: StockYear[] = [];
      for (const [key, m] of cells) {
        const [cnpj, y] = key.split('|') as [string, string];
        const one = (f: Field) => m.get(f)?.value ?? null;
        const both = (f: 'loans' | 'cash') => {
          const parts = PARTS[f]!.map((code) => m.get(`${f}|${code}`));
          return parts.every(Boolean) ? parts.reduce((t, p) => t + p!.value, 0) : null;
        };
        // Dividends: the consolidated DVA when there is one, else the individual; a DVA without them = 0.
        const fromDmpl = (cons: boolean) =>
          dvaSeen.has(`${key}|${cons}`) ? [...m.entries()].filter(([s]) => s.startsWith('dividends|') && s.endsWith(`|${cons}`)).reduce((t, [, c]) => t + c.value, 0) : null;
        out.push({
          cnpj,
          year: Number(y),
          revenue: one('revenue'),
          ebit: one('ebit'),
          netIncome: one('netIncome'),
          equity: one('equity'),
          loans: both('loans'),
          cash: both('cash'),
          dividends: fromDmpl(true) ?? fromDmpl(false),
          epsOn: one('epsOn'),
          epsPn: one('epsPn'),
        });
      }
      // Companies seen only in a DVA still get their year.
      for (const seen of dvaSeen) {
        const [cnpj, y] = seen.split('|') as [string, string];
        if (!cells.has(`${cnpj}|${y}`)) out.push({ cnpj, year: Number(y), revenue: null, ebit: null, netIncome: null, equity: null, loans: null, cash: null, dividends: 0, epsOn: null, epsPn: null });
      }
      out.sort((a, b) => (a.cnpj === b.cnpj ? a.year - b.year : a.cnpj.localeCompare(b.cnpj)));
      return out.filter((y, i) => i === 0 || y.cnpj !== out[i - 1]!.cnpj || y.year !== out[i - 1]!.year);
    },
  };
}

type Flow = 'revenue' | 'ebit' | 'netIncome' | 'epsOn' | 'epsPn';
const FLOWS: readonly Flow[] = ['revenue', 'ebit', 'netIncome', 'epsOn', 'epsPn'];

/** One quarter of a company in the ITR: its flows by period ('ini|fim') and the balance at the end of the quarter. */
export interface ItrQuarter {
  cnpj: string;
  /** 'YYYY-MM-DD' */
  end: string;
  flows: Record<string, Partial<Record<Flow, number>>>;
  equity: number | null;
  loans: number | null;
  cash: number | null;
}

/**
 * Reads the ITR csv files (DRE, BPA, BPP) line by line, as dfpReader. Keeps every period of the DRE (the accumulated of
 * the year, the quarter alone, and the same of the year before) and the balance at the end of each quarter. The
 * consolidated statement wins over the individual, and a newer version over an older one.
 */
export function itrReader(companies?: ReadonlySet<string>) {
  type Cell = { value: number; rank: string };
  const cells = new Map<string, Map<string, Cell>>(); // cnpj|end -> slot -> value
  let kind: Kind = 'DRE';
  let consolidated = true;
  let head: Record<string, number> | null = null;
  return {
    file(k: Exclude<Kind, 'DVA'>, isConsolidated: boolean) {
      kind = k;
      consolidated = isConsolidated;
      head = null;
    },
    line(line: string) {
      const text = line.replace(/\r$/, '');
      if (text.trim() === '') return;
      if (!head) {
        head = Object.fromEntries(text.split(';').map((h, i) => [h, i]));
        return;
      }
      if (companies && !companies.has(text.slice(0, text.indexOf(';')))) return;
      if (!WANTED_LINE[kind].test(text)) return;
      const c = text.split(';');
      const get = (name: string) => (head![name] === undefined ? '' : (c[head![name]!] ?? '').trim());
      const field = fieldOf(kind, get('CD_CONTA'), get('DS_CONTA'));
      const value = num(get('VL_CONTA'));
      if (!field || value === null) return;
      const end = get('DT_REFER');
      const fim = get('DT_FIM_EXERC');
      // The balance only at the end of the quarter itself (the other column is the end of the year before).
      if (kind !== 'DRE' && fim !== end) return;
      const slot = kind === 'DRE' ? `flow|${get('DT_INI_EXERC')}|${fim}|${field}` : PARTS[field] ? `bal|${field}|${get('CD_CONTA')}` : `bal|${field}`;
      const key = `${get('CNPJ_CIA')}|${end}`;
      const rank = `${consolidated ? 1 : 0}|${String(Number(get('VERSAO') || 0)).padStart(6, '0')}`;
      const m = cells.get(key) ?? new Map<string, Cell>();
      const prev = m.get(slot);
      if (!prev || rank > prev.rank) m.set(slot, { value, rank });
      cells.set(key, m);
    },
    result(): ItrQuarter[] {
      const out: ItrQuarter[] = [];
      for (const [key, m] of cells) {
        const [cnpj, end] = key.split('|') as [string, string];
        const flows: ItrQuarter['flows'] = {};
        for (const [slot, cell] of m) {
          if (!slot.startsWith('flow|')) continue;
          const [, ini, fim, field] = slot.split('|') as [string, string, string, Flow];
          (flows[`${ini}|${fim}`] ??= {})[field] = cell.value;
        }
        const both = (f: 'loans' | 'cash') => {
          const parts = PARTS[f]!.map((code) => m.get(`bal|${f}|${code}`));
          return parts.every(Boolean) ? parts.reduce((t, p) => t + p!.value, 0) : null;
        };
        out.push({ cnpj, end, flows, equity: m.get('bal|equity')?.value ?? null, loans: both('loans'), cash: both('cash') });
      }
      return out.sort((a, b) => (a.cnpj === b.cnpj ? a.end.localeCompare(b.end) : a.cnpj.localeCompare(b.cnpj)));
    },
  };
}

const eps8 = (n: number) => Math.round(n * 1e8) / 1e8;

/**
 * The last twelve months of one company (L21b). When its latest ITR is newer than its latest DFP:
 *   twelve months = the fiscal year before (DFP) − its accumulated until the same quarter + the accumulated of this year,
 * every piece from the ITR of the quarter (the accumulated of this year and the same period of the year before) and the
 * DFP; the balance at the end of the quarter. Otherwise the latest fiscal year. Null when the pieces do not close
 * exactly: no fiscal year before, no same period of the year before, or a fiscal year that does not start in January.
 */
export function ttmOf(years: readonly StockYear[], quarters: readonly ItrQuarter[]): StockTtm | null {
  const last = years.reduce<StockYear | null>((m, y) => (!m || y.year > m.year ? y : m), null);
  const q = quarters.reduce<ItrQuarter | null>((m, x) => (!m || x.end > m.end ? x : m), null);
  const annualEnd = last ? `${last.year}-12-31` : '';
  if (!q || (last && q.end <= annualEnd)) {
    if (!last) return null;
    return { cnpj: last.cnpj, periodEnd: annualEnd, revenue: last.revenue, ebit: last.ebit, netIncome: last.netIncome, equity: last.equity, loans: last.loans, cash: last.cash, epsOn: last.epsOn, epsPn: last.epsPn };
  }
  const y = Number(q.end.slice(0, 4));
  const cur = q.flows[`${y}-01-01|${q.end}`];
  const prev = q.flows[`${y - 1}-01-01|${y - 1}${q.end.slice(4)}`];
  const before = years.find((x) => x.year === y - 1);
  if (!cur || !prev || !before) return null;
  const twelve = (f: Flow): number | null => {
    const a = before[f];
    const p = prev[f];
    const c = cur[f];
    if (a === null || p === undefined || c === undefined) return null;
    return f === 'epsOn' || f === 'epsPn' ? eps8(a - p + c) : a - p + c;
  };
  const [revenue, ebit, netIncome, epsOn, epsPn] = FLOWS.map(twelve) as [number | null, number | null, number | null, number | null, number | null];
  return { cnpj: q.cnpj, periodEnd: q.end, revenue, ebit, netIncome, equity: q.equity, loans: q.loans, cash: q.cash, epsOn, epsPn };
}

// ------------------------------------------------------------------------------------------------------------ rules

const compare = (value: number, op: Op, limit: number): boolean =>
  op === '>=' ? value >= limit : op === '<=' ? value <= limit : op === '>' ? value > limit : value < limit;
const pending = (missing: Missing, ref: string | null = null): AutoAnswer => ({ yes: null, value: null, ref, missing });
const round = (n: number) => Math.round(n * 1e8) / 1e8;

function yearsSince(start: string, today: string): number {
  const [sy, sm, sd] = start.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  let years = ty - sy;
  if (tm < sm || (tm === sm && td < sd)) years -= 1;
  const last = Date.UTC(sy + years, sm - 1, sd);
  const next = Date.UTC(sy + years + 1, sm - 1, sd);
  return years + (Date.UTC(ty, tm - 1, td) - last) / (next - last);
}

/** The answer of a rule of stocks for one company, or why it stays pending. */
export function evaluateStockRule(rule: { indicator: StockIndicator; op: Op; limit: number }, data: StockRuleData): AutoAnswer {
  const answer = (value: number, ref: string | null): AutoAnswer => ({ yes: compare(value, rule.op, rule.limit), value, ref, missing: null });
  const byYear = new Map(data.years.map((y) => [y.year, y]));
  const last = data.years.reduce<number | null>((m, y) => (m === null || y.year > m ? y.year : m), null);
  const latest = last === null ? null : byYear.get(last)!;
  const ref = last === null ? null : String(last);
  // L21b: the last twelve months up to the latest quarter (or year).
  const t = data.ttm ?? null;
  const tref = t ? t.periodEnd : null;
  /** The five years up to the latest one, or null when one is missing. */
  const five = (): StockYear[] | null => {
    if (last === null) return null;
    const list = [0, 1, 2, 3, 4].map((i) => byYear.get(last - i));
    return list.every(Boolean) ? (list as StockYear[]) : null;
  };

  switch (rule.indicator) {
    case 'PROFIT_YEARS_5Y':
    case 'DIVIDEND_YEARS_5Y': {
      if (!latest) return pending('no_data');
      const list = five();
      if (!list) return pending('missing_years', ref);
      const field = rule.indicator === 'PROFIT_YEARS_5Y' ? 'netIncome' : 'dividends';
      if (list.some((y) => y[field] === null)) return pending('not_filled', ref);
      return answer(list.filter((y) => (field === 'netIncome' ? y.netIncome! > 0 : y.dividends !== 0)).length, ref);
    }
    case 'ROE_12M': {
      if (!t) return pending('no_data');
      if (t.netIncome === null || t.equity === null) return pending('not_filled', tref);
      if (t.equity <= 0) return pending('not_applicable', tref);
      return answer(round((t.netIncome / t.equity) * 100), tref);
    }
    case 'NET_DEBT_TO_EBIT_12M': {
      if (!t) return pending('no_data');
      if (t.loans === null || t.cash === null || t.ebit === null || t.ebit <= 0) return pending('not_applicable', tref);
      return answer(round((t.loans - t.cash) / t.ebit), tref);
    }
    case 'REVENUE_GROWTH_5Y': {
      if (!latest || last === null) return pending('no_data');
      const before = byYear.get(last - 5);
      if (!before) return pending('missing_years', ref);
      if (latest.revenue === null || before.revenue === null || before.revenue <= 0) return pending('not_applicable', ref);
      return answer(round((latest.revenue / before.revenue - 1) * 100), ref);
    }
    case 'NET_MARGIN_12M': {
      if (!t) return pending('no_data');
      if (t.revenue === null || t.revenue <= 0) return pending('not_applicable', tref);
      if (t.netIncome === null) return pending('not_filled', tref);
      return answer(round((t.netIncome / t.revenue) * 100), tref);
    }
    case 'NOVO_MERCADO': {
      if (!data.company) return pending('no_data');
      if (!data.company.segment) return pending('not_filled', data.company.fcaRef);
      return answer(data.company.segment === 'Novo Mercado' ? 1 : 0, data.company.fcaRef);
    }
    case 'STOCK_LIQUIDITY': {
      if (!data.company) return pending('no_data');
      if (!data.company.liquidityMonth || data.company.avgDailyLiquidity === null) return pending('not_filled');
      return answer(data.company.avgDailyLiquidity, data.company.liquidityMonth);
    }
    case 'LISTED_YEARS': {
      if (!data.company) return pending('no_data');
      if (!data.company.listingStart) return pending('not_filled', data.company.fcaRef);
      return answer(Math.round(yearsSince(data.company.listingStart, data.today) * 100) / 100, data.company.fcaRef);
    }
    case 'PE_12M_WITH_PROFIT': {
      if (!data.company || !t) return pending('no_data');
      const cls = data.company.shareClass;
      if (cls !== 'ON' && cls !== 'PN') return pending('not_applicable', tref);
      const eps = cls === 'ON' ? t.epsOn : t.epsPn;
      if (eps === null) return pending('not_filled', tref);
      // "Teve lucro nos últimos 12 meses e o P/L ...": a loss answers "no" whatever the limit.
      if (eps <= 0) return { yes: false, value: null, ref: tref, missing: null, basis: 'loss' };
      if (!data.quote || !(data.quote.close > 0)) return pending('no_quote', tref);
      return answer(round(data.quote.close / eps), tref);
    }
  }
}
