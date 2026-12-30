import { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';
import { prisma } from '../../shared/db/prisma.js';
import type { ZipArchive } from '../../shared/xlsx/zip.js';
import type { CotahistLiquidity } from './fii-data.js';
import { chunks, readCotahist, zipOf, type FetchLike } from './fii-data.loader.js';
import { bookPerShare, capitalFromCvm, companiesFromFca, dfpReader, itrReader, ttmOf, type ItrQuarter, type Shares, type StockCompany, type StockRuleData, type StockTtm, type StockYear } from './stock-data.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Carteira L21: keeps stock_companies and stock_years filled from public data (stock-data.ts says what is read):
 *   - the FCA of the CVM of this year (the one before in January): ticker -> company, class, segment, listing;
 *   - the DFP of the CVM of this year and the five before: consolidated and individual DRE, BPA, BPP and DVA, read
 *     line by line as they unzip. Every file is read (the one of this year holds only the companies whose fiscal year
 *     already closed), and each fiscal year keeps the value of the newest file that has it;
 *   - the COTAHIST of the B3 of the last month: given by the FII job when it ran just before, downloaded otherwise.
 * The tables are replaced in one transaction, only when the FCA answered; a DFP failing only leaves its years out.
 * Nothing here throws.
 */

const MAX_AGE_MS = 8 * 86_400_000;
/**
 * Wednesdays at 06:30 UTC: a day of its own, never right after the sectors and the FIIs (Mondays), so the memory of the
 * three loads never adds up in the server. It reads the COTAHIST itself.
 */
export const STOCK_DATA_CRON = '30 6 * * 3';
const BASE = 'https://dados.cvm.gov.br/dados/CIA_ABERTA/DOC';
const fcaUrl = (y: number) => `${BASE}/FCA/DADOS/fca_cia_aberta_${y}.zip`;
const dfpUrl = (y: number) => `${BASE}/DFP/DADOS/dfp_cia_aberta_${y}.zip`;
const itrUrl = (y: number) => `${BASE}/ITR/DADOS/itr_cia_aberta_${y}.zip`;
/** L21b: the ITR is read for the balance and the accumulated flows only (its DMPL alone has ~150 MB). */
const ITR_KINDS = ['DRE', 'BPA', 'BPP'] as const;
const KINDS = ['DRE', 'BPA', 'BPP', 'DVA'] as const;
/** The DFP is read as a stream: its ceiling only bounds the zip, never the memory. */
const DFP_LIMITS = { maxUncompressedBytes: 1024 * 1024 * 1024, maxEntries: 60 };

type Db = Pick<typeof prisma, 'stockCompany' | 'stockYear' | 'stockTtm' | '$transaction'>;

export interface StockRefreshResult {
  ok: boolean;
  companies: number;
  years: number;
  warnings: string[];
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'failed');
const asDate = (day: string | null): Date | null => (day ? new Date(`${day}T00:00:00.000Z`) : null);

/** Calls back each line of a zip entry as it inflates: an entry (up to ~30 MB) is never held whole. */
async function eachLine(zip: ZipArchive, name: string, onLine: (line: string) => void): Promise<boolean> {
  const entry = zip.raw(name);
  if (!entry) return false;
  let carry = '';
  const feed = (piece: Buffer) => {
    const text = carry + piece.toString('latin1');
    const lines = text.split('\n');
    carry = lines.pop() ?? '';
    for (const l of lines) onLine(l);
  };
  if (!entry.deflated) feed(entry.data);
  else for await (const piece of Readable.from([entry.data]).pipe(createInflateRaw())) feed(piece as Buffer);
  if (carry) onLine(carry);
  return true;
}

async function readFca(fetchFn: FetchLike, year: number): Promise<string> {
  for (const y of [year, year - 1]) {
    const zip = await zipOf(fetchFn, fcaUrl(y));
    if (zip === 404) continue;
    const part = zip.read(`fca_cia_aberta_valor_mobiliario_${y}.csv`);
    if (!part) throw new Error('FCA without valor_mobiliario');
    return new TextDecoder('latin1').decode(part);
  }
  throw new Error('no FCA for this year or the one before');
}

export async function refreshStockData(
  opts: { fetch?: typeof fetch; db?: Db; today?: () => string; liquidity?: Pick<CotahistLiquidity, 'month' | 'tradingDays' | 'stocks'> } = {},
): Promise<StockRefreshResult> {
  const fetchFn = (opts.fetch ?? fetch) as unknown as FetchLike;
  const db = opts.db ?? prisma;
  const today = (opts.today ?? (() => saoPauloToday()))();
  const year = Number(today.slice(0, 4));
  const warnings: string[] = [];

  const fca = await readFca(fetchFn, year).catch((e: unknown) => {
    warnings.push(`CVM FCA: ${messageOf(e)}`);
    return null;
  });
  if (!fca) return { ok: false, companies: 0, years: 0, warnings };
  const liquidity =
    opts.liquidity ??
    (await readCotahist(fetchFn, today).catch((e: unknown) => {
      warnings.push(`B3 COTAHIST: ${messageOf(e)}`);
      return undefined;
    }));
  const companies: StockCompany[] = companiesFromFca(fca, liquidity);
  const wanted = new Set(companies.map((c) => c.cnpj));

  // The DFP of this year (it exists once a company closes its fiscal year) and the five before, one at a time.
  const reader = dfpReader(wanted);
  // Graham e Gordon 04: the shares in circulation at the end of each period, from the same files (a small part of them).
  const shares = new Map<string, Shares>();
  const readShares = (zip: ZipArchive, name: string) => {
    const part = zip.read(name);
    if (part) for (const [key, value] of capitalFromCvm(new TextDecoder('latin1').decode(part))) shares.set(key, value);
  };
  for (let y = year; y >= year - 5; y--) {
    try {
      const zip = await zipOf(fetchFn, dfpUrl(y), DFP_LIMITS);
      if (zip === 404) {
        if (y < year) warnings.push(`CVM DFP ${y}: not found`);
      } else {
        await readDfp(zip, y, reader);
        readShares(zip, `dfp_cia_aberta_composicao_capital_${y}.csv`);
      }
    } catch (e) {
      warnings.push(`CVM DFP ${y}: ${messageOf(e)}`);
    }
  }

  const years: StockYear[] = reader.result().filter((y) => wanted.has(y.cnpj));

  // L21b: the ITR of this year; the one of the year before only while this year's does not exist yet (January to
  // May), since otherwise its quarters are older than the DFP of that year. One file, to keep the memory low.
  const itr = itrReader(wanted);
  for (const y of [year, year - 1]) {
    try {
      const zip = await zipOf(fetchFn, itrUrl(y), DFP_LIMITS);
      if (zip === 404) {
        if (y < year) warnings.push(`CVM ITR ${y}: not found`);
        continue;
      }
      readShares(zip, `itr_cia_aberta_composicao_capital_${y}.csv`);
      for (const kind of ITR_KINDS) {
        for (const consolidated of [true, false]) {
          itr.file(kind, consolidated);
          await eachLine(zip, `itr_cia_aberta_${kind}_${consolidated ? 'con' : 'ind'}_${y}.csv`, (l) => itr.line(l));
        }
      }
      break;
    } catch (e) {
      warnings.push(`CVM ITR ${y}: ${messageOf(e)}`);
    }
  }
  const quartersOf = new Map<string, ItrQuarter[]>();
  for (const q of itr.result()) quartersOf.set(q.cnpj, [...(quartersOf.get(q.cnpj) ?? []), q]);
  const yearsOf = new Map<string, StockYear[]>();
  for (const y of years) yearsOf.set(y.cnpj, [...(yearsOf.get(y.cnpj) ?? []), y]);
  const ttms: StockTtm[] = [...wanted].flatMap((cnpj) => {
    const t = ttmOf(yearsOf.get(cnpj) ?? [], quartersOf.get(cnpj) ?? []);
    return t ? [{ ...t, bookPerShare: bookPerShare(t, shares.get(`${cnpj}|${t.periodEnd}`) ?? null) }] : [];
  });
  try {
    await db.$transaction(
      async (tx) => {
        await tx.stockCompany.deleteMany({});
        for (const c of chunks(companies.map((x) => ({ ...x, listingStart: asDate(x.listingStart), fcaRef: asDate(x.fcaRef)! })))) await tx.stockCompany.createMany({ data: c });
        await tx.stockYear.deleteMany({});
        // The equity of the controllers only serves the book value of a share: it is not kept.
        for (const c of chunks(years.map(({ controllersEquity: _equity, ...y }) => y))) await tx.stockYear.createMany({ data: c });
        await tx.stockTtm.deleteMany({});
        for (const c of chunks(ttms.map(({ controllersEquity: _equity, ...t }) => ({ ...t, periodEnd: asDate(t.periodEnd)! })))) await tx.stockTtm.createMany({ data: c });
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
  } catch (e) {
    warnings.push(`database: ${messageOf(e)}`);
    return { ok: false, companies: 0, years: 0, warnings };
  }
  return { ok: true, companies: companies.length, years: years.length, warnings };
}

/** The consolidated and individual statements of one DFP file, line by line. */
async function readDfp(zip: ZipArchive, y: number, reader: ReturnType<typeof dfpReader>): Promise<void> {
  for (const kind of KINDS) {
    for (const consolidated of [true, false]) {
      reader.file(kind, consolidated);
      await eachLine(zip, `dfp_cia_aberta_${kind}_${consolidated ? 'con' : 'ind'}_${y}.csv`, (l) => reader.line(l));
    }
  }
}

/** Schedules the weekly refresh (its own day) and, at boot, fills the tables when empty or older than eight days. */
export async function startStockData(opts: {
  schedule?: (expression: string, task: () => void | Promise<void>) => unknown;
  refresh?: () => Promise<StockRefreshResult>;
  db?: Pick<typeof prisma, 'stockCompany' | 'stockTtm'>;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<void> {
  const refresh = opts.refresh ?? (() => refreshStockData());
  const log = opts.log ?? ((m: string) => console.log(m));
  const db = opts.db ?? prisma;
  const run = async (why: string) => {
    const r = await refresh();
    log(`[stock-data] ${why}: ${r.ok ? `${r.companies} tickers, ${r.years} years` : 'kept the tables'}${r.warnings.length ? ` (${r.warnings.join('; ')})` : ''}`);
  };
  opts.schedule?.(STOCK_DATA_CRON, () => run('weekly refresh').catch((e: unknown) => log(`[stock-data] weekly refresh failed: ${messageOf(e)}`)));
  try {
    const stats = (await db.stockCompany.aggregate({ _count: { _all: true }, _max: { updatedAt: true } })) as { _count: { _all: number }; _max: { updatedAt: Date | null } };
    const newest = stats._max.updatedAt?.getTime() ?? 0;
    // L21b: the twelve months empty (right after the deploy that adds them) also call for a load.
    const ttm = (await db.stockTtm.aggregate({ _count: { _all: true, bookPerShare: true } })) as { _count: { _all: number; bookPerShare: number } };
    const why =
      stats._count._all === 0 ? 'table empty' : ttm._count._all === 0 ? 'twelve months empty' : ttm._count.bookPerShare === 0 ? 'book value empty' : (opts.now ?? Date.now)() - newest > MAX_AGE_MS ? 'table older than eight days' : null;
    if (!why) return;
    await run(why);
  } catch (e) {
    log(`[stock-data] could not check the tables: ${messageOf(e)}`);
  }
}

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : null);

/** What the rules of stocks need for each ticker: its company, its years and the latest quote the app has. */
export async function loadStockRuleData(
  tickers: readonly string[],
  db: Pick<typeof prisma, 'stockCompany' | 'stockYear' | 'stockTtm' | 'assetQuote'> = prisma,
): Promise<Map<string, Omit<StockRuleData, 'today'>>> {
  const out = new Map<string, Omit<StockRuleData, 'today'>>();
  const list = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))];
  if (list.length === 0) return out;
  const companies = (await db.stockCompany.findMany({ where: { ticker: { in: list } } })) as Array<Record<string, unknown>>;
  const cnpjs = [...new Set(companies.map((c) => c.cnpj as string))];
  const [years, ttms, quotes] = await Promise.all([
    cnpjs.length ? (db.stockYear.findMany({ where: { cnpj: { in: cnpjs } } }) as Promise<Array<Record<string, unknown>>>) : Promise.resolve([]),
    cnpjs.length ? (db.stockTtm.findMany({ where: { cnpj: { in: cnpjs } } }) as Promise<Array<Record<string, unknown>>>) : Promise.resolve([]),
    Promise.all(list.map((ticker) => db.assetQuote.findFirst({ where: { ticker }, orderBy: { date: 'desc' }, select: { close: true, date: true } }))),
  ]);
  list.forEach((ticker, i) => {
    const c = companies.find((x) => x.ticker === ticker);
    const q = quotes[i] as { close: unknown; date: Date } | null;
    out.set(ticker, {
      kind: 'stock',
      company: c
        ? {
            ticker,
            cnpj: c.cnpj as string,
            shareClass: (c.shareClass as StockCompany['shareClass']) ?? null,
            segment: (c.segment as string | null) ?? null,
            listingStart: day(c.listingStart),
            fcaRef: day(c.fcaRef)!,
            liquidityMonth: (c.liquidityMonth as string | null) ?? null,
            avgDailyLiquidity: n(c.avgDailyLiquidity),
            unitOn: n(c.unitOn),
            unitPn: n(c.unitPn),
          }
        : null,
      years: c
        ? years
            .filter((y) => y.cnpj === c.cnpj)
            .map((y) => ({
              cnpj: y.cnpj as string,
              year: Number(y.year),
              revenue: n(y.revenue),
              ebit: n(y.ebit),
              netIncome: n(y.netIncome),
              equity: n(y.equity),
              loans: n(y.loans),
              cash: n(y.cash),
              dividends: n(y.dividends),
              epsOn: n(y.epsOn),
              epsPn: n(y.epsPn),
              controllersIncome: n(y.controllersIncome),
            }))
        : [],
      ttm: (() => {
        const t = c ? ttms.find((x) => x.cnpj === c.cnpj) : undefined;
        if (!t) return null;
        return {
          cnpj: t.cnpj as string,
          periodEnd: day(t.periodEnd)!,
          revenue: n(t.revenue),
          ebit: n(t.ebit),
          netIncome: n(t.netIncome),
          equity: n(t.equity),
          loans: n(t.loans),
          cash: n(t.cash),
          epsOn: n(t.epsOn),
          epsPn: n(t.epsPn),
          controllersIncome: n(t.controllersIncome),
          bookPerShare: n(t.bookPerShare),
        };
      })(),
      quote: q ? { close: Number(q.close), date: day(q.date)! } : null,
    });
  });
  return out;
}
