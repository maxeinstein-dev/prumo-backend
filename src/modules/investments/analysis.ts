import type { AssetClass } from './investments.asset-class.js';
import type { SuggestionSource } from './sector-suggestions.js';

/**
 * Graham e Gordon, tickets 01 and 02 (specs/tickets/graham-e-gordon): the industry of an asset in words, how many others
 * of it the person has, and its analysis type: what to look at first and which indicators do not serve it. Pure: no
 * database. The app never recommends an asset: this says where to look, never whether to buy.
 */

export const ANALYSIS_TYPES = [
  'CYCLICAL', // profit follows the price of a raw material
  'UTILITY', // energy and sanitation: regulated revenue
  'HOLDING',
  'INSURER',
  'BANK',
  'FII_PROPERTY',
  'FII_CREDIT',
] as const;
export type AnalysisType = (typeof ANALYSIS_TYPES)[number];

export function typesOf(assetClass: AssetClass): readonly AnalysisType[] {
  if (assetClass === 'STOCK') return ['CYCLICAL', 'UTILITY', 'HOLDING', 'INSURER', 'BANK'];
  if (assetClass === 'REAL_ESTATE_FUND') return ['FII_PROPERTY', 'FII_CREDIT'];
  return [];
}

const same = (s: string): string => s.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');

// ----------------------------------------------------------------------------------------------------------- industry

export interface Industry {
  name: string;
  /** USER = the sector the user typed; B3 or CVM = suggested by public data. */
  source: 'USER' | SuggestionSource;
}

/** A row of sector_suggestions for one asset; `industry` is the segment of the B3 (stocks only). */
export interface IndustrySuggestion {
  sector: string;
  industry: string | null;
  source: SuggestionSource;
}

/**
 * The industry of an asset. The sector the user typed wins, except when it is the broad sector the B3 also gives: then
 * the segment says the same with more detail ("Bancos" instead of "Financeiro"). Null = not known, or a class with none.
 */
export function industryOf(p: { assetClass: AssetClass; ticker: string | null; sector: string | null }, suggestion: IndustrySuggestion | null): Industry | null {
  if (p.assetClass !== 'STOCK' && p.assetClass !== 'REAL_ESTATE_FUND') return null;
  const typed = p.sector?.trim().replace(/\s+/g, ' ') || null;
  if (typed && !(suggestion?.industry && same(typed) === same(suggestion.sector))) return { name: typed, source: 'USER' };
  return suggestion ? { name: suggestion.industry ?? suggestion.sector, source: suggestion.source } : null;
}

export interface IndustryAsset {
  id: string;
  ticker: string | null;
  industry: string | null;
  study: boolean;
}

/** "Outros" gathers what has no industry of its own: two assets there have nothing in common. */
const CATCH_ALL = 'outros';

/** How many OTHER assets of the same industry the person holds and studies; the same ticker counts once. */
export function sameIndustry(target: IndustryAsset, all: readonly IndustryAsset[]): { held: number; studied: number } {
  const industry = target.industry ? same(target.industry) : null;
  if (!industry || industry === CATCH_ALL) return { held: 0, studied: 0 };
  const keyOf = (a: IndustryAsset): string => a.ticker?.trim().toUpperCase() || a.id;
  const others = all.filter((a) => keyOf(a) !== keyOf(target) && a.industry !== null && same(a.industry) === industry);
  const held = new Set(others.filter((a) => !a.study).map(keyOf));
  const studied = new Set(others.filter((a) => a.study).map(keyOf).filter((k) => !held.has(k)));
  return { held: held.size, studied: studied.size };
}

// --------------------------------------------------------------------------------------------------------------- type

/** Segments of the B3 (and sectors of FIIs) with a clear type. Any other has none: the app asks instead of guessing. */
const TYPE_OF_INDUSTRY: Record<string, AnalysisType> = {
  'exploração, refino e distribuição': 'CYCLICAL',
  'minerais metálicos': 'CYCLICAL',
  siderurgia: 'CYCLICAL',
  petroquímicos: 'CYCLICAL',
  'papel e celulose': 'CYCLICAL',
  'energia elétrica': 'UTILITY',
  'água e saneamento': 'UTILITY',
  gás: 'UTILITY',
  'holdings diversificadas': 'HOLDING',
  seguradoras: 'INSURER',
  resseguradoras: 'INSURER',
  bancos: 'BANK',
  logística: 'FII_PROPERTY',
  shoppings: 'FII_PROPERTY',
  'lajes corporativas': 'FII_PROPERTY',
  recebíveis: 'FII_CREDIT',
};

export interface TypeOfAsset {
  type: AnalysisType;
  source: 'USER' | 'SUGGESTED';
}

/** The type the user chose, else the one the industry suggests, else null. */
export function analysisTypeOf(p: { assetClass: AssetClass; analysisType: string | null; industry: Industry | null }): TypeOfAsset | null {
  const allowed = typesOf(p.assetClass);
  const chosen = allowed.find((t) => t === p.analysisType);
  if (chosen) return { type: chosen, source: 'USER' };
  const suggested = p.industry ? TYPE_OF_INDUSTRY[same(p.industry.name)] : undefined;
  return suggested && allowed.includes(suggested) ? { type: suggested, source: 'SUGGESTED' } : null;
}

/** What each type looks at first, in the order shown. Some have no data in the app yet: the screen says so. */
const FOCUS: Record<AnalysisType, readonly string[]> = {
  CYCLICAL: ['PE_AVG_5Y'],
  UTILITY: ['GORDON'],
  HOLDING: ['HOLDING_DISCOUNT'],
  INSURER: ['ROE_12M', 'STOCK_PRICE_TO_BOOK'],
  BANK: ['ROE_12M', 'STOCK_PRICE_TO_BOOK'],
  FII_PROPERTY: ['DY_MINUS_IPCA'],
  FII_CREDIT: ['PRICE_TO_BOOK'],
};
export const focusOf = (type: AnalysisType): readonly string[] => FOCUS[type];

/**
 * Indicators that measure nothing for a type: a question on one is out of the rating, to both sides. The ones that only
 * mislead when read alone (Graham in a cyclical company or a bank) stay in, and the screen warns.
 */
const NOT_FOR: Partial<Record<AnalysisType, readonly string[]>> = {
  INSURER: ['NET_DEBT_TO_EBIT_12M'],
  BANK: ['NET_DEBT_TO_EBIT_12M'],
  FII_CREDIT: ['DY_MINUS_IPCA', 'VACANCY'],
};
export const appliesToType = (indicator: string, type: AnalysisType | null): boolean => !type || !(NOT_FOR[type] ?? []).includes(indicator);

// ----------------------------------------------------------------------------------------------------------- cautions

export interface ProfitFalling {
  /** The last closed year. */
  year: number;
  /** 'YYYY-MM-DD': the end of the 12 months compared with it. */
  periodEnd: string;
  /** Null when the closed year was a loss: there is no percentage of it. */
  changePct: number | null;
}

/** The net income of the last 12 months below the one of the last closed year; null when it is not, or cannot be told. */
export function profitFalling(
  years: ReadonlyArray<{ year: number; netIncome: number | null }>,
  ttm: { periodEnd: string; netIncome: number | null } | null,
): ProfitFalling | null {
  const last = years.reduce<{ year: number; netIncome: number | null } | null>((m, y) => (!m || y.year > m.year ? y : m), null);
  if (!last || !ttm || last.netIncome === null || ttm.netIncome === null) return null;
  if (ttm.periodEnd <= `${last.year}-12-31` || ttm.netIncome >= last.netIncome) return null;
  const changePct = last.netIncome > 0 ? Math.round((ttm.netIncome / last.netIncome - 1) * 1000) / 10 : null;
  return { year: last.year, periodEnd: ttm.periodEnd, changePct };
}
