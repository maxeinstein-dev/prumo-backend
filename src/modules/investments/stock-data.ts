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
  'PE_AVG_5Y', // cotação ÷ média do lucro por ação dos 5 últimos exercícios; média negativa responde "não"
  'PRICE_TO_GRAHAM', // cotação ÷ √(15 × 1,5 × lucro por ação de 12 meses × valor patrimonial por ação)
  'STOCK_PRICE_TO_BOOK', // cotação ÷ valor patrimonial por ação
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
  /** Units only, when the company filed a composition the app reads whole (unitOf). */
  unitOn?: number | null;
  unitPn?: number | null;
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
  /** Without the minorities (Graham e Gordon 04): what the profit per share is about. Unset when not told apart. */
  controllersIncome?: number | null;
  controllersEquity?: number | null;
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
  controllersIncome?: number | null;
  controllersEquity?: number | null;
  /** The equity of the controllers over the shares in circulation, in reais (bookPerShare). */
  bookPerShare?: number | null;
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
 * How many common and preferred shares a unit holds, from the free text the company files ("1 ON / 2 PN", "1 ação
 * ordinária e 4 ações preferenciais", "1 TEST3 + 4 TEST4"). A text not read whole is unknown, never half read.
 */
export function unitOf(text: string): { on: number; pn: number } | null {
  const out = { on: 0, pn: 0 };
  const rest = text.replace(/(\d+)\s*(?:(ON|aç(?:ão|ões) ordinárias?|[A-Z]{4}3)|(PN[A-H]?|aç(?:ão|ões) preferencia(?:l|is)|[A-Z]{4}[4-8]))s?(?![\p{L}\d])/giu, (_all, count: string, on?: string) => {
    out[on ? 'on' : 'pn'] += Number(count);
    return '';
  });
  return out.on + out.pn > 0 && /^[\s/+,.;]*(?:e[\s/+,.;]*)?$/i.test(rest) ? out : null;
}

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
    const unit = unitOf(r.Composicao_BDR_Unit ?? '');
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
      ...(unit && (r.Valor_Mobiliario ?? '').toLocaleLowerCase('pt-BR') === 'units' ? { unitOn: unit.on, unitPn: unit.pn } : {}),
    });
  }
  return out;
}

type Kind = 'DRE' | 'BPA' | 'BPP' | 'DVA';
type Field = Exclude<keyof StockYear, 'cnpj' | 'year' | 'controllersEquity'> | 'minorities' | 'ownEquity';

/** Which account fills which field: by code AND description (other layouts, as banks', fill none of these). */
function fieldOf(kind: Kind, code: string, desc: string): Field | null {
  const d = desc.trim();
  if (kind === 'DRE') {
    if (code === '3.01' && d.startsWith('Receita de Venda')) return 'revenue';
    if (code === '3.05' && d.startsWith('Resultado Antes do Resultado Financeiro')) return 'ebit';
    if (code === '3.11' && d.toLocaleLowerCase('pt-BR').startsWith('lucro')) return 'netIncome';
    // Banks and insurers close their statement at another code, with this very description.
    if ((code === '3.09' || code === '3.13') && d.startsWith('Lucro/Prejuízo Consolidado do Período')) return 'netIncome';
    if (/^3\.(09|11|13)\.01$/.test(code) && /^Atribuído a(os)? Sócios da Empresa Controladora/.test(d)) return 'controllersIncome';
    if (code.startsWith('3.99.01.') && d === 'ON') return 'epsOn';
    if (code.startsWith('3.99.01.') && d === 'PN') return 'epsPn';
    return null;
  }
  if (kind === 'BPP') {
    if (/^2\.\d\d$/.test(code) && d.startsWith('Patrimônio Líquido')) return 'equity';
    if (/^2\.\d\d\.\d\d$/.test(code) && /^(Participação dos Acionistas|Patrimônio Líquido Atribuído aos) Não Controladores/.test(d)) return 'minorities';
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
  DRE: /;3\.(01|05|09|11|13|(09|11|13)\.01|99\.01\.\d\d);/,
  BPA: /;1\.01\.0[12];/,
  BPP: /;2\.\d\d(\.0[1249])?;/,
  DVA: /;7\.\d\d\.04\.0[12];/,
};

/**
 * The slots one account fills. An individual statement has no minorities, so its profit and equity are the ones of the
 * controllers: they stand in when the consolidated one leaves that line at zero, as some companies do.
 */
function slotsOf(field: Field, value: number, consolidated: boolean): Field[] {
  if (field === 'controllersIncome' && value === 0) return [];
  if (!consolidated && field === 'netIncome') return [field, 'controllersIncome'];
  if (!consolidated && field === 'equity') return [field, 'ownEquity'];
  return [field];
}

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
      for (const slot of slotsOf(field, value, consolidated)) keep(key, PARTS[slot] ? `${slot}|${code}` : slot, { value, refer, consolidated });
    },
    result(): StockYear[] {
      const out: StockYear[] = [];
      for (const [key, m] of cells) {
        const [cnpj, y] = key.split('|') as [string, string];
        const one = (f: Field) => m.get(f)?.value ?? null;
        const controllersEquity = equityOfControllers((f) => m.get(f) ?? null);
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
          controllersIncome: m.get('controllersIncome')?.value,
          controllersEquity,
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

/** The equity without the minorities: the consolidated one less them, else the one of the individual statement. */
function equityOfControllers(cell: (f: 'equity' | 'minorities' | 'ownEquity') => { value: number; consolidated: boolean } | null): number | undefined {
  const [equity, minorities] = [cell('equity'), cell('minorities')];
  return equity?.consolidated && minorities?.consolidated ? equity.value - minorities.value : cell('ownEquity')?.value;
}

type Flow = 'revenue' | 'ebit' | 'netIncome' | 'epsOn' | 'epsPn' | 'controllersIncome';
const FLOWS: readonly Flow[] = ['revenue', 'ebit', 'netIncome', 'epsOn', 'epsPn', 'controllersIncome'];

/** One quarter of a company in the ITR: its flows by period ('ini|fim') and the balance at the end of the quarter. */
export interface ItrQuarter {
  cnpj: string;
  /** 'YYYY-MM-DD' */
  end: string;
  flows: Record<string, Partial<Record<Flow, number>>>;
  equity: number | null;
  loans: number | null;
  cash: number | null;
  controllersEquity?: number | null;
}

/**
 * Reads the ITR csv files (DRE, BPA, BPP) line by line, as dfpReader. Keeps every period of the DRE (the accumulated of
 * the year, the quarter alone, and the same of the year before) and the balance at the end of each quarter. The
 * consolidated statement wins over the individual, and a newer version over an older one.
 */
export function itrReader(companies?: ReadonlySet<string>) {
  type Cell = { value: number; rank: string; consolidated: boolean };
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
      const key = `${get('CNPJ_CIA')}|${end}`;
      const rank = `${consolidated ? 1 : 0}|${String(Number(get('VERSAO') || 0)).padStart(6, '0')}`;
      const m = cells.get(key) ?? new Map<string, Cell>();
      for (const f of slotsOf(field, value, consolidated)) {
        const slot = kind === 'DRE' ? `flow|${get('DT_INI_EXERC')}|${fim}|${f}` : PARTS[f] ? `bal|${f}|${get('CD_CONTA')}` : `bal|${f}`;
        const prev = m.get(slot);
        if (!prev || rank > prev.rank) m.set(slot, { value, rank, consolidated });
      }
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
        const controllersEquity = equityOfControllers((f) => m.get(`bal|${f}`) ?? null);
        const both = (f: 'loans' | 'cash') => {
          const parts = PARTS[f]!.map((code) => m.get(`bal|${f}|${code}`));
          return parts.every(Boolean) ? parts.reduce((t, p) => t + p!.value, 0) : null;
        };
        out.push({ cnpj, end, flows, equity: m.get('bal|equity')?.value ?? null, loans: both('loans'), cash: both('cash'), controllersEquity });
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
    return { cnpj: last.cnpj, periodEnd: annualEnd, revenue: last.revenue, ebit: last.ebit, netIncome: last.netIncome, equity: last.equity, loans: last.loans, cash: last.cash, epsOn: last.epsOn, epsPn: last.epsPn, controllersIncome: last.controllersIncome, controllersEquity: last.controllersEquity };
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
    if (a === null || a === undefined || p === undefined || c === undefined) return null;
    return f === 'epsOn' || f === 'epsPn' ? eps8(a - p + c) : a - p + c;
  };
  const [revenue, ebit, netIncome, epsOn, epsPn] = FLOWS.map(twelve) as [number | null, number | null, number | null, number | null, number | null];
  const controllersIncome = twelve('controllersIncome') ?? undefined;
  return { cnpj: q.cnpj, periodEnd: q.end, revenue, ebit, netIncome, equity: q.equity, loans: q.loans, cash: q.cash, epsOn, epsPn, controllersIncome, controllersEquity: q.controllersEquity };
}

export interface Shares {
  on: number;
  pn: number;
}

/** The shares in circulation (without the ones in treasury) of each company at the end of each period, 'cnpj|end'. */
export function capitalFromCvm(csv: string): Map<string, Shares> {
  const out = new Map<string, Shares>();
  const versions = new Map<string, number>();
  for (const r of rowsOf(csv)) {
    const key = `${r.CNPJ_CIA}|${r.DT_REFER}`;
    const version = Number(r.VERSAO ?? 0);
    if (version < (versions.get(key) ?? 0)) continue;
    const net = (kind: 'ORDIN' | 'PREF'): number | null => {
      const total = num(r[`QT_ACAO_${kind}_CAP_INTEGR`]);
      return total === null ? null : total - (num(r[`QT_ACAO_${kind}_TESOURO`]) ?? 0);
    };
    const [on, pn] = [net('ORDIN'), net('PREF')];
    if (on === null || pn === null) continue;
    versions.set(key, version);
    out.set(key, { on, pn });
  }
  return out;
}

/** The profit per share told by the statement and by the quantity may differ this much: shares bought back in the year. */
const SHARES_TOLERANCE = 0.15;

/**
 * The book value of a share, in reais. The statement comes in thousands or in units, and one company in six files its
 * shares in thousands: the scale is the power of a thousand that makes profit / shares match the profit per share. When
 * none does (a split, a new issue, a wrong quantity), the value is unknown: never a number nearly right.
 */
export function bookPerShare(t: Pick<StockTtm, 'controllersIncome' | 'controllersEquity' | 'epsOn' | 'epsPn'>, shares: Shares | null): number | null {
  const { controllersIncome: income, controllersEquity: equity } = t;
  if (!shares || !income || equity === null || equity === undefined) return null;
  const total = shares.on + shares.pn;
  if (shares.on < 0 || shares.pn < 0 || total <= 0) return null;
  if ((shares.on > 0 && t.epsOn === null) || (shares.pn > 0 && t.epsPn === null)) return null;
  const ratio = (shares.on * (t.epsOn ?? 0) + shares.pn * (t.epsPn ?? 0)) / income;
  if (!(ratio > 0)) return null;
  const scale = 1000 ** Math.round(Math.log10(ratio) / 3);
  if (Math.abs(ratio / scale - 1) > SHARES_TOLERANCE) return null;
  return eps8((equity * scale) / total);
}

/** A number per share turned into the one of the ticker: a unit adds the shares it holds. Null when it is not known. */
function ofTicker(company: StockCompany, on: number | null, pn: number | null): number | null {
  if (company.shareClass === 'ON') return on;
  if (company.shareClass === 'PN') return pn;
  if (company.shareClass !== 'UNIT' || company.unitOn == null || company.unitPn == null) return null;
  if ((company.unitOn > 0 && on === null) || (company.unitPn > 0 && pn === null)) return null;
  return company.unitOn * (on ?? 0) + company.unitPn * (pn ?? 0);
}

/** The ceilings of Graham: 15 times the profit and one and a half times the book value. */
const GRAHAM_PE = 15;
const GRAHAM_PB = 1.5;

/** The shares behind a period jumping by this much = a split or a grouping (a 2-for-1 is the smallest). */
const SPLIT_JUMP = 1.8;

/** Whether the shares implied by profit / profit per share jump between two periods: their numbers do not compare. */
function sharesJump(periods: ReadonlyArray<Pick<StockTtm, 'controllersIncome' | 'epsOn' | 'epsPn'>>): boolean {
  const implied = periods.flatMap((p) => {
    const eps = p.epsOn || p.epsPn;
    const shares = p.controllersIncome && eps ? p.controllersIncome / eps : 0;
    return shares > 0 ? [shares] : [];
  });
  return implied.some((s, i) => i > 0 && (s / implied[i - 1]! >= SPLIT_JUMP || implied[i - 1]! / s >= SPLIT_JUMP));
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
    case 'PE_AVG_5Y': {
      if (!data.company || !latest) return pending('no_data');
      const list = five();
      if (!list) return pending('missing_years', ref);
      const eps = list.map((y) => ofTicker(data.company!, y.epsOn, y.epsPn));
      if (eps.some((e) => e === null) || list.some((y) => y.controllersIncome == null)) return pending('not_filled', ref);
      if (sharesJump([...list].reverse().concat(t ? [{ ...latest, ...t } as StockYear] : []))) return pending('split', ref);
      const average = eps.reduce<number>((sum, e) => sum + e!, 0) / eps.length;
      if (average <= 0) return { yes: false, value: null, ref, missing: null, basis: 'loss' };
      if (!data.quote || !(data.quote.close > 0)) return pending('no_quote', ref);
      return answer(round(data.quote.close / average), ref);
    }
    case 'PRICE_TO_GRAHAM':
    case 'STOCK_PRICE_TO_BOOK': {
      if (!data.company || !t) return pending('no_data');
      const eps = ofTicker(data.company, t.epsOn, t.epsPn);
      const perShare = t.bookPerShare ?? null;
      const book = ofTicker(data.company, perShare, perShare);
      const graham = rule.indicator === 'PRICE_TO_GRAHAM';
      if (book === null || (graham && eps === null)) return pending('not_filled', tref);
      if (book <= 0 || (graham && eps! <= 0)) return pending('not_applicable', tref);
      if (!data.quote || !(data.quote.close > 0)) return pending('no_quote', tref);
      return answer(round(data.quote.close / (graham ? Math.sqrt(GRAHAM_PE * GRAHAM_PB * eps! * book) : book)), tref);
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
