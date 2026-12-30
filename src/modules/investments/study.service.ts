import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { analysisOf } from './analysis.loader.js';
import { readPortfolioRows } from './portfolio.loader.js';
import { dy12mOnPricePct } from './fii-data.js';
import { loadRuleData } from './fii-data.loader.js';
import { ratingsOf } from './ratings.service.js';
import { MAX_STUDY_ASSETS, validateStudyAsset, type StudyClass } from './study.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * The study list of a person (carteira L20, specs/investimentos-carteira-fase2.md section 8e). An asset of the list is a
 * position with no movements marked `study`, in an investment account of the person: it takes a rating and answers like
 * any position (ratings.service.ts), counts in nothing of the portfolio (the lists skip `study`), and its first movement
 * makes it held (investments.service.ts). The tickers are the user's: nothing here lists or suggests funds.
 */

/** The DY of 12 months on the quote, in %, or null when the data does not give it exactly. */
function dyOf(d: { months: Parameters<typeof dy12mOnPricePct>[0]; quote: { close: number } | null } | undefined): number | null {
  if (!d) return null;
  const v = dy12mOnPricePct(d.months, d.quote);
  return 'value' in v ? v.value : null;
}

const todayUtc = (): Date => new Date(`${saoPauloToday()}T00:00:00.000Z`);

/** The active investment accounts of the person (the same scope as their portfolio). */
async function accountsOf(householdId: string, ownerUserId: string) {
  const { accounts } = await readPortfolioRows({ householdId, ownerUserId });
  return accounts as ReadonlyArray<{ id: string; name: string }>;
}

export async function createStudyAsset(
  householdId: string,
  ownerUserId: string,
  input: { ticker: string; assetClass: StudyClass; name?: string | null; accountId?: string },
) {
  const asset = validateStudyAsset(input);
  const accounts = await accountsOf(householdId, ownerUserId);
  if (accounts.length === 0) throw new CodedError('STUDY_NEEDS_INVESTMENT_ACCOUNT', 'The study list needs an investment account of this person');
  let accountId: string;
  if (input.accountId) {
    if (!accounts.some((a) => a.id === input.accountId)) throw new NotFoundError('Investment account');
    accountId = input.accountId;
  } else if (accounts.length > 1) {
    throw new CodedError('STUDY_CHOOSE_ACCOUNT', 'Choose the investment account of the asset');
  } else {
    accountId = accounts[0]!.id;
  }
  const ids = accounts.map((a) => a.id);
  const [count, twin] = await Promise.all([
    prisma.investmentPosition.count({ where: { accountId: { in: ids }, study: true } }),
    prisma.investmentPosition.findFirst({ where: { accountId: { in: ids }, ticker: asset.ticker, closedAt: null }, select: { study: true } }),
  ]);
  if (twin) {
    throw twin.study
      ? new CodedError('STUDY_ALREADY_IN_LIST', 'This ticker is already in the study list')
      : new CodedError('STUDY_ALREADY_HELD', 'This ticker is already held');
  }
  if (count >= MAX_STUDY_ASSETS) throw new CodedError('STUDY_LIST_FULL', `At most ${MAX_STUDY_ASSETS} assets in the study list`, { max: MAX_STUDY_ASSETS });
  const created = await prisma.investmentPosition.create({
    data: { householdId, accountId, kind: 'STOCK_EXCHANGE', assetClass: asset.assetClass, ticker: asset.ticker, name: asset.name, study: true },
  });
  return { positionId: created.id, ticker: asset.ticker, name: asset.name, assetClass: asset.assetClass, accountId };
}

/** The list of a person: each asset with its rating, the questions still to answer and its last quote (or null), and their investment accounts. */
export async function listStudyAssets(householdId: string, ownerUserId: string) {
  const accounts = await accountsOf(householdId, ownerUserId);
  // The accounts go along: with more than one, the screen asks in which the new asset goes.
  const accountList = accounts.map((a) => ({ id: a.id, name: a.name }));
  if (accounts.length === 0) return { ownerUserId, accounts: accountList, assets: [] };
  const rows = await prisma.investmentPosition.findMany({
    where: { accountId: { in: accounts.map((a) => a.id) }, study: true, closedAt: null },
    orderBy: [{ createdAt: 'asc' }],
    select: { id: true, accountId: true, ticker: true, name: true, assetClass: true, sector: true },
  });
  const fiis = rows.filter((r) => r.assetClass === 'REAL_ESTATE_FUND' && r.ticker).map((r) => r.ticker!);
  const [ratings, industries, fiiData] = await Promise.all([
    ratingsOf(householdId, ownerUserId, rows.map((r) => ({ id: r.id, assetClass: r.assetClass ?? 'OTHER' }))),
    analysisOf(rows.map((r) => ({ id: r.id, ticker: r.ticker, assetClass: r.assetClass ?? 'OTHER', sector: r.sector }))),
    // The DY of 12 months on the quote, from the informes of the CVM the app keeps (FIIs only).
    fiis.length ? loadRuleData(fiis).catch(() => new Map()) : Promise.resolve(new Map()),
  ]);
  const today = todayUtc();
  const assets = await Promise.all(
    rows.map(async (r) => {
      const quote = r.ticker
        ? await prisma.assetQuote.findFirst({ where: { ticker: r.ticker, date: { lte: today } }, orderBy: { date: 'desc' }, select: { close: true, date: true } })
        : null;
      return {
        positionId: r.id,
        accountId: r.accountId,
        ticker: r.ticker,
        name: r.name,
        assetClass: r.assetClass as StudyClass,
        industry: industries.get(r.id)?.industry ?? null,
        rating: ratings.get(r.id)?.rating ?? null,
        pending: ratings.get(r.id)?.pending ?? 0,
        priceCents: quote ? Math.round(Number(quote.close) * 100) : null,
        quoteDate: quote ? quote.date.toISOString().slice(0, 10) : null,
        dy12mOnPricePct: dyOf(fiiData.get(r.ticker?.toUpperCase() ?? '')),
      };
    }),
  );
  return { ownerUserId, accounts: accountList, assets };
}

/** "Tirar da lista": deletes an asset of the study list (its answers go with it). A held asset is refused. */
export async function removeStudyAsset(householdId: string, positionId: string) {
  const row = await prisma.investmentPosition.findFirst({
    where: { id: positionId, householdId },
    select: { study: true, _count: { select: { movements: true } } },
  });
  if (!row) throw new NotFoundError('Position');
  if (!row.study || row._count.movements > 0) throw new CodedError('STUDY_REMOVE_NOT_STUDY', 'Only an asset of the study list can be taken off it');
  await prisma.investmentPosition.delete({ where: { id: positionId } });
}
