import { loadInvestmentsBudgetCents } from '../dashboard/home-summary.loader.js';
import { PLANNABLE_CLASSES, type PlannableClass } from './allocation.js';
import { planContribution, type ContributionClass } from './contribution.js';
import { loadPortfolio } from './portfolio.loader.js';
import { ratingsOf } from './ratings.service.js';
import { listStudyAssets } from './study.service.js';

/** The local day of the server, which runs in the household's zone (America/Sao_Paulo). */
function localToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * "Quanto comprar" of a person (carteira L16): their portfolio and plan, the contribution (asked, or the Investimentos
 * budget of the month) and its split (contribution.ts). Reads only.
 */
export async function loadContribution(opts: { householdId: string; ownerUserId: string; amountCents?: number; today?: string }) {
  const today = opts.today ?? localToday();
  const [portfolio, budgetCents] = await Promise.all([
    loadPortfolio({ householdId: opts.householdId, ownerUserId: opts.ownerUserId }),
    loadInvestmentsBudgetCents(opts.householdId, today.slice(0, 7)),
  ]);
  const amountCents = opts.amountCents ?? budgetCents ?? 0;
  if (!portfolio.hasPlan) return { hasPlan: false, budgetCents, amountCents, unplacedCents: 0, classes: [] as ContributionClass[] };

  const all = portfolio.groups.flatMap((g) => g.classes);
  // The rating of each open asset of the person (typed, or from their own questions; carteira L16b).
  const planned = all.filter((c) => (PLANNABLE_CLASSES as readonly string[]).includes(c.assetClass));
  const [ratings, study] = await Promise.all([
    ratingsOf(opts.householdId, opts.ownerUserId, planned.flatMap((c) => c.positions.map((p) => ({ id: p.id, assetClass: c.assetClass })))),
    // Carteira L20: the assets of the person's study list (planContribution keeps only the rated ones).
    listStudyAssets(opts.householdId, opts.ownerUserId),
  ]);
  const classes = PLANNABLE_CLASSES.map((assetClass: PlannableClass) => {
    const c = all.find((x) => x.assetClass === assetClass);
    return {
      assetClass,
      valueCents: c?.valueCents ?? 0,
      plannedPct: c?.plannedPct ?? 0,
      positions: (c?.positions ?? []).map((p) => ({
        positionId: p.id,
        ticker: p.ticker,
        name: p.name,
        industry: p.industry,
        rating: ratings.get(p.id)?.rating ?? null,
        pendingAnswers: ratings.get(p.id)?.pending ?? 0,
        priceCents: p.lastQuote ? Math.round(p.lastQuote.price * 100) : null,
      })).concat(
        study.assets
          .filter((a) => a.assetClass === assetClass)
          .map((a) => ({ positionId: a.positionId, ticker: a.ticker, name: a.name, industry: a.industry, rating: a.rating, pendingAnswers: a.pending, priceCents: a.priceCents, study: true })),
      ),
    };
  });
  // What is in no type of the contribution (other, ETF, BDR, crypto: P43 decision 4) is in the portfolio but takes no purchase.
  const otherValueCents = all.filter((c) => !(PLANNABLE_CLASSES as readonly string[]).includes(c.assetClass)).reduce((s, c) => s + c.valueCents, 0);
  return { hasPlan: true, budgetCents, ...planContribution({ amountCents, otherValueCents, classes }) };
}
