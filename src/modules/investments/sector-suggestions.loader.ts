import { prisma } from '../../shared/db/prisma.js';
import { readWorkbookSheets } from '../../shared/xlsx/workbook.js';
import { openZip, type ZipArchive } from '../../shared/xlsx/zip.js';
import {
  b3FileDate,
  cvmDataDate,
  fiiSuggestionsFromCvm,
  SOURCE_OF,
  stockIndustriesFromB3, stockSuggestionsFromB3,
  suggestionKey,
  type SectorSuggestionView,
} from './sector-suggestions.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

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

type Db = Pick<typeof prisma, 'sectorSuggestion' | 'sectorSuggestionRun' | '$transaction'>;
type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export interface RefreshResult {
  /** At least one kind was replaced. */
  ok: boolean;
  /** Rows written for each kind (0 when its source failed and the old rows stayed). */
  fii: number;
  stocks: number;
  /** Which source answered each kind, or null when none did. */
  sources: { fii: string | null; stocks: string | null };
  /** The stocks came from the backup file of the B3 (older), not from the live sheet. */
  fallback: boolean;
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

/** Carteira L19: receives the informe mensal read here, so fii-data.loader.ts does not download it again. */
export type OnInformeMensal = (year: number, zip: ZipArchive) => Promise<void>;

async function readCvm(fetchFn: FetchLike, today: string, onInformeMensal?: OnInformeMensal): Promise<Read> {
  const year = Number(today.slice(0, 4));
  // In January the file of the new year may not exist yet: the one of the year before is the latest.
  for (const y of [year, year - 1]) {
    const body = await download(fetchFn, cvmUrl(y));
    if (typeof body === 'number') {
      if (body === 404) continue;
      throw new Error(`HTTP ${body}`);
    }
    const zip = openZip(body, ZIP_LIMITS);
    // Carteira L19: the numbers of the FIIs come from the same file; a failure there never stops the sectors.
    if (onInformeMensal) await onInformeMensal(y, zip).catch(() => undefined);
    const text = (name: string): string => {
      const part = zip.read(name);
      if (!part) throw new Error(`file without ${name}`);
      return new TextDecoder('latin1').decode(part);
    };
    const geral = text(`inf_mensal_fii_geral_${y}.csv`);
    return { table: fiiSuggestionsFromCvm(geral, text(`inf_mensal_fii_ativo_passivo_${y}.csv`)), source: `CVM ${y}`, dataDate: cvmDataDate(geral), fallback: false, official: true };
  }
  throw new Error('no informe mensal for this year or the one before');
}

/** The sheet of the B3, whether the answer is the .xlsx itself (live) or a zip holding one (backup file). */
async function b3Sheet(fetchFn: FetchLike, url: string): Promise<{ table: Record<string, string>; fileDate: string | null; industries: Record<string, string> }> {
  const body = await download(fetchFn, url);
  if (typeof body === 'number') throw new Error(`HTTP ${body}`);
  const zip: ZipArchive = openZip(body, ZIP_LIMITS);
  const names = zip.names();
  let xlsx = body;
  let fileDate: string | null = null;
  if (!names.some((n) => n.toLowerCase() === 'xl/workbook.xml')) {
    const inner = names.find((n) => n.toLowerCase().endsWith('.xlsx'));
    const part = inner ? zip.read(inner) : null;
    if (!part) throw new Error('no workbook in the answer');
    xlsx = part;
    fileDate = b3FileDate(inner!);
  }
  const [sheet] = await readWorkbookSheets(xlsx);
  const table = sheet ? stockSuggestionsFromB3(sheet.grid) : {};
  if (Object.keys(table).length === 0) throw new Error('empty sheet');
  return { table, fileDate, industries: stockIndustriesFromB3(sheet!.grid) };
}

interface Read {
  table: Record<string, string>;
  /** Stocks only: the segment of each code (Graham e Gordon 01). */
  industries?: Record<string, string>;
  source: string;
  /** 'YYYY-MM-DD' of the data: latest month of the CVM, the day of the live sheet, the date of the backup file. */
  dataDate: string | null;
  fallback: boolean;
  /** The source has an official, documented API (the open data portal of the CVM); the B3 has none for this. */
  official: boolean;
}

async function readB3(fetchFn: FetchLike, warnings: string[], today: string): Promise<Read> {
  try {
    const live = await b3Sheet(fetchFn, B3_LIVE_URL);
    return { table: live.table, industries: live.industries, source: 'B3 (ao vivo)', dataDate: today, fallback: false, official: false };
  } catch (e) {
    warnings.push(`B3 ao vivo: ${messageOf(e)}; usando o arquivo de reserva`);
  }
  const backup = await b3Sheet(fetchFn, process.env.B3_SECTOR_URL || B3_BACKUP_URL);
  return { table: backup.table, industries: backup.industries, source: 'B3 (arquivo de reserva)', dataDate: backup.fileDate, fallback: true, official: false };
}

/** Replaces the rows of one kind in one transaction. */
async function replaceKind(db: Db, kind: Kind, table: Record<string, string>, industries: Record<string, string> = {}): Promise<number> {
  const data = Object.entries(table).map(([code, sector]) => ({ kind, code, sector, industry: industries[code] ?? null }));
  await db.$transaction([db.sectorSuggestion.deleteMany({ where: { kind } }), db.sectorSuggestion.createMany({ data })]);
  return data.length;
}

export async function refreshSectorSuggestions(opts: { fetch?: typeof fetch; db?: Db; today?: () => string; onInformeMensal?: OnInformeMensal } = {}): Promise<RefreshResult> {
  const fetchFn = (opts.fetch ?? fetch) as unknown as FetchLike;
  const db = opts.db ?? prisma;
  const today = (opts.today ?? (() => saoPauloToday()))();
  const fiiWarnings: string[] = [];
  const stockWarnings: string[] = [];
  const result: RefreshResult = { ok: false, fii: 0, stocks: 0, sources: { fii: null, stocks: null }, fallback: false, warnings: [] };

  const [cvm, b3] = await Promise.all([
    readCvm(fetchFn, today, opts.onInformeMensal).catch((e: unknown) => {
      fiiWarnings.push(`CVM: ${messageOf(e)}`);
      return null;
    }),
    readB3(fetchFn, stockWarnings, today).catch((e: unknown) => {
      stockWarnings.push(`B3 arquivo de reserva: ${messageOf(e)}`);
      return null;
    }),
  ]);

  const apply = async (kind: Kind, read: Read | null, warnings: string[]): Promise<number> => {
    let rows = 0;
    let ok = false;
    if (read && Object.keys(read.table).length > 0) {
      try {
        rows = await replaceKind(db, kind, read.table, read.industries);
        ok = true;
      } catch (e) {
        warnings.push(`database: ${messageOf(e)}`);
      }
    } else if (read) warnings.push('nothing came out of the file');
    try {
      await db.sectorSuggestionRun.create({
        data: {
          kind,
          ok,
          source: ok ? read!.source : null,
          fallback: ok ? read!.fallback : false,
          official: ok ? read!.official : false,
          rows,
          dataDate: ok && read!.dataDate ? new Date(`${read!.dataDate}T00:00:00Z`) : null,
          warnings: warnings.join('; '),
        },
      });
    } catch (e) {
      warnings.push(`history not written: ${messageOf(e)}`);
    }
    return ok ? rows : -1;
  };

  const fiiRows = await apply('FII', cvm, fiiWarnings);
  if (fiiRows >= 0) {
    result.fii = fiiRows;
    result.sources.fii = cvm!.source;
  }
  const stockRows = await apply('STOCK', b3, stockWarnings);
  if (stockRows >= 0) {
    result.stocks = stockRows;
    result.sources.stocks = b3!.source;
    result.fallback = b3!.fallback;
  }
  result.warnings = [...fiiWarnings, ...stockWarnings];
  result.ok = result.sources.fii !== null || result.sources.stocks !== null;
  return result;
}

/** For each kind: how many rows, when they were written, the last refresh and the last one that worked. */
export async function sectorSuggestionsStatus(db: Db = prisma) {
  const out: Record<Kind, { rows: number; updatedAt: Date | null; lastRun: unknown; lastOk: unknown }> = {} as never;
  for (const kind of KINDS) {
    const stats = (await db.sectorSuggestion.aggregate({ where: { kind }, _count: { _all: true }, _max: { updatedAt: true } })) as {
      _count: { _all: number };
      _max: { updatedAt: Date | null };
    };
    const lastRun = await db.sectorSuggestionRun.findFirst({ where: { kind }, orderBy: { ranAt: 'desc' } });
    const lastOk = await db.sectorSuggestionRun.findFirst({ where: { kind, ok: true }, orderBy: { ranAt: 'desc' } });
    out[kind] = { rows: stats._count._all, updatedAt: stats._max.updatedAt, lastRun, lastOk };
  }
  return out;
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

interface KindState {
  kind: Kind;
  stale: boolean;
  /** The last refresh that wrote this kind: where its rows came from. Null when none is recorded. */
  lastOk: { source: string | null; dataDate: Date | null } | null;
}

/**
 * Each kind and whether it must be downloaded: missing from the table, older than a week, or with no successful run
 * in the history (rows written before the history existed have no known source, so they are replaced). Stocks with no
 * segment at all were written before it was kept (Graham e Gordon 01): downloaded again too.
 */
async function kindStates(db: Db, now: number): Promise<KindState[]> {
  const out: KindState[] = [];
  for (const kind of KINDS) {
    const stats = (await db.sectorSuggestion.aggregate({ where: { kind }, _count: { _all: true, industry: true }, _max: { updatedAt: true } })) as {
      _count: { _all: number; industry: number };
      _max: { updatedAt: Date | null };
    };
    const lastOk = (await db.sectorSuggestionRun.findFirst({ where: { kind, ok: true }, orderBy: { ranAt: 'desc' } })) as KindState['lastOk'];
    const newest = stats._max.updatedAt?.getTime() ?? 0;
    const noIndustry = kind === 'STOCK' && stats._count.industry === 0;
    out.push({ kind, stale: stats._count._all === 0 || noIndustry || now - newest > MAX_AGE_MS || !lastOk, lastOk });
  }
  return out;
}

const day = (d: Date | null | undefined): string => (d ? d.toISOString().slice(0, 10) : '?');

/**
 * Starts the daily check and runs it once now. A check downloads only when a kind is missing (first start, or emptied),
 * older than a week, or without a known source; otherwise it logs where each kind came from. `schedule` is node-cron's in
 * the server; tests pass a fake.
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
  const warn = opts.log ?? ((m: string) => console.warn(m));
  const db = opts.db ?? prisma;
  const now = opts.now ?? Date.now;
  const check = async (): Promise<void> => {
    try {
      const states = await kindStates(db, now());
      const stale = states.filter((s) => s.stale).map((s) => s.kind);
      if (stale.length === 0) {
        // One line a day, so the log shows the check ran and where each kind came from.
        const of = (k: Kind) => states.find((s) => s.kind === k)!.lastOk!;
        log(`[sectors] em dia: FIIs de ${of('FII').source} (dados de ${day(of('FII').dataDate)}), ações de ${of('STOCK').source} (dados de ${day(of('STOCK').dataDate)})`);
        return;
      }
      const r = await refresh();
      log(
        `[sectors] ${stale.join(' and ')} stale: FIIs ${r.sources.fii ? `${r.fii} from ${r.sources.fii}` : 'kept'}, ` +
          `stocks ${r.sources.stocks ? `${r.stocks} from ${r.sources.stocks}` : 'kept'}${r.warnings.length ? ` (${r.warnings.join('; ')})` : ''}`,
      );
      if (r.fallback) warn('[sectors] ATENÇÃO: os setores das ações vieram do arquivo de reserva da B3 (mais antigo); a planilha ao vivo falhou. Ver sector_suggestion_runs.');
      if (!r.sources.fii || !r.sources.stocks) warn(`[sectors] ATENÇÃO: ${!r.sources.fii ? 'FIIs' : 'ações'} não atualizados; a tabela manteve os dados anteriores.`);
    } catch (e) {
      log(`[sectors] check failed: ${messageOf(e)}`);
    }
  };
  opts.schedule(SECTOR_SUGGESTIONS_CRON, check);
  await check();
}
