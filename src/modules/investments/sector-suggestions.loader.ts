import { prisma } from '../../shared/db/prisma.js';
import { readWorkbookSheets } from '../../shared/xlsx/workbook.js';
import { openZip, type ZipArchive } from '../../shared/xlsx/zip.js';
import {
  fiiSuggestionsFromCvm,
  SOURCE_OF,
  stockSuggestionsFromB3,
  suggestionKey,
  type SectorSuggestionView,
} from './sector-suggestions.js';

/**
 * Carteira L17b/L17c: keeps the table sector_suggestions filled from public data (sector-suggestions.ts says how each
 * sector is read).
 *
 * Sources, a trusted one first and a backup only when it fails:
 *   FIIs   — the informe mensal of the CVM of this year; in January, before it exists, the one of the year before.
 *   stocks — the live sheet of the B3 (the "Classificação setorial" page builds it on request, always current);
 *            backup: the file the B3 published on its site (older: it is a fixed link). B3_SECTOR_URL replaces it.
 * Each kind is replaced on its own, in its own transaction, only when its source answered: a source down never stops
 * the other, and never empties the table.
 *
 * When: the server checks every day and downloads only when a kind is missing or older than a week, at boot too. A
 * day that failed is tried again the next one. Nothing here throws: problems come back as warnings.
 */

/** Every day at 06:00 UTC (03:00 in Brasília). */
export const SECTOR_SUGGESTIONS_CRON = '0 6 * * *';
const MAX_AGE_MS = 7 * 86_400_000;
const TIMEOUT_MS = 60_000;
const ZIP_LIMITS = { maxUncompressedBytes: 200 * 1024 * 1024, maxEntries: 50 };
const KINDS = ['FII', 'STOCK'] as const;
type Kind = (typeof KINDS)[number];

const cvmUrl = (year: number): string => `https://dados.cvm.gov.br/dados/FII/DOC/INF_MENSAL/DADOS/inf_mensal_fii_${year}.zip`;
/** The live sheet: the route the page of the B3 calls, with its filter ({"language":"pt-br"}) in base64. */
const B3_LIVE_URL = `https://sistemaswebb3-listados.b3.com.br/listedCompaniesProxy/CompanyCall/GetDownloadIndustryClassification/${Buffer.from(JSON.stringify({ language: 'pt-br' })).toString('base64')}`;
const B3_BACKUP_URL = 'https://www.b3.com.br/data/files/57/E6/AA/A1/68C7781064456178AC094EA8/ClassifSetorial.zip';

type Db = Pick<typeof prisma, 'sectorSuggestion' | '$transaction'>;
type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface RefreshResult {
  /** At least one kind was replaced. */
  ok: boolean;
  /** Rows written for each kind (0 when its source failed and the old rows stayed). */
  fii: number;
  stocks: number;
  /** Which source answered each kind, or null when none did. */
  sources: { fii: string | null; stocks: string | null };
  warnings: string[];
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'failed');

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

async function readCvm(fetchFn: FetchLike, today: string): Promise<{ table: Record<string, string>; source: string }> {
  const year = Number(today.slice(0, 4));
  // In January the file of the new year may not exist yet: the one of the year before is the latest.
  for (const y of [year, year - 1]) {
    const body = await download(fetchFn, cvmUrl(y));
    if (typeof body === 'number') {
      if (body === 404) continue;
      throw new Error(`HTTP ${body}`);
    }
    const zip = openZip(body, ZIP_LIMITS);
    const text = (name: string): string => {
      const part = zip.read(name);
      if (!part) throw new Error(`file without ${name}`);
      return new TextDecoder('latin1').decode(part);
    };
    return { table: fiiSuggestionsFromCvm(text(`inf_mensal_fii_geral_${y}.csv`), text(`inf_mensal_fii_ativo_passivo_${y}.csv`)), source: `CVM ${y}` };
  }
  throw new Error('no informe mensal for this year or the one before');
}

/** The sheet of the B3, whether the answer is the .xlsx itself (live) or a zip holding one (backup file). */
async function b3Sheet(fetchFn: FetchLike, url: string): Promise<Record<string, string>> {
  const body = await download(fetchFn, url);
  if (typeof body === 'number') throw new Error(`HTTP ${body}`);
  const zip: ZipArchive = openZip(body, ZIP_LIMITS);
  const names = zip.names();
  let xlsx = body;
  if (!names.some((n) => n.toLowerCase() === 'xl/workbook.xml')) {
    const inner = names.find((n) => n.toLowerCase().endsWith('.xlsx'));
    const part = inner ? zip.read(inner) : null;
    if (!part) throw new Error('no workbook in the answer');
    xlsx = part;
  }
  const [sheet] = await readWorkbookSheets(xlsx);
  const table = sheet ? stockSuggestionsFromB3(sheet.grid) : {};
  if (Object.keys(table).length === 0) throw new Error('empty sheet');
  return table;
}

async function readB3(fetchFn: FetchLike, warnings: string[]): Promise<{ table: Record<string, string>; source: string }> {
  try {
    return { table: await b3Sheet(fetchFn, B3_LIVE_URL), source: 'B3 (ao vivo)' };
  } catch (e) {
    warnings.push(`B3 ao vivo: ${messageOf(e)}; usando o arquivo de reserva`);
  }
  return { table: await b3Sheet(fetchFn, process.env.B3_SECTOR_URL || B3_BACKUP_URL), source: 'B3 (arquivo de reserva)' };
}

/** Replaces the rows of one kind in one transaction. */
async function replaceKind(db: Db, kind: Kind, table: Record<string, string>): Promise<number> {
  const data = Object.entries(table).map(([code, sector]) => ({ kind, code, sector }));
  await db.$transaction([db.sectorSuggestion.deleteMany({ where: { kind } }), db.sectorSuggestion.createMany({ data })]);
  return data.length;
}

export async function refreshSectorSuggestions(opts: { fetch?: typeof fetch; db?: Db; today?: () => string } = {}): Promise<RefreshResult> {
  const fetchFn = (opts.fetch ?? fetch) as unknown as FetchLike;
  const db = opts.db ?? prisma;
  const today = (opts.today ?? (() => new Date().toISOString().slice(0, 10)))();
  const warnings: string[] = [];
  const result: RefreshResult = { ok: false, fii: 0, stocks: 0, sources: { fii: null, stocks: null }, warnings };

  const [cvm, b3] = await Promise.all([
    readCvm(fetchFn, today).catch((e: unknown) => {
      warnings.push(`CVM: ${messageOf(e)}`);
      return null;
    }),
    readB3(fetchFn, warnings).catch((e: unknown) => {
      warnings.push(`B3 arquivo de reserva: ${messageOf(e)}`);
      return null;
    }),
  ]);

  if (cvm && Object.keys(cvm.table).length > 0) {
    try {
      result.fii = await replaceKind(db, 'FII', cvm.table);
      result.sources.fii = cvm.source;
    } catch (e) {
      warnings.push(`database (FIIs): ${messageOf(e)}`);
    }
  } else if (cvm) warnings.push('CVM: no fund came out of the file');

  if (b3) {
    try {
      result.stocks = await replaceKind(db, 'STOCK', b3.table);
      result.sources.stocks = b3.source;
    } catch (e) {
      warnings.push(`database (stocks): ${messageOf(e)}`);
    }
  }

  result.ok = result.sources.fii !== null || result.sources.stocks !== null;
  return result;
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

/** The kinds missing from the table or older than a week. */
async function staleKinds(db: Db, now: number): Promise<Kind[]> {
  const out: Kind[] = [];
  for (const kind of KINDS) {
    const stats = (await db.sectorSuggestion.aggregate({ where: { kind }, _count: { _all: true }, _max: { updatedAt: true } })) as {
      _count: { _all: number };
      _max: { updatedAt: Date | null };
    };
    const newest = stats._max.updatedAt?.getTime() ?? 0;
    if (stats._count._all === 0 || now - newest > MAX_AGE_MS) out.push(kind);
  }
  return out;
}

/**
 * Starts the daily check and runs it once now. A check downloads only when a kind is missing (first start, or emptied)
 * or older than a week. `schedule` is node-cron's in the server; tests pass a fake.
 */
export async function startSectorSuggestions(opts: {
  schedule: (expression: string, task: () => void | Promise<void>) => unknown;
  refresh?: () => Promise<RefreshResult>;
  db?: Db;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<void> {
  const refresh = opts.refresh ?? (() => refreshSectorSuggestions());
  const log = opts.log ?? ((m: string) => console.log(m));
  const db = opts.db ?? prisma;
  const now = opts.now ?? Date.now;
  const check = async (): Promise<void> => {
    try {
      const stale = await staleKinds(db, now());
      if (stale.length === 0) return;
      const r = await refresh();
      log(
        `[sectors] ${stale.join(' and ')} stale: FIIs ${r.sources.fii ? `${r.fii} from ${r.sources.fii}` : 'kept'}, ` +
          `stocks ${r.sources.stocks ? `${r.stocks} from ${r.sources.stocks}` : 'kept'}${r.warnings.length ? ` (${r.warnings.join('; ')})` : ''}`,
      );
    } catch (e) {
      log(`[sectors] check failed: ${messageOf(e)}`);
    }
  };
  opts.schedule(SECTOR_SUGGESTIONS_CRON, check);
  await check();
}
