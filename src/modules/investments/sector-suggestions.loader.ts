import { prisma } from '../../shared/db/prisma.js';
import { readWorkbookSheets } from '../../shared/xlsx/workbook.js';
import { openZip } from '../../shared/xlsx/zip.js';
import {
  fiiSuggestionsFromCvm,
  SOURCE_OF,
  stockSuggestionsFromB3,
  suggestionKey,
  type SectorSuggestionView,
} from './sector-suggestions.js';

/**
 * Carteira L17b: keeps the table sector_suggestions filled from public data (sector-suggestions.ts says how each
 * sector is read). The server refreshes it every week and, when it starts, whenever the table is empty or older than a
 * week. A refresh replaces the whole table in one transaction, and only when both sources answered: a failing source
 * leaves the table as it was. Nothing here throws: problems come back as warnings.
 */

/** Mondays at 06:00 UTC (03:00 in Brasília): the CVM publishes the informes during the month. */
export const SECTOR_SUGGESTIONS_CRON = '0 6 * * 1';
const MAX_AGE_MS = 7 * 86_400_000;
const TIMEOUT_MS = 60_000;
const ZIP_LIMITS = { maxUncompressedBytes: 200 * 1024 * 1024, maxEntries: 50 };

const cvmUrl = (year: number): string => `https://dados.cvm.gov.br/dados/FII/DOC/INF_MENSAL/DADOS/inf_mensal_fii_${year}.zip`;
/** The file of the "Classificação setorial" page of the B3 (a zip with one .xlsx); B3_SECTOR_URL replaces it. */
const B3_URL = 'https://www.b3.com.br/data/files/57/E6/AA/A1/68C7781064456178AC094EA8/ClassifSetorial.zip';

type Db = Pick<typeof prisma, 'sectorSuggestion' | '$transaction'>;
type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface RefreshResult {
  ok: boolean;
  fii: number;
  stocks: number;
  warnings: string[];
}

async function download(fetchFn: FetchLike, url: string): Promise<Buffer | number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchFn(url, { signal: controller.signal });
    if (!response.ok) return response.status;
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function readCvm(fetchFn: FetchLike, today: string): Promise<Record<string, string>> {
  const year = Number(today.slice(0, 4));
  // In January the file of the new year may not exist yet: the one of the year before is the latest.
  for (const y of [year, year - 1]) {
    const body = await download(fetchFn, cvmUrl(y));
    if (typeof body === 'number') {
      if (body === 404) continue;
      throw new Error(`CVM answered HTTP ${body}`);
    }
    const zip = openZip(body, ZIP_LIMITS);
    const text = (name: string): string => {
      const part = zip.read(name);
      if (!part) throw new Error(`CVM file without ${name}`);
      return new TextDecoder('latin1').decode(part);
    };
    return fiiSuggestionsFromCvm(text(`inf_mensal_fii_geral_${y}.csv`), text(`inf_mensal_fii_ativo_passivo_${y}.csv`));
  }
  throw new Error('CVM has no informe mensal for this year or the one before');
}

async function readB3(fetchFn: FetchLike): Promise<Record<string, string>> {
  const body = await download(fetchFn, process.env.B3_SECTOR_URL || B3_URL);
  if (typeof body === 'number') throw new Error(`B3 answered HTTP ${body}`);
  const zip = openZip(body, ZIP_LIMITS);
  const name = zip.names().find((n) => n.toLowerCase().endsWith('.xlsx'));
  const xlsx = name ? zip.read(name) : null;
  if (!xlsx) throw new Error('B3 file without a workbook');
  const [sheet] = await readWorkbookSheets(xlsx);
  return sheet ? stockSuggestionsFromB3(sheet.grid) : {};
}

export async function refreshSectorSuggestions(opts: { fetch?: typeof fetch; db?: Db; today?: () => string } = {}): Promise<RefreshResult> {
  const fetchFn = (opts.fetch ?? fetch) as unknown as FetchLike;
  const db = opts.db ?? prisma;
  const today = (opts.today ?? (() => new Date().toISOString().slice(0, 10)))();
  const warnings: string[] = [];
  const [fii, stocks] = await Promise.all([
    readCvm(fetchFn, today).catch((e: unknown) => {
      warnings.push(`CVM: ${e instanceof Error ? e.message : 'failed'}`);
      return null;
    }),
    readB3(fetchFn).catch((e: unknown) => {
      warnings.push(`B3: ${e instanceof Error ? e.message : 'failed'}`);
      return null;
    }),
  ]);
  if (!fii || !stocks || Object.keys(fii).length === 0 || Object.keys(stocks).length === 0) {
    if (fii && stocks) warnings.push('a source came back empty');
    return { ok: false, fii: fii ? Object.keys(fii).length : 0, stocks: stocks ? Object.keys(stocks).length : 0, warnings };
  }
  const data = [
    ...Object.entries(fii).map(([code, sector]) => ({ kind: 'FII', code, sector })),
    ...Object.entries(stocks).map(([code, sector]) => ({ kind: 'STOCK', code, sector })),
  ];
  try {
    await db.$transaction([db.sectorSuggestion.deleteMany({}), db.sectorSuggestion.createMany({ data })]);
  } catch (e) {
    warnings.push(`database: ${e instanceof Error ? e.message : 'failed'}`);
    return { ok: false, fii: 0, stocks: 0, warnings };
  }
  return { ok: true, fii: Object.keys(fii).length, stocks: Object.keys(stocks).length, warnings };
}

/** The suggestion for an asset, or null (fixed income, no ticker, not in the table). */
export async function lookupSectorSuggestion(p: { ticker: string | null; assetClass: string | null }, db: Pick<typeof prisma, 'sectorSuggestion'> = prisma): Promise<SectorSuggestionView | null> {
  const key = suggestionKey(p);
  if (!key) return null;
  try {
    const row = (await db.sectorSuggestion.findUnique({ where: { kind_code: key } })) as { sector: string } | null;
    return row ? { sector: row.sector, source: SOURCE_OF[key.kind] } : null;
  } catch {
    return null; // a suggestion never breaks the detail
  }
}

/**
 * Starts the weekly job and, when the table is empty (first start, or emptied) or older than a week, refreshes it now.
 * `schedule` is node-cron's in the server; tests pass a fake.
 */
export async function startSectorSuggestions(opts: {
  schedule: (expression: string, task: () => void) => unknown;
  refresh?: () => Promise<RefreshResult>;
  db?: Db;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<void> {
  const refresh = opts.refresh ?? (() => refreshSectorSuggestions());
  const log = opts.log ?? ((m: string) => console.log(m));
  const run = async (why: string) => {
    const r = await refresh();
    log(`[sectors] ${why}: ${r.ok ? `${r.fii} FIIs, ${r.stocks} issuers` : 'kept the table'}${r.warnings.length ? ` (${r.warnings.join('; ')})` : ''}`);
  };
  opts.schedule(SECTOR_SUGGESTIONS_CRON, () => void run('weekly refresh'));
  const db = opts.db ?? prisma;
  const now = (opts.now ?? Date.now)();
  try {
    const stats = (await db.sectorSuggestion.aggregate({ _count: { _all: true }, _max: { updatedAt: true } })) as {
      _count: { _all: number };
      _max: { updatedAt: Date | null };
    };
    const newest = stats._max.updatedAt?.getTime() ?? 0;
    if (stats._count._all === 0) await run('table empty');
    else if (now - newest > MAX_AGE_MS) await run('table older than a week');
  } catch (e) {
    log(`[sectors] could not read the table: ${e instanceof Error ? e.message : 'failed'}`);
  }
}
