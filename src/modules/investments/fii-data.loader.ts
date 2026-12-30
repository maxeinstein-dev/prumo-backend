import { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';
import { prisma } from '../../shared/db/prisma.js';
import { openZip, type ZipArchive } from '../../shared/xlsx/zip.js';
import { cotahistReader, fiiDataFromCvm, type CotahistLiquidity, type FiiFund, type FiiMonth } from './fii-data.js';
import { VACANCY_MISSING, type FiiVacancy } from './fii-vacancy.js';
import { loadRealRate } from './treasury-rate.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Carteira L19: keeps fii_funds and fii_monthly filled from public data (fii-data.ts says what is read):
 *   - the informe mensal of the CVM of this year and the one before (twelve months cross the turn of the year). The one
 *     of this year comes from the weekly sector job (sector-suggestions.loader.ts, onInformeMensal): not downloaded twice;
 *   - the informe trimestral of the CVM (the share of the revenue of each property, and its vacancy: for that one, the
 *     file of the year before too);
 *   - the COTAHIST of the B3 of the last month (traded volume, for the daily liquidity).
 * The tables are replaced in one transaction, only when the informe mensal answered; the trimestral or the B3 failing
 * leaves those numbers empty, and the questions that need them pending. Nothing here throws.
 */

/** Every day at 06:30 UTC: refreshes only when the tables are empty or older than eight days. */
export const FII_DATA_CRON = '30 6 * * *';
const MAX_AGE_MS = 8 * 86_400_000;
const TIMEOUT_MS = 120_000;
const ZIP_LIMITS = { maxUncompressedBytes: 200 * 1024 * 1024, maxEntries: 50 };
/** Rows per insert: small pieces, one after the other, keep the memory of the server low. */
const CHUNK = 500;

const mensalUrl = (y: number) => `https://dados.cvm.gov.br/dados/FII/DOC/INF_MENSAL/DADOS/inf_mensal_fii_${y}.zip`;
const trimestralUrl = (y: number) => `https://dados.cvm.gov.br/dados/FII/DOC/INF_TRIMESTRAL/DADOS/inf_trimestral_fii_${y}.zip`;
const cotahistUrl = (month: string) => `https://bvmf.bmfbovespa.com.br/InstDados/SerHist/COTAHIST_M${month.slice(5, 7)}${month.slice(0, 4)}.ZIP`;

type Db = Pick<typeof prisma, 'fiiFund' | 'fiiMonthly' | '$transaction'>;
export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface FiiRefreshResult {
  ok: boolean;
  funds: number;
  months: number;
  warnings: string[];
  /** The COTAHIST read, so the stock job (stock-data.loader.ts, carteira L21) does not download it again. */
  cotahist?: CotahistLiquidity;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'failed');

async function download(fetchFn: FetchLike, url: string): Promise<Buffer | 404> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchFn(url, { signal: controller.signal });
    if (response.status === 404) return 404;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

const csvOf = (zip: ZipArchive, name: string): string => {
  const part = zip.read(name);
  if (!part) throw new Error(`file without ${name}`);
  return new TextDecoder('latin1').decode(part);
};

/** limits: a larger ceiling for a file read as a stream (the DFP of the CVM has ~290 MB unzipped, carteira L21). */
export async function zipOf(fetchFn: FetchLike, url: string, limits = ZIP_LIMITS): Promise<ZipArchive | 404> {
  const body = await download(fetchFn, url);
  return body === 404 ? 404 : openZip(body, limits);
}

/** The informe mensal of the latest year that has one, and of the year before it. */
async function readMensal(fetchFn: FetchLike, year: number, given?: { year: number; zip: ZipArchive }) {
  let latest = given;
  if (!latest) {
    for (const y of [year, year - 1]) {
      const zip = await zipOf(fetchFn, mensalUrl(y));
      if (zip !== 404) {
        latest = { year: y, zip };
        break;
      }
    }
  }
  if (!latest) throw new Error('no informe mensal for this year or the one before');
  const before = await zipOf(fetchFn, mensalUrl(latest.year - 1));
  const files = before === 404 ? [latest] : [{ year: latest.year - 1, zip: before }, latest];
  return {
    // The latest informe geral of each fund is in the latest file; the year before adds only months (complemento).
    geral: [csvOf(latest.zip, `inf_mensal_fii_geral_${latest.year}.csv`)],
    complemento: files.map((f) => csvOf(f.zip, `inf_mensal_fii_complemento_${f.year}.csv`)),
  };
}

/** The properties and (carteira L19b) the financial assets of the latest informe trimestral; a missing file of assets leaves it out. */
async function readTrimestral(fetchFn: FetchLike, year: number): Promise<{ year: number; imovel: string; ativoTrimestral?: string }> {
  for (const y of [year, year - 1]) {
    const zip = await zipOf(fetchFn, trimestralUrl(y));
    if (zip === 404) continue;
    const ativo = zip.read(`inf_trimestral_fii_ativo_${y}.csv`);
    return { year: y, imovel: csvOf(zip, `inf_trimestral_fii_imovel_${y}.csv`), ativoTrimestral: ativo ? new TextDecoder('latin1').decode(ativo) : undefined };
  }
  throw new Error('no informe trimestral for this year or the one before');
}

const monthBefore = (month: string): string => {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 1));
  return d.toISOString().slice(0, 7);
};

/** The COTAHIST of the last complete month (or the one before, if the B3 has not published it yet). */
export async function readCotahist(fetchFn: FetchLike, today: string): Promise<CotahistLiquidity> {
  let month = monthBefore(today.slice(0, 7));
  for (let i = 0; i < 2; i++, month = monthBefore(month)) {
    const zip = await zipOf(fetchFn, cotahistUrl(month));
    if (zip === 404) continue;
    const name = zip.names().find((n) => n.toUpperCase().endsWith('.TXT'));
    const entry = name ? zip.raw(name) : null;
    if (!entry) throw new Error('COTAHIST without its file');
    // Inflated in pieces and read as it goes: the ~70 MB of the file are never in memory at once.
    const reader = cotahistReader();
    if (!entry.deflated) reader.push(entry.data);
    else for await (const piece of Readable.from([entry.data]).pipe(createInflateRaw())) reader.push(piece as Buffer);
    return reader.result();
  }
  throw new Error('no COTAHIST for the last two months');
}

const asDate = (day: string | null): Date | null => (day ? new Date(`${day}T00:00:00.000Z`) : null);

export function chunks<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

export async function refreshFiiData(
  opts: { fetch?: typeof fetch; db?: Db; today?: () => string; mensal?: { year: number; zip: ZipArchive } } = {},
): Promise<FiiRefreshResult> {
  const fetchFn = (opts.fetch ?? fetch) as unknown as FetchLike;
  const db = opts.db ?? prisma;
  const today = (opts.today ?? (() => saoPauloToday()))();
  const year = Number(today.slice(0, 4));
  const warnings: string[] = [];

  // One file at a time: the server has little memory, and the COTAHIST alone is ~70 MB unzipped.
  const mensal = await readMensal(fetchFn, year, opts.mensal).catch((e: unknown) => {
    warnings.push(`CVM mensal: ${messageOf(e)}`);
    return null;
  });
  if (!mensal) return { ok: false, funds: 0, months: 0, warnings };
  const trimestral = await readTrimestral(fetchFn, year).catch((e: unknown) => {
    warnings.push(`CVM trimestral: ${messageOf(e)}`);
    return undefined;
  });
  // The vacancy compares the area with the quarter before, which for the first one of a year is in the file before it.
  const imovelBefore =
    trimestral &&
    (await zipOf(fetchFn, trimestralUrl(trimestral.year - 1))
      .then((zip) => (zip === 404 ? undefined : csvOf(zip, `inf_trimestral_fii_imovel_${trimestral.year - 1}.csv`)))
      .catch((e: unknown) => {
        warnings.push(`CVM trimestral ${trimestral.year - 1}: ${messageOf(e)}`);
        return undefined;
      }));
  const cotahist = await readCotahist(fetchFn, today).catch((e: unknown) => {
    warnings.push(`B3 COTAHIST: ${messageOf(e)}`);
    return undefined;
  });

  let data: { funds: FiiFund[]; months: FiiMonth[] };
  try {
    data = fiiDataFromCvm({ ...mensal, imovel: trimestral?.imovel, imovelBefore, ativoTrimestral: trimestral?.ativoTrimestral, cotahist });
  } catch (e) {
    warnings.push(`reading: ${messageOf(e)}`);
    return { ok: false, funds: 0, months: 0, warnings };
  }
  if (data.funds.length === 0) {
    warnings.push('no fund came out of the files');
    return { ok: false, funds: 0, months: 0, warnings };
  }

  const funds = data.funds.map(({ vacancy: v, ...f }) => ({
    ...f,
    startDate: asDate(f.startDate),
    quarterEnd: asDate(f.quarterEnd),
    assetQuarterEnd: asDate(f.assetQuarterEnd),
    vacancyQuarterEnd: asDate(v?.quarterEnd ?? null),
    vacancyPct: v?.pct ?? null,
    vacancyMissing: v?.missing ?? null,
    vacancyEmptyCount: v?.emptyCount ?? null,
    vacancyEmptyPoints: v?.emptyPoints ?? null,
  }));
  try {
    // Interactive, so each piece is built only when it is sent (a list of queries would build them all at once).
    await db.$transaction(
      async (tx) => {
        await tx.fiiFund.deleteMany({});
        for (const c of chunks(funds)) await tx.fiiFund.createMany({ data: c });
        await tx.fiiMonthly.deleteMany({});
        for (const c of chunks(data.months)) await tx.fiiMonthly.createMany({ data: c });
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
  } catch (e) {
    warnings.push(`database: ${messageOf(e)}`);
    return { ok: false, funds: 0, months: 0, warnings };
  }
  return { ok: true, funds: data.funds.length, months: data.months.length, warnings, cotahist };
}

/**
 * Starts the daily check and runs it once now: refreshes only when the tables are empty (first start) or older than
 * eight days (the sector job refreshes them every week with the informe it already downloads). `schedule` is
 * node-cron's in the server; tests pass a fake.
 */
export async function startFiiData(opts: {
  schedule: (expression: string, task: () => void) => unknown;
  refresh?: () => Promise<FiiRefreshResult>;
  db?: Pick<typeof prisma, 'fiiFund'>;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<void> {
  const refresh = opts.refresh ?? (() => refreshFiiData());
  const log = opts.log ?? ((m: string) => console.log(m));
  const db = opts.db ?? prisma;
  const check = async () => {
    try {
      const stats = (await db.fiiFund.aggregate({ _count: { _all: true }, _max: { updatedAt: true } })) as { _count: { _all: number }; _max: { updatedAt: Date | null } };
      const newest = stats._max.updatedAt?.getTime() ?? 0;
      const why = stats._count._all === 0 ? 'table empty' : (opts.now ?? Date.now)() - newest > MAX_AGE_MS ? 'table older than eight days' : null;
      if (!why) return;
      const r = await refresh();
      log(`[fii-data] ${why}: ${r.ok ? `${r.funds} FIIs, ${r.months} informes` : 'kept the tables'}${r.warnings.length ? ` (${r.warnings.join('; ')})` : ''}`);
    } catch (e) {
      log(`[fii-data] could not check the tables: ${messageOf(e)}`);
    }
  };
  opts.schedule(FII_DATA_CRON, () => void check());
  await check();
}

export interface LoadedRuleData {
  fund: FiiFund | null;
  months: FiiMonth[];
  quote: { close: number; date: string } | null;
  realRate: { date: string; ratePct: number } | null;
}

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const day = (v: unknown): string | null => (v instanceof Date ? v.toISOString().slice(0, 10) : null);

function vacancyFrom(f: Record<string, unknown>): FiiVacancy | null {
  const quarterEnd = day(f.vacancyQuarterEnd);
  if (!quarterEnd) return null;
  return { quarterEnd, pct: n(f.vacancyPct), missing: VACANCY_MISSING.find((m) => m === f.vacancyMissing) ?? null, emptyCount: n(f.vacancyEmptyCount) ?? 0, emptyPoints: n(f.vacancyEmptyPoints) ?? 0 };
}

/** What the rules need for each ticker: its fund, its informes and the latest quote the app has. */
export async function loadRuleData(tickers: readonly string[], db: Pick<typeof prisma, 'fiiFund' | 'fiiMonthly' | 'assetQuote' | 'treasuryRealRate'> = prisma): Promise<Map<string, LoadedRuleData>> {
  const out = new Map<string, LoadedRuleData>();
  const list = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))];
  if (list.length === 0) return out;
  const [funds, months, quotes, realRate] = await Promise.all([
    db.fiiFund.findMany({ where: { ticker: { in: list } } }),
    db.fiiMonthly.findMany({ where: { ticker: { in: list } } }),
    Promise.all(list.map((ticker) => db.assetQuote.findFirst({ where: { ticker }, orderBy: { date: 'desc' }, select: { close: true, date: true } }))),
    loadRealRate(db),
  ]);
  list.forEach((ticker, i) => {
    const f = (funds as Array<Record<string, unknown>>).find((x) => x.ticker === ticker);
    const q = quotes[i] as { close: unknown; date: Date } | null;
    out.set(ticker, {
      fund: f
        ? {
            ticker,
            cnpj: f.cnpj as string,
            isin: f.isin as string,
            startDate: day(f.startDate),
            quarterEnd: day(f.quarterEnd),
            topPropertyRevenuePct: n(f.topPropertyRevenuePct),
            liquidityMonth: (f.liquidityMonth as string | null) ?? null,
            avgDailyLiquidity: n(f.avgDailyLiquidity),
            assetQuarterEnd: day(f.assetQuarterEnd),
            topAssetPct: n(f.topAssetPct),
            vacancy: vacancyFrom(f),
          }
        : null,
      months: (months as Array<Record<string, unknown>>)
        .filter((m) => m.ticker === ticker)
        .map((m) => ({
          ticker,
          month: m.month as string,
          netWorth: n(m.netWorth),
          holders: n(m.holders),
          navPerShare: n(m.navPerShare),
          dividendYield: n(m.dividendYield),
          equityReturn: n(m.equityReturn),
          adminFee: n(m.adminFee),
        })),
      quote: q ? { close: Number(q.close), date: day(q.date)! } : null,
      realRate,
    });
  });
  return out;
}
