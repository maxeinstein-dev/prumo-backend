import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { recordAccountSnapshots } from './investments.snapshot.js';
import type { BcbClient, MarketIndexName } from './market-data/bcb.client.js';
import type { BrapiClient } from './market-data/brapi.client.js';
import { staleMarketData, type StaleResult } from './investments.staleness.js';
import { quoteKeyForCoin } from './crypto.js';
import { MANUAL_QUOTE_SOURCE } from './manual-quote.js';
import { IBOV_TICKER } from './portfolio-benchmarks.loader.js';

/**
 * The daily routine of the investments (P21 L2): fetch the closes of the tickers with an open position, fetch the index
 * rates since the last stored day, save them, and record the snapshot of each account.
 *
 * A fetch problem (no token, timeout, HTTP error, odd answer) is a WARNING: nothing stored is touched (this module has no
 * delete of market data, and a close the user typed is never rewritten), and the snapshot is recorded with the last values known. What fails the run is a
 * real fault: a database error, or an account whose snapshot could not be recorded.
 */

export class InvestmentRefreshError extends Error {
  constructor(public readonly failedAccountIds: string[]) {
    super(`${failedAccountIds.length} investment snapshot(s) failed: ${failedAccountIds.join(', ')}`);
    this.name = 'InvestmentRefreshError';
  }
}

export interface RefreshResult {
  quotesSaved: number;
  ratesSaved: number;
  /** IBOV closes saved (carteira L14). */
  indexClosesSaved: number;
  snapshots: Array<{ accountId: string; totalCents: number }>;
  warnings: string[];
  /** What is still stale in the stored data after this run's fetches (investments.staleness.ts). */
  stale: StaleResult;
}

interface OpenPosition {
  kind: string;
  ticker: string | null;
  indexer: string | null;
  anchorDate: Date | null;
  movements: Array<{ date: Date }>;
}

const MARKET_INDEXES: readonly MarketIndexName[] = ['CDI', 'SELIC', 'IPCA'];
const MAX_WINDOW_DAYS = 3650; // the Banco Central refuses a daily series for more than ten years

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const asDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const minusDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

export async function runInvestmentRefresh(deps: { brapi: BrapiClient; bcb: BcbClient; today: string }): Promise<RefreshResult> {
  const { brapi, bcb, today } = deps;
  const warnings: string[] = [];

  const positions = (await prisma.investmentPosition.findMany({
    where: { closedAt: null },
    select: {
      kind: true,
      ticker: true,
      indexer: true,
      anchorDate: true,
      movements: { select: { date: true }, orderBy: { date: 'asc' }, take: 1 },
    },
  })) as unknown as OpenPosition[];

  // ---- quotes
  let quotesSaved = 0;
  const tickers = [...new Set(positions.filter((p) => p.kind === 'STOCK_EXCHANGE' && p.ticker).map((p) => p.ticker!))];
  // P43 L2: the coins of the crypto positions, quoted in reais and stored under "CRYPTO:<COIN>". They are not in `tickers`
  // below: a coin without a fresh quote (a plan without crypto) is shown on the screen, it does not fail the run.
  const coins = [...new Set(positions.filter((p) => p.kind === 'CRYPTO' && p.ticker).map((p) => p.ticker!))];
  const fetchedAll: Array<{ ticker: string; date: string; close: number }> = [];
  if (tickers.length > 0) {
    const fetched = await brapi.fetchQuotes(tickers);
    warnings.push(...fetched.warnings);
    fetchedAll.push(...fetched.quotes);
  }
  if (coins.length > 0) {
    const fetched = await brapi.fetchCryptoQuotes(coins);
    warnings.push(...fetched.warnings);
    fetchedAll.push(...fetched.quotes.map((q) => ({ ...q, ticker: quoteKeyForCoin(q.ticker) })));
  }
  for (const q of fetchedAll) {
    const date = asDate(q.date);
    const close = new Prisma.Decimal(q.close);
    // A close the user typed for the day (source 'manual', carteira L8) wins over brapi: only a non-manual row of the
    // day is brought up to date, and a new row is created only when the day has none (skipDuplicates).
    const updated = await prisma.assetQuote.updateMany({
      where: { ticker: q.ticker, date, source: { not: MANUAL_QUOTE_SOURCE } },
      data: { close, source: 'brapi' },
    });
    const saved = updated.count > 0
      ? updated.count
      : (await prisma.assetQuote.createMany({ data: [{ ticker: q.ticker, date, close, source: 'brapi' }], skipDuplicates: true })).count;
    if (saved > 0) quotesSaved += 1;
  }

  // ---- the first movement of any position: the CDI and the IBOV of the comparison (carteira L14) start there
  const firstMovement = (await prisma.investmentMovement.aggregate({ _min: { date: true } })) as { _min: { date: Date | null } };
  const comparedSince = firstMovement._min.date ? dayOf(firstMovement._min.date) : null;

  // ---- the retirement goals correct their income by the IPCA, with or without an IPCA+ title held. Asked from two months
  // before the income was set: that month is always published, so the answer is never empty.
  const retirement = await prisma.savingsGoal.aggregate({ where: { kind: 'RETIREMENT' }, _min: { retirementIncomeMonth: true } });
  const incomeSince = retirement._min.retirementIncomeMonth;
  const ipcaSince = incomeSince ? dayOf(new Date(Date.UTC(Number(incomeSince.slice(0, 4)), Number(incomeSince.slice(5, 7)) - 3, 1))) : null;

  // ---- index rates
  let ratesSaved = 0;
  const indexesInUse: Array<{ index: string; inUseSince: string }> = [];
  for (const index of MARKET_INDEXES) {
    const mine = positions.filter((p) => p.kind === 'FIXED_INCOME' && p.indexer === index);
    const dates = mine.flatMap((p) => [p.movements[0] ? dayOf(p.movements[0].date) : null, p.anchorDate ? dayOf(p.anchorDate) : null]).filter((d): d is string => d !== null);
    // The CDI is also the yardstick of the whole portfolio (L14): wanted from the first movement, held or not. Only a
    // CDI that a position uses is checked for staleness.
    if (dates.length > 0) {
      const inUseSince = index === 'IPCA' ? `${dates.sort()[0]!.slice(0, 7)}-01` : dates.sort()[0]!;
      indexesInUse.push({ index, inUseSince });
    }
    if (index === 'CDI' && comparedSince !== null) dates.push(comparedSince);
    if (index === 'IPCA' && ipcaSince !== null) dates.push(ipcaSince);
    if (dates.length === 0) continue;
    let needed = dates.sort()[0]!;
    if (index === 'IPCA') needed = `${needed.slice(0, 7)}-01`;
    const floor = minusDays(today, MAX_WINDOW_DAYS);
    if (needed < floor) needed = floor;

    const stored = await prisma.indexRate.aggregate({ where: { index }, _min: { date: true }, _max: { date: true } });
    const storedMin = stored._min.date ? dayOf(stored._min.date) : null;
    const storedMax = stored._max.date ? dayOf(stored._max.date) : null;
    const from = storedMin === null || storedMax === null || needed < storedMin ? needed : index === 'IPCA' ? `${storedMax.slice(0, 7)}-01` : storedMax;
    if (from > today) continue;

    const fetched = await bcb.fetchSeries(index, from, today);
    warnings.push(...fetched.warnings);
    if (fetched.rates.length > 0) {
      const result = await prisma.indexRate.createMany({
        data: fetched.rates.map((r) => ({ index, date: asDate(r.date), value: new Prisma.Decimal(r.value), source: 'bcb' })),
        skipDuplicates: true,
      });
      ratesSaved += result?.count ?? fetched.rates.length;
    }
  }

  // ---- IBOV (L14): one close a day under IBOV_TICKER, from the first movement (or the last stored day) to today
  let indexClosesSaved = 0;
  if (comparedSince !== null) {
    const storedIbov = (await prisma.assetQuote.aggregate({ where: { ticker: IBOV_TICKER }, _min: { date: true }, _max: { date: true } })) as {
      _min: { date: Date | null };
      _max: { date: Date | null };
    };
    const ibovMin = storedIbov._min.date ? dayOf(storedIbov._min.date) : null;
    const ibovMax = storedIbov._max.date ? dayOf(storedIbov._max.date) : null;
    // History missing before what is stored (more than a carnival of gap): ask it all again; otherwise from the last day.
    const from = ibovMin === null || ibovMax === null || comparedSince < minusDays(ibovMin, 10) ? comparedSince : ibovMax;
    const fetched = await brapi.fetchIndexHistory(from, today);
    warnings.push(...fetched.warnings);
    if (fetched.closes.length > 0) {
      const latest = fetched.closes[fetched.closes.length - 1]!;
      const created = await prisma.assetQuote.createMany({
        data: fetched.closes.map((c) => ({ ticker: IBOV_TICKER, date: asDate(c.date), close: new Prisma.Decimal(c.close), source: 'brapi' })),
        skipDuplicates: true,
      });
      indexClosesSaved = created?.count ?? 0;
      // The close of the last day may have been stored by an earlier run of the same day: bring it up to date.
      await prisma.assetQuote.updateMany({
        where: { ticker: IBOV_TICKER, date: asDate(latest.date), source: { not: MANUAL_QUOTE_SOURCE } },
        data: { close: new Prisma.Decimal(latest.close), source: 'brapi' },
      });
    }
  }

  // ---- snapshots (always, with the last values known)
  const snapshot = await recordAccountSnapshots(today);
  if (snapshot.failedAccountIds.length > 0) throw new InvestmentRefreshError(snapshot.failedAccountIds);

  // ---- what is still stale in what is stored (the job fails on it, after everything above was done)
  const asOf = asDate(today);
  const lastQuotes = tickers.length
    ? await prisma.assetQuote.groupBy({ by: ['ticker'], where: { ticker: { in: tickers }, date: { lte: asOf } }, _max: { date: true } })
    : [];
  const lastQuoteOf = new Map((lastQuotes as Array<{ ticker: string; _max: { date: Date | null } }>).map((q) => [q.ticker, q._max.date ? dayOf(q._max.date) : null]));
  const indexes = [];
  for (const i of indexesInUse) {
    const last = await prisma.indexRate.aggregate({ where: { index: i.index as MarketIndexName, date: { lte: asOf } }, _max: { date: true } });
    indexes.push({ ...i, lastRateDay: last._max.date ? dayOf(last._max.date) : null });
  }
  const stale = staleMarketData({ today, tickers: tickers.map((ticker) => ({ ticker, lastQuoteDay: lastQuoteOf.get(ticker) ?? null })), indexes });
  return { quotesSaved, ratesSaved, indexClosesSaved, snapshots: snapshot.recorded, warnings, stale };
}
