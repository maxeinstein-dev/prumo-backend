import { prisma } from '../../shared/db/prisma.js';
import { NotFoundError } from '../../shared/errors/index.js';
import { effectiveAssetClass, type AssetClass } from './investments.asset-class.js';
import { computePosition, type CalcMovement, type MovementType, type PositionKind } from './investments.calc.js';
import { loadMarketData, valuePosition, type ValuablePosition } from './investments.valuation.js';
import { analysisOf } from './analysis.loader.js';
import { planOf } from './allocation.js';
import { ownersOf, resolveOwner, type OwnerMember } from './portfolio-owner.js';
import { buildPortfolio, type Portfolio, type PortfolioPositionInput } from './portfolio.js';
import type { TaxRate } from './portfolio-tax.js';
import { ipca12mPct, type MarketLevels } from './fixed-income-rates.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Database side of the portfolio (carteira L2): every active INVESTMENT account of a household together, or one of
 * them. Reads only. The value of each position comes from the very functions the account screen uses (valuePosition,
 * computePosition), and the cash at the broker is the same sum (balance - buys + sells + income, closed positions
 * included), so the portfolio and GET /investments/accounts/:id/positions cannot disagree: portfolio.loader.test.ts
 * locks the two together.
 */

interface DecimalLike {
  toNumber(): number;
}
interface AccountRow {
  id: string;
  name: string;
  balance: DecimalLike;
  investmentOwnerUserId?: string | null;
}
interface MemberRow {
  userId: string;
  role: OwnerMember['role'];
  createdAt: Date;
  user: { displayName: string | null; email: string };
}
export interface PositionRow extends ValuablePosition {
  id: string;
  accountId: string;
  assetClass: AssetClass | null;
  name: string;
  sector?: string | null;
}
interface MovementRow {
  id: string;
  positionId: string;
  type: MovementType;
  date: Date;
  quantity: DecimalLike | null;
  amount: DecimalLike;
  outsideCash?: boolean;
  createdAt: Date;
}

const cents = (d: DecimalLike): number => Math.round(d.toNumber() * 100);
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const todayDay = (): string => saoPauloToday();

interface TaxRateRow {
  rule: TaxRate['rule'];
  product: string | null;
  minDays: number | null;
  maxDays: number | null;
  ratePct: DecimalLike;
  monthlyExemption: DecimalLike | null;
  validFrom: Date;
  validTo: Date | null;
}

/** Every row of the dated tax table (carteira L15): a few dozen, global, read whole. */
export async function readTaxRates(): Promise<TaxRate[]> {
  const rows = (await prisma.investmentTaxRate.findMany({ orderBy: [{ rule: 'asc' }, { validFrom: 'asc' }] })) as unknown as TaxRateRow[];
  return rows.map((r) => ({
    rule: r.rule,
    product: r.product,
    minDays: r.minDays,
    maxDays: r.maxDays,
    ratePct: r.ratePct.toNumber(),
    monthlyExemptionCents: r.monthlyExemption === null ? null : cents(r.monthlyExemption),
    validFrom: dayOf(r.validFrom),
    validTo: r.validTo === null ? null : dayOf(r.validTo),
  }));
}

export type PortfolioOfOwner = Portfolio & {
  /** Who owns at least one active investment account of the household: what the selector lists. */
  owners: ReturnType<typeof ownersOf>;
  /** The person whose accounts are in the figures; null = every account of the household. */
  ownerUserId: string | null;
};

/** The part of the e-mail before the @ stands in for a missing display name. */
const nameOf = (m: MemberRow): string => m.user.displayName?.trim() || m.user.email.split('@')[0] || m.user.email;

export interface PortfolioScope {
  householdId: string;
  accountId?: string;
  /** A member's user id; left out, every account of the household. */
  ownerUserId?: string;
}

/**
 * The rows of a portfolio: the accounts of the scope, their positions and movements (in cents), and the cash at the
 * broker. Shared by the portfolio and its evolution, so both read the same set.
 */
export async function readPortfolioRows(opts: PortfolioScope) {
  // Every active investment account of the household is read: the owner list needs them all, whatever is asked.
  const household = (await prisma.account.findMany({
    where: { householdId: opts.householdId, type: 'INVESTMENT', isActive: true },
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, balance: true, investmentOwnerUserId: true },
  })) as unknown as AccountRow[];
  const members: OwnerMember[] = (
    (await prisma.householdMember.findMany({
      where: { householdId: opts.householdId },
      select: { userId: true, role: true, createdAt: true, user: { select: { displayName: true, email: true } } },
    })) as unknown as MemberRow[]
  ).map((m) => ({ userId: m.userId, role: m.role, createdAt: m.createdAt, name: nameOf(m) }));

  const owned = household.map((a) => ({ account: a, ownerUserId: a.investmentOwnerUserId ?? null }));
  const owners = ownersOf(owned, members);
  const ownerUserId = opts.ownerUserId ?? null;
  const accounts = owned
    .filter((o) => ownerUserId === null || resolveOwner(o.ownerUserId, members) === ownerUserId)
    .map((o) => o.account)
    .filter((a) => !opts.accountId || a.id === opts.accountId);
  if (opts.accountId && accounts.length === 0) throw new NotFoundError('Investment account');
  if (accounts.length === 0) return { accounts, owners, ownerUserId, positions: [] as PositionRow[], byPosition: new Map<string, CalcMovement[]>(), cashCents: 0 };

  const accountIds = accounts.map((a) => a.id);
  const positions = (await prisma.investmentPosition.findMany({
    // Carteira L20: the assets of the study list are not held; they count in nothing of the portfolio.
    where: { accountId: { in: accountIds }, study: false },
    orderBy: [{ createdAt: 'asc' }],
  })) as unknown as PositionRow[];
  const movements = (await prisma.investmentMovement.findMany({
    where: { position: { accountId: { in: accountIds } } },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  })) as unknown as MovementRow[];

  const accountOf = new Map(accounts.map((a) => [a.id, a]));
  const byPosition = new Map<string, CalcMovement[]>();
  // The balance of an investment account already is its cash at the broker (movements move it when written).
  const cashCents = accounts.reduce((s, a) => s + cents(a.balance), 0);
  for (const m of movements) {
    const amountCents = cents(m.amount);
    const calc: CalcMovement = {
      id: m.id,
      type: m.type,
      date: dayOf(m.date),
      createdAt: m.createdAt,
      quantity: m.quantity ? m.quantity.toNumber() : null,
      amountCents,
    };
    byPosition.set(m.positionId, [...(byPosition.get(m.positionId) ?? []), calc]);
  }

  return { accounts, owners, ownerUserId, positions: positions.filter((p) => accountOf.has(p.accountId)), byPosition, cashCents };
}

/** Today's levels for the rates of fixed income (carteira L18): the CDI and the Selic of the last stored day up to
 * `asOf`, the IPCA of the last 12 stored months. Rows of a little over a year: enough for 12 months of IPCA and the last CDI and Selic. */
export async function readMarketLevels(asOf: string): Promise<MarketLevels & { cdiDate: string | null }> {
  const from = new Date(Date.parse(`${asOf}T00:00:00.000Z`) - 420 * 86_400_000);
  const rows = (await prisma.indexRate.findMany({
    where: { date: { gte: from, lte: new Date(`${asOf}T00:00:00.000Z`) } },
    orderBy: { date: 'asc' },
  })) as unknown as Array<{ index: string; date: Date; value: DecimalLike }>;
  const of = (index: string) => rows.filter((r) => r.index === index).map((r) => ({ date: dayOf(r.date), value: r.value.toNumber() }));
  const cdi = of('CDI');
  const selic = of('SELIC');
  return {
    cdiDailyPct: cdi.at(-1)?.value ?? null,
    selicDailyPct: selic.at(-1)?.value ?? null,
    ipca12mPct: ipca12mPct(of('IPCA')),
    cdiDate: cdi.at(-1)?.date ?? null,
  };
}

export async function loadPortfolio(opts: PortfolioScope & { asOf?: string }): Promise<PortfolioOfOwner> {
  const asOf = opts.asOf ?? todayDay();
  const { accounts, owners, ownerUserId, positions, byPosition, cashCents } = await readPortfolioRows(opts);
  // The plan is of a person: the whole household has none.
  const plan = ownerUserId === null ? null : await planOf(opts.householdId, ownerUserId);
  if (accounts.length === 0) return { ...buildPortfolio({ asOf, cashCents: 0, positions: [], plan }), owners, ownerUserId };
  const accountOf = new Map(accounts.map((a) => [a.id, a]));
  const market = await loadMarketData(positions, asOf);
  const taxRates = await readTaxRates();
  const industries = await analysisOf(positions.map((p) => ({ id: p.id, ticker: p.ticker, assetClass: effectiveAssetClass(p.kind, p.assetClass), sector: p.sector ?? null })));
  const marketLevels = await readMarketLevels(asOf);
  const inputs: PortfolioPositionInput[] = positions.map((p) => {
      const own = byPosition.get(p.id) ?? [];
      const valuation = valuePosition(p, own, market, asOf);
      const figures = computePosition(p.kind as PositionKind, own);
      return {
        id: p.id,
        accountId: p.accountId,
        accountName: accountOf.get(p.accountId)!.name,
        kind: p.kind,
        assetClass: effectiveAssetClass(p.kind, p.assetClass),
        ticker: p.ticker,
        name: p.name,
        indexer: p.indexer,
        rate: p.rate ? p.rate.toNumber() : null,
        maturityDate: p.maturityDate ? dayOf(p.maturityDate) : null,
        closedAt: p.closedAt ? dayOf(p.closedAt) : null,
        sector: p.sector ?? null,
        industry: industries.get(p.id)?.industry ?? null,
        quantity: figures.quantity,
        avgPrice: figures.avgPrice,
        movements: own,
        valuation,
      };
    });
  return { ...buildPortfolio({ asOf, cashCents, positions: inputs, plan, taxRates, marketLevels }), owners, ownerUserId };
}
