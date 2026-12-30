import type { Grid } from '../../shared/csv/grid.js';

/**
 * Carteira L17b: the sector suggested for an asset from public data. Pure: no network, no database.
 *
 * FIIs come from the informe mensal of the CVM (dados.cvm.gov.br, FII/DOC/INF_MENSAL), the latest month of each fund
 * traded on the exchange, its ticker taken from the ISIN (BR + 4 letters + CTF...). The segment the administrator files
 * is often "Multicategoria" even for a fund of one kind of property, so the composition of the assets decides first:
 *   paper (CRI, LCI, LIG, letras hipotecárias) >= 2/3 of the assets   -> Recebíveis
 *   cotas of other FIIs >= 2/3                                          -> Outros (fund of funds)
 *   properties (and companies that hold them) >= 2/3                    -> its segment when it names one; none otherwise
 *   none of them reaching 2/3                                           -> Híbrido
 * Stocks come from the sector classification of the B3, by the 4 letters of the issuer.
 *
 * A suggestion is only shown: nothing is written without the user (spec fase 2, section 8).
 */

export type SuggestionSource = 'CVM' | 'B3';
export interface SectorSuggestionView {
  sector: string;
  source: SuggestionSource;
}
export interface SectorTable {
  updatedAt: string;
  /** Ticker (TEST11) -> sector. */
  fii: Record<string, string>;
  /** 4 letters of the issuer (ABCD) -> sector. */
  stocks: Record<string, string>;
}

const TWO_THIRDS = 2 / 3;
const PAPER = ['CRI', 'CRI_CRA', 'LCI', 'LCI_LCA', 'LIG', 'Letras_Hipotecarias'];
// Direitos_Bens_Imoveis is the subtotal of the properties (land, built, under construction, other rights).
const BRICK = ['Direitos_Bens_Imoveis', 'Acoes_Sociedades_Atividades_FII', 'Cotas_Sociedades_Atividades_FII'];
const FUNDS = ['FII'];

/** Segments of the CVM that name one of the sectors the app lists; Multicategoria, Outros and blank name none. */
const SEGMENT_SECTOR: Record<string, string> = {
  'logística': 'Logística',
  'escritórios': 'Lajes corporativas',
  'shoppings': 'Shoppings',
  'varejo': 'Shoppings',
  'residencial': 'Outros',
  'hospital': 'Outros',
  'hotel': 'Outros',
  'educacional': 'Outros',
};

/** The economic sectors of the B3 as the app writes them (utils/investments.ts of the frontend). */
const STOCK_SECTORS = [
  'Bens industriais', 'Comunicações', 'Consumo cíclico', 'Consumo não cíclico', 'Financeiro', 'Materiais básicos',
  'Petróleo, gás e biocombustíveis', 'Saúde', 'Tecnologia da informação', 'Utilidade pública', 'Outros',
];

const lower = (s: string): string => s.trim().toLocaleLowerCase('pt-BR');

/** Rows of a CVM csv (';', no quotes) as objects by header, keeping only the latest Data_Referencia of each fund. */
function latestByFund(csv: string): Map<string, Record<string, string>> {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const head = (lines.shift() ?? '').split(';');
  const out = new Map<string, Record<string, string>>();
  for (const line of lines) {
    const cells = line.split(';');
    const row = Object.fromEntries(head.map((h, i) => [h, cells[i] ?? '']));
    const fund = row.CNPJ_Fundo_Classe ?? '';
    const prev = out.get(fund);
    if (!prev || (row.Data_Referencia ?? '') > (prev.Data_Referencia ?? '')) out.set(fund, row);
  }
  return out;
}

const amount = (row: Record<string, string>, columns: readonly string[]): number =>
  columns.reduce((s, c) => {
    const n = Number(row[c]);
    return s + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);

const ISIN_FII = /^BR([A-Z0-9]{4})CTF/;

export function fiiSuggestionsFromCvm(geralCsv: string, ativoPassivoCsv: string): Record<string, string> {
  const general = latestByFund(geralCsv);
  const assets = latestByFund(ativoPassivoCsv);
  const out: Record<string, string> = {};
  for (const [fund, g] of general) {
    if (g.Mercado_Negociacao_Bolsa !== 'S') continue;
    const root = ISIN_FII.exec((g.Codigo_ISIN ?? '').trim())?.[1];
    const a = assets.get(fund);
    if (!root || !a) continue;
    const paper = amount(a, PAPER);
    const brick = amount(a, BRICK);
    const funds = amount(a, FUNDS);
    const total = paper + brick + funds;
    if (total <= 0) continue;
    let sector: string | undefined;
    if (paper / total >= TWO_THIRDS) sector = 'Recebíveis';
    else if (funds / total >= TWO_THIRDS) sector = 'Outros';
    else if (brick / total >= TWO_THIRDS) sector = SEGMENT_SECTOR[lower(g.Segmento_Atuacao ?? '')];
    else sector = 'Híbrido';
    if (sector) out[`${root}11`] = sector;
  }
  return out;
}

/** The latest month in the general file of the CVM ('YYYY-MM-DD'): the date of the data a refresh brought. */
export function cvmDataDate(geralCsv: string): string | null {
  const lines = geralCsv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const column = (lines.shift() ?? '').split(';').indexOf('Data_Referencia');
  if (column < 0) return null;
  const refs = lines.map((l) => l.split(';')[column] ?? '').filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  return refs.length ? refs.reduce((a, b) => (b > a ? b : a)) : null;
}

/** The date in the name of the sheet the B3 publishes ("Relatório_Geral_05_09_2025 ..."), as 'YYYY-MM-DD'. */
export function b3FileDate(name: string): string | null {
  const m = /(\d{2})_(\d{2})_(\d{4})/.exec(name);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

/** The sheet of the B3: sector in column B (written once, on the first company of the sector), code in column F. */
export function stockSuggestionsFromB3(grid: Grid): Record<string, string> {
  const out: Record<string, string> = {};
  let sector: string | null = null;
  for (const row of grid) {
    const cell = (row[1] ?? '').trim();
    if (cell && lower(cell) !== 'setor') sector = STOCK_SECTORS.find((s) => lower(s) === lower(cell)) ?? cell;
    const code = (row[5] ?? '').trim().toUpperCase();
    if (sector && /^[A-Z0-9]{4}$/.test(code)) out[code] = sector.slice(0, 40);
  }
  return out;
}

/** The segment of each code in the same sheet (column D, written once per segment): "Bancos", "Energia Elétrica". */
export function stockIndustriesFromB3(grid: Grid): Record<string, string> {
  const out: Record<string, string> = {};
  let industry: string | null = null;
  for (const row of grid) {
    // A new sector or subsector starts a new segment, even one left blank.
    if ((row[1] ?? '').trim() || (row[2] ?? '').trim()) industry = null;
    const cell = (row[3] ?? '').trim().replace(/\s+/g, ' ').replace(/ ,/g, ',');
    if (cell) industry = lower(cell) === 'segmento' ? null : cell;
    const code = (row[5] ?? '').trim().toUpperCase();
    if (industry && /^[A-Z0-9]{4}$/.test(code)) out[code] = industry.slice(0, 80);
  }
  return out;
}

/** Which row of the table answers an asset: a FII by its ticker, a stock by its first 4 letters. */
export function suggestionKey(p: { ticker: string | null; assetClass: string | null }): { kind: 'FII' | 'STOCK'; code: string } | null {
  const ticker = p.ticker?.trim().toUpperCase();
  if (!ticker) return null;
  if (p.assetClass === 'REAL_ESTATE_FUND') return { kind: 'FII', code: ticker };
  if (p.assetClass === 'STOCK' || p.assetClass === 'OTHER') return { kind: 'STOCK', code: ticker.slice(0, 4) };
  return null;
}

export const SOURCE_OF: Record<'FII' | 'STOCK', SuggestionSource> = { FII: 'CVM', STOCK: 'B3' };

export function suggestSector(table: SectorTable | null, p: { ticker: string | null; assetClass: string | null }): SectorSuggestionView | null {
  const key = suggestionKey(p);
  if (!table || !key) return null;
  const sector = key.kind === 'FII' ? table.fii[key.code] : table.stocks[key.code];
  return sector ? { sector, source: SOURCE_OF[key.kind] } : null;
}
