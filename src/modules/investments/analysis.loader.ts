import { prisma } from '../../shared/db/prisma.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';
import { analysisTypeOf, focusOf, industryOf, profitFalling, sameIndustry, typesOf, type Industry, type IndustrySuggestion, type TypeOfAsset } from './analysis.js';
import { evaluateRule, INDICATORS, type Indicator, type Missing } from './fii-data.js';
import { loadRuleData } from './fii-data.loader.js';
import { effectiveAssetClass, type AssetClass } from './investments.asset-class.js';
import type { PositionKind } from './investments.calc.js';
import { resolveOwner } from './portfolio-owner.js';
import { SOURCE_OF, suggestionKey } from './sector-suggestions.js';
import { evaluateStockRule, STOCK_INDICATORS, type StockIndicator } from './stock-data.js';
import { loadStockRuleData } from './stock-data.loader.js';

/**
 * Graham e Gordon, tickets 01 and 02: the industry and the analysis type of the assets of a person, from what they typed
 * and the public sectors the app keeps (sector_suggestions). Reads only. The rules are in analysis.ts.
 */

export interface AnalysedAsset {
  id: string;
  ticker: string | null;
  assetClass: AssetClass;
  sector: string | null;
  analysisType?: string | null;
}

/** The industry and the type of each asset, in one read. Without the table, what the user typed still stands. */
export async function analysisOf(assets: readonly AnalysedAsset[]): Promise<Map<string, { industry: Industry | null; type: TypeOfAsset | null }>> {
  const keys = assets.filter((a) => typesOf(a.assetClass).length > 0).flatMap((a) => suggestionKey(a) ?? []);
  const rows = new Map<string, IndustrySuggestion>();
  if (keys.length > 0) {
    try {
      const found = await prisma.sectorSuggestion.findMany({ where: { OR: (['FII', 'STOCK'] as const).map((kind) => ({ kind, code: { in: keys.filter((k) => k.kind === kind).map((k) => k.code) } })) } });
      for (const r of found) rows.set(`${r.kind}|${r.code}`, { sector: r.sector, industry: r.industry, source: SOURCE_OF[r.kind as 'FII' | 'STOCK'] });
    } catch {
      // A suggestion never breaks the screen that shows it.
    }
  }
  return new Map(
    assets.map((a) => {
      const key = suggestionKey(a);
      const industry = industryOf(a, key ? (rows.get(`${key.kind}|${key.code}`) ?? null) : null);
      return [a.id, { industry, type: analysisTypeOf({ assetClass: a.assetClass, analysisType: a.analysisType ?? null, industry }) }];
    }),
  );
}

/** Every open asset of the same person as `accountId`: held and studied. */
async function assetsOfSamePerson(householdId: string, accountId: string) {
  const [accounts, members] = await Promise.all([
    prisma.account.findMany({ where: { householdId, type: 'INVESTMENT', isActive: true }, select: { id: true, investmentOwnerUserId: true } }),
    prisma.householdMember.findMany({ where: { householdId }, select: { userId: true, role: true, createdAt: true } }),
  ]);
  const people = members.map((m) => ({ ...m, name: '' }));
  const ownerOf = (a: { investmentOwnerUserId: string | null }) => resolveOwner(a.investmentOwnerUserId, people);
  const mine = accounts.find((a) => a.id === accountId);
  const owner = mine ? ownerOf(mine) : null;
  const ids = [accountId, ...accounts.filter((a) => ownerOf(a) === owner).map((a) => a.id)];
  const rows = await prisma.investmentPosition.findMany({
    where: { accountId: { in: ids }, closedAt: null },
    select: { id: true, ticker: true, kind: true, assetClass: true, sector: true, analysisType: true, study: true },
  });
  return rows.map((r) => ({ ...r, assetClass: effectiveAssetClass(r.kind, r.assetClass) }));
}

export interface FocusValue {
  indicator: string;
  value: number | null;
  /** The period the value comes from. */
  ref: string | null;
  missing: Missing | null;
}

/**
 * What the screen shows when an asset is opened: its industry, how many others of it the person has, its analysis type,
 * what to look at first (with the number, or why there is none) and whether the profit of the company is falling.
 */
export async function positionAnalysis(position: { id: string; householdId: string; accountId: string; kind: PositionKind; assetClass?: AssetClass | null }) {
  const assetClass = effectiveAssetClass(position.kind, position.assetClass);
  const none = { positionId: position.id, assetClass, industry: null, sameIndustry: { held: 0, studied: 0 }, type: null, types: [], focus: [] as FocusValue[], profitFalling: null };
  if (typesOf(assetClass).length === 0) return none;
  const all = await assetsOfSamePerson(position.householdId, position.accountId);
  const row = all.find((a) => a.id === position.id);
  if (!row) return { ...none, types: [...typesOf(assetClass)] }; // a closed position: nothing to look at
  const found = await analysisOf(all);
  const { industry, type } = found.get(row.id)!;
  const listed = all.map((a) => ({ id: a.id, ticker: a.ticker, study: a.study, industry: found.get(a.id)!.industry?.name ?? null }));

  const ticker = row.ticker?.trim().toUpperCase() ?? null;
  const today = saoPauloToday();
  const stock = ticker && assetClass === 'STOCK' ? (await loadStockRuleData([ticker]).catch(() => new Map())).get(ticker) : undefined;
  const fund = ticker && type && assetClass === 'REAL_ESTATE_FUND' ? (await loadRuleData([ticker]).catch(() => new Map())).get(ticker) : undefined;
  const focus = (type ? focusOf(type.type) : []).map((indicator): FocusValue => {
    const known = (assetClass === 'STOCK' ? STOCK_INDICATORS : INDICATORS) as readonly string[];
    if (!known.includes(indicator)) return { indicator, value: null, ref: null, missing: 'no_source' };
    // Only the value is read: the comparison is of the questions of the user, not of this line.
    const anyLimit = { op: '>=', limit: 0 } as const;
    const a =
      assetClass === 'STOCK'
        ? stock && evaluateStockRule({ indicator: indicator as StockIndicator, ...anyLimit }, { ...stock, today })
        : fund && evaluateRule({ indicator: indicator as Indicator, ...anyLimit }, { ...fund, today });
    return a ? { indicator, value: a.value, ref: a.ref, missing: a.missing } : { indicator, value: null, ref: null, missing: 'no_data' };
  });
  return {
    positionId: position.id,
    assetClass,
    industry,
    sameIndustry: sameIndustry(listed.find((a) => a.id === row.id)!, listed),
    type,
    types: [...typesOf(assetClass)],
    focus,
    profitFalling: stock ? profitFalling(stock.years, stock.ttm) : null,
  };
}
