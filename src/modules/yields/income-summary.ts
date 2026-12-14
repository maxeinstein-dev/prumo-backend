import { prisma } from '../../shared/db/prisma.js';
import { CUSTOM_CATEGORY_PREFIX } from '../../shared/utils/categoryHelpers.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Proventos por mês e por ativo (14/12/2026; here and not in investments/, which never touches transactions, even to read): GET /investments/income?from=YYYY-MM&months=N. Three sources, none counted
 * twice, all in cents:
 * - assets: the INCOME movements of the positions of the household (fund income, dividends, interest), by position;
 * - the XP income that confirmed itself with no position of the ticker in the portfolio: a "Rendimentos" lançamento on an
 *   investment account with no movement of the same reference, shown as one row "Sem ativo";
 * - account yield: "Rendimentos" lançamentos on any other account (the daily yield of the savings), by account, apart from
 *   the assets.
 * A lançamento and the movement it made share the reference `notif:<dedupKey>`: the movement is the one counted.
 */

export const YIELD_CATEGORY = 'Rendimentos';
export const NO_ASSET_NAME = 'Sem ativo';

export interface AssetIncome {
  positionId: string | null;
  ticker: string | null;
  name: string;
  amountCents: number;
}
export interface AccountIncome {
  accountId: string;
  name: string;
  amountCents: number;
}
export interface MonthIncome {
  month: string;
  totalCents: number;
  accountYieldCents: number;
  assetsCents: number;
  assets: AssetIncome[];
  accounts: AccountIncome[];
}
export interface IncomeSummary {
  from: string;
  months: number;
  byMonth: MonthIncome[];
  totals: { totalCents: number; accountYieldCents: number; assetsCents: number; assets: AssetIncome[]; accounts: AccountIncome[] };
}

const monthIndex = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const monthOf = (index: number): string => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
const toCents = (value: { toNumber(): number }): number => Math.round(value.toNumber() * 100);

/** The first month of a window of `months` ending in the current month (Brasilia). */
export function defaultFrom(months: number, today: string = saoPauloToday()): string {
  return monthOf(monthIndex(today.slice(0, 7)) - (months - 1));
}

const byAmount = <T extends { amountCents: number; name: string }>(a: T, b: T): number => b.amountCents - a.amountCents || a.name.localeCompare(b.name);

export async function loadIncomeSummary(householdId: string, input: { from?: string; months: number }): Promise<IncomeSummary> {
  const from = input.from ?? defaultFrom(input.months);
  const first = monthIndex(from);
  const start = new Date(`${from}-01T00:00:00.000Z`);
  const end = new Date(`${monthOf(first + input.months)}-01T00:00:00.000Z`); // exclusive

  const categories = await prisma.category.findMany({ where: { householdId, name: YIELD_CATEGORY, type: 'INCOME' }, select: { id: true } });
  const yieldNames = categories.map((c) => `${CUSTOM_CATEGORY_PREFIX}${c.id}`);

  const movements = await prisma.investmentMovement.findMany({
    where: { householdId, type: 'INCOME', date: { gte: start, lt: end } },
    select: { date: true, amount: true, sourceRef: true, position: { select: { id: true, ticker: true, name: true } } },
  });
  const transactions = yieldNames.length
    ? await prisma.transaction.findMany({
        where: { householdId, type: 'INCOME', paid: true, isRefund: false, categoryName: { in: yieldNames }, date: { gte: start, lt: end }, accountId: { not: null } },
        select: { date: true, amount: true, sourceRef: true, account: { select: { id: true, name: true, type: true } } },
      })
    : [];

  // The lançamentos that have their movement are already in `movements`.
  const counted = new Set(movements.map((m) => m.sourceRef).filter((ref): ref is string => !!ref));

  const rows = new Map<string, { assets: Map<string, AssetIncome>; accounts: Map<string, AccountIncome> }>();
  for (let i = 0; i < input.months; i++) rows.set(monthOf(first + i), { assets: new Map(), accounts: new Map() });
  const addAsset = (month: string, asset: Omit<AssetIncome, 'amountCents'>, cents: number) => {
    const map = rows.get(month)!.assets;
    const id = asset.positionId ?? 'none';
    const row = map.get(id) ?? { ...asset, amountCents: 0 };
    row.amountCents += cents;
    map.set(id, row);
  };

  for (const m of movements) {
    addAsset(m.date.toISOString().slice(0, 7), { positionId: m.position.id, ticker: m.position.ticker, name: m.position.name }, toCents(m.amount));
  }
  for (const t of transactions) {
    if (!t.account || (t.sourceRef && counted.has(t.sourceRef))) continue;
    const month = t.date.toISOString().slice(0, 7);
    if (t.account.type === 'INVESTMENT') {
      addAsset(month, { positionId: null, ticker: null, name: NO_ASSET_NAME }, toCents(t.amount));
    } else {
      const map = rows.get(month)!.accounts;
      const row = map.get(t.account.id) ?? { accountId: t.account.id, name: t.account.name, amountCents: 0 };
      row.amountCents += toCents(t.amount);
      map.set(t.account.id, row);
    }
  }

  const sum = (list: Array<{ amountCents: number }>) => list.reduce((s, r) => s + r.amountCents, 0);
  const byMonth: MonthIncome[] = [...rows.entries()].map(([month, r]) => {
    const assets = [...r.assets.values()].sort(byAmount);
    const accounts = [...r.accounts.values()].sort(byAmount);
    const assetsCents = sum(assets);
    const accountYieldCents = sum(accounts);
    return { month, totalCents: assetsCents + accountYieldCents, accountYieldCents, assetsCents, assets, accounts };
  });

  const totalAssets = new Map<string, AssetIncome>();
  const totalAccounts = new Map<string, AccountIncome>();
  for (const m of byMonth) {
    for (const a of m.assets) {
      const id = a.positionId ?? 'none';
      const row = totalAssets.get(id) ?? { ...a, amountCents: 0 };
      row.amountCents += a.amountCents;
      totalAssets.set(id, row);
    }
    for (const a of m.accounts) {
      const row = totalAccounts.get(a.accountId) ?? { ...a, amountCents: 0 };
      row.amountCents += a.amountCents;
      totalAccounts.set(a.accountId, row);
    }
  }
  const assets = [...totalAssets.values()].sort(byAmount);
  const accounts = [...totalAccounts.values()].sort(byAmount);
  const assetsCents = sum(assets);
  const accountYieldCents = sum(accounts);
  return { from, months: input.months, byMonth, totals: { totalCents: assetsCents + accountYieldCents, accountYieldCents, assetsCents, assets, accounts } };
}
