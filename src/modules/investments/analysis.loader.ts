import { prisma } from '../../shared/db/prisma.js';
import { CodedError } from '../../shared/errors/index.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';
import { analysisTypeOf, focusOf, industryOf, profitFalling, sameIndustry, typesOf, type Industry, type IndustrySuggestion, type TypeOfAsset } from './analysis.js';
import { ipca12mPct } from './fixed-income-rates.js';
import { gordonRange, validatePremises, type GordonRange, type Premises } from './gordon.js';
import { dy12mOnPricePct, evaluateRule, freshRate, INDICATORS, type Indicator, type Missing } from './fii-data.js';
import { loadRuleData, type LoadedRuleData } from './fii-data.loader.js';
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
  return { owner, assets: rows.map((r) => ({ ...r, assetClass: effectiveAssetClass(r.kind, r.assetClass) })) };
}

/** The premises a person typed for the range of Gordon, the same for all their FIIs; null when not typed yet. */
export async function getPremises(householdId: string, ownerUserId: string): Promise<Premises | null> {
  const row = await prisma.gordonPremises.findUnique({ where: { householdId_ownerUserId: { householdId, ownerUserId } } });
  return row ? { riskPoints: Number(row.riskPoints), growthPct: Number(row.growthPct) } : null;
}

export async function savePremises(householdId: string, ownerUserId: string, input: Premises): Promise<Premises> {
  const premises = validatePremises(input);
  const member = await prisma.householdMember.findFirst({ where: { householdId, userId: ownerUserId }, select: { id: true } });
  if (!member) throw new CodedError('PORTFOLIO_OWNER_NOT_MEMBER', 'The premises must belong to a member of the household');
  await prisma.gordonPremises.upsert({ where: { householdId_ownerUserId: { householdId, ownerUserId } }, create: { householdId, ownerUserId, ...premises }, update: premises });
  return premises;
}

/** The IPCA of the last 12 stored months, in %; null with fewer. */
async function ipca12m(today: string): Promise<number | null> {
  const rows = await prisma.indexRate.findMany({ where: { index: 'IPCA', date: { lte: new Date(`${today}T00:00:00.000Z`) } }, orderBy: { date: 'desc' }, take: 12 });
  return ipca12mPct(rows.map((r) => ({ date: r.date.toISOString().slice(0, 10), value: Number(r.value) })));
}

export interface FocusValue {
  indicator: string;
  value: number | null;
  /** The period the value comes from. */
  ref: string | null;
  missing: Missing | null;
}

/** Graham e Gordon 07: the vacancy of a fund of properties, apart from what to look at first. */
export interface VacancyLine {
  pct: number | null;
  /** The end of the quarter of the informe. */
  ref: string | null;
  missing: Missing | null;
  /** The almost empty properties in that number, and how many of its points come from them. */
  emptyCount: number;
  emptyPoints: number;
}

function vacancyLine(fund: LoadedRuleData | undefined, today: string): VacancyLine {
  const a = evaluateRule({ indicator: 'VACANCY', op: '>=', limit: 0 }, { ...(fund ?? { fund: null, months: [], quote: null }), today });
  const v = a.value === null ? null : fund?.fund?.vacancy;
  return { pct: a.value, ref: a.ref, missing: a.missing, emptyCount: v?.emptyCount ?? 0, emptyPoints: v?.emptyPoints ?? 0 };
}

/**
 * What the screen shows when an asset is opened: its industry, how many others of it the person has, its analysis type,
 * what to look at first (with the number, or why there is none) and whether the profit of the company is falling.
 */
export async function positionAnalysis(position: { id: string; householdId: string; accountId: string; kind: PositionKind; assetClass?: AssetClass | null }) {
  const assetClass = effectiveAssetClass(position.kind, position.assetClass);
  const { owner, assets: all } = await assetsOfSamePerson(position.householdId, position.accountId);
  const none = { positionId: position.id, assetClass, industry: null, sameIndustry: { held: 0, studied: 0 }, type: null, types: [], focus: [] as FocusValue[], profitFalling: null, gordon: null as GordonRange | null, premises: null as Premises | null, vacancy: null as VacancyLine | null, ownerUserId: owner };
  if (typesOf(assetClass).length === 0) return none;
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
  const premises = assetClass === 'REAL_ESTATE_FUND' && owner ? await getPremises(position.householdId, owner) : null;
  const dy = fund && premises ? dy12mOnPricePct(fund.months, fund.quote) : null;
  const gordon =
    fund && dy && 'value' in dy
      ? gordonRange({
          type: type?.type ?? null,
          incomePerQuota: (dy.value / 100) * fund.quote!.close,
          realRatePct: freshRate(fund.realRate, today),
          ipca12mPct: type?.type === 'FII_CREDIT' ? await ipca12m(today) : null,
          premises,
        })
      : null;
  return {
    positionId: position.id,
    assetClass,
    industry,
    sameIndustry: sameIndustry(listed.find((a) => a.id === row.id)!, listed),
    type,
    types: [...typesOf(assetClass)],
    focus,
    profitFalling: stock ? profitFalling(stock.years, stock.ttm) : null,
    gordon,
    vacancy: type?.type === 'FII_PROPERTY' ? vacancyLine(fund, today) : null,
    /** The premises of the person who owns the asset, so the screen says them or asks for them. */
    premises,
    ownerUserId: owner,
  };
}
