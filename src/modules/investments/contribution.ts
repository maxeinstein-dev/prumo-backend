import type { PlannableClass } from './allocation.js';
import type { Industry } from './analysis.js';
import { sharesPct } from './portfolio.js';

/**
 * "Quanto comprar" (carteira L16, specs/investimentos-carteira-fase2.md section 7). Pure: no database, no clock. Money in
 * integer cents.
 *
 * Never sells. The ideal value of each type after the contribution is planned% x (portfolio + contribution); the
 * contribution goes to the types below their ideal, in the proportion of what each one misses. A type above its plan
 * gets nothing. Each share is rounded down to whole reais and what is left goes to the type most below.
 *
 * Inside a stock-exchange type (funds and stocks) the value is split among its assets by the rating the user gave each
 * one (a rating of 8 gets twice a 4; 0 = buy no more), in whole quotas at the last quote. What the rounding leaves goes
 * to the next asset of the list and, at the end, to fixed income, which takes any value. With no rating in the type,
 * only the value of the type is shown. Treasury and fixed income stay in reais. It follows the user's plan and ratings:
 * it never names an asset the user did not choose (held, or in their study list with a rating: carteira L20).
 */

/** The types whose value is split in quotas of their assets. */
const BY_QUOTAS: readonly PlannableClass[] = ['REAL_ESTATE_FUND', 'STOCK'];
/** Where the leftovers of the quotas go. */
const TAKES_ANY_VALUE: PlannableClass = 'FIXED_INCOME';

export interface ContributionAssetInput {
  positionId: string;
  ticker: string | null;
  name: string;
  /** Graham e Gordon 01: what the asset is, in words; null when not known. */
  industry?: Industry | null;
  /** 0 to 10, given by the user; null = not rated. */
  rating: number | null;
  /** The last quote of one quota, in cents; null when there is none. */
  priceCents: number | null;
  /** Questions of the type still to answer to close the rating (they count as "no" meanwhile). */
  pendingAnswers?: number;
  /** Carteira L20: an asset of the user's study list, not held yet; it enters the split only with a rating. */
  study?: boolean;
}

export interface ContributionClassInput {
  assetClass: PlannableClass;
  /** Value of the open positions of the type today. */
  valueCents: number;
  plannedPct: number;
  /** The open positions of the type, in the order the portfolio lists them. */
  positions: ContributionAssetInput[];
}

export interface ContributionAsset extends ContributionAssetInput {
  pendingAnswers: number;
  study: boolean;
  /** Whole quotas to buy; null when the asset has no quote (its share is in reais then). */
  quotas: number | null;
  buyCents: number;
}

export interface ContributionClass {
  assetClass: PlannableClass;
  plannedPct: number;
  beforePct: number;
  afterPct: number;
  buyCents: number;
  /** A type with no asset yet: "R$ X em ações, ativo a escolher". */
  toChoose: boolean;
  /** Whether the value of the type is split among its assets by their ratings. */
  byRating: boolean;
  assets: ContributionAsset[];
  /** What the whole quotas of this type left over, sent to fixed income. */
  roundingLeftoverCents: number;
}

/** Splits `amountCents` in proportion to `weights`, each part floored, the last positive weight taking the rest. */
function splitByWeight(amountCents: number, weights: readonly number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0) return weights.map(() => 0);
  const parts = weights.map((w) => Math.floor((amountCents * w) / total));
  const last = weights.reduce((at, w, i) => (w > 0 ? i : at), -1);
  parts[last] = parts[last]! + amountCents - parts.reduce((s, p) => s + p, 0);
  return parts;
}

/** The assets of a quota type: highest rating first, unrated last; the share of each in whole quotas. */
function assetsOf(buyCents: number, positions: readonly ContributionAssetInput[]): { assets: ContributionAsset[]; spentCents: number } {
  const order = positions
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (b.p.rating ?? -1) - (a.p.rating ?? -1) || a.i - b.i)
    .map((x) => x.p);
  const targets = splitByWeight(buyCents, order.map((p) => p.rating ?? 0));
  let carry = 0;
  let spent = 0;
  const assets = order.map((input, i): ContributionAsset => {
    const p = { ...input, pendingAnswers: input.pendingAnswers ?? 0, study: input.study ?? false };
    if (!p.rating) return { ...p, quotas: p.priceCents === null ? null : 0, buyCents: 0 };
    const target = targets[i]! + carry;
    if (p.priceCents === null || p.priceCents <= 0) {
      carry = 0;
      spent += target;
      return { ...p, quotas: null, buyCents: target };
    }
    const quotas = Math.floor(target / p.priceCents);
    const cost = quotas * p.priceCents;
    carry = target - cost;
    spent += cost;
    return { ...p, quotas, buyCents: cost };
  });
  return { assets, spentCents: spent };
}

export function planContribution(input: { amountCents: number; otherValueCents: number; classes: readonly ContributionClassInput[] }) {
  const amount = Math.max(0, Math.round(input.amountCents));
  // Carteira L20: an asset of the study list enters only with a rating (one with no rating is not shown at all).
  const classes = input.classes.map((c) => ({ ...c, positions: c.positions.filter((p) => !p.study || p.rating !== null) }));
  const before = classes.reduce((s, c) => s + c.valueCents, 0) + input.otherValueCents;
  const after = before + amount;

  // 1. Among the types: what each misses of its ideal, the contribution in that proportion, in whole reais.
  const missing = classes.map((c) => Math.max(0, Math.round((after * c.plannedPct) / 100) - c.valueCents));
  const totalMissing = missing.reduce((s, m) => s + m, 0);
  const buy = missing.map((m) => (totalMissing > 0 ? Math.floor((amount * m) / totalMissing / 100) * 100 : 0));
  if (totalMissing > 0) {
    const mostBelow = missing.reduce((at, m, i) => (m > missing[at]! ? i : at), 0);
    buy[mostBelow] = buy[mostBelow]! + amount - buy.reduce((s, b) => s + b, 0);
  }

  // 2. Inside the quota types: the assets by rating, in whole quotas; the leftovers go to fixed income.
  let toFixedIncome = 0;
  const shaped = classes.map((c, i) => {
    const rated = BY_QUOTAS.includes(c.assetClass) && c.positions.some((p) => p.rating !== null);
    if (!rated || buy[i] === 0) {
      return { c, buyCents: buy[i]!, byRating: rated, assets: [] as ContributionAsset[], roundingLeftoverCents: 0 };
    }
    const { assets, spentCents } = assetsOf(buy[i]!, c.positions);
    const left = buy[i]! - spentCents;
    toFixedIncome += left;
    return { c, buyCents: spentCents, byRating: true, assets, roundingLeftoverCents: left };
  });
  const fixed = shaped.find((s) => s.c.assetClass === TAKES_ANY_VALUE);
  if (fixed) fixed.buyCents += toFixedIncome;

  const beforePct = sharesPct([...classes.map((c) => c.valueCents), input.otherValueCents]);
  const afterPct = sharesPct([...shaped.map((s) => s.c.valueCents + s.buyCents), input.otherValueCents]);
  return {
    amountCents: amount,
    /** What no type could take (only when fixed income is not among the types). */
    unplacedCents: fixed ? 0 : toFixedIncome,
    classes: shaped.map((s, i): ContributionClass => ({
      assetClass: s.c.assetClass,
      plannedPct: s.c.plannedPct,
      beforePct: beforePct[i]!,
      afterPct: afterPct[i]!,
      buyCents: s.buyCents,
      toChoose: s.c.positions.length === 0 && s.buyCents > 0,
      byRating: s.byRating,
      assets: s.assets,
      roundingLeftoverCents: s.roundingLeftoverCents,
    })),
  };
}

export type ContributionPlan = ReturnType<typeof planContribution>;
