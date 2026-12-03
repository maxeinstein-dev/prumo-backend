/**
 * Daily spreadsheet mirror (P28 L2), run by the prumo-ops workflow "Espelho da planilha" after the Open Finance import.
 * Writes the month of the app, in the layout of the monthly tab (modules/transactions/maxfin-export.ts), into the
 * `MMM (Prumo)` tab of the user's Google spreadsheet, rewriting it whole. Consultation only: nothing is read back.
 *
 * Months: the current one in the user's local time (Aracaju, America/Maceio), plus the previous one during the first 5 days (it may still change). A month
 * given in MAXFIN_MONTH (YYYY-MM, run by hand) replaces both.
 *
 * Needs GOOGLE_SHEETS_SA_JSON (the service account key), MAXFIN_SHEET_ID and MAXFIN_HOUSEHOLD_ID, plus DATABASE_URL.
 * Only tabs ending in " (Prumo)" are written. Prints tab names and row counts only: no amounts, ids, keys or tokens.
 */
import 'dotenv/config';
import '../shared/config/env.js';

import { prisma } from '../shared/db/prisma.js';
import { COMPETENCE_MONTH_RE } from '../shared/utils/competence.js';
import { loadMaxFinExport } from '../modules/transactions/maxfin-export.loader.js';
import { prismaMaxFinExportDb } from '../modules/transactions/maxfin-export.pending.js';
import { MAXFIN_MIRROR_TAB_SUFFIX } from '../modules/transactions/maxfin-export.js';
import { createGoogleAccessToken, SheetMirrorError, writeMirrorTab, type FetchLike } from '../modules/sheet-mirror/google-sheets.js';

// The user lives in Aracaju (SE): UTC-3 with no daylight saving time, whatever other regions do.
const TIME_ZONE = 'America/Maceio';
const PREVIOUS_MONTH_DAYS = 5;

export interface SheetMirrorEnv {
  GOOGLE_SHEETS_SA_JSON?: string;
  MAXFIN_SHEET_ID?: string;
  MAXFIN_HOUSEHOLD_ID?: string;
  MAXFIN_MONTH?: string;
  /** What started the run, set by the workflow: 'open-finance' (after the daily import) or 'manual'. */
  MIRROR_TRIGGER?: string;
}

const TRIGGER_LABELS: Record<string, string> = { 'open-finance': 'pelo Open Finance', manual: 'à mão' };

export interface SheetMirrorDeps {
  getToken(): Promise<string>;
  loadGrid(args: { householdId: string; month: string }): Promise<{ month: string; tabName: string; rows: string[][] }>;
  writeTab(args: { sheetId: string; tabName: string; templateTab?: string; rows: string[][]; token: string }): Promise<{ created: boolean; formattedFrom?: string | null; rows: number }>;
}

/** "Espelho do Prumo\nMês de…" -> "Espelho do Prumo · atualizado em 10/12/2026 às 10:05 · pelo Open Finance\nMês de…" (the user's local time). */
function stampTitle(rows: string[][], now: Date, trigger?: string): string[][] {
  const title = rows[0]?.[0];
  if (title === undefined) return rows;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  // Then what started the run, when the workflow says it (an unknown value adds nothing)
  const origin = trigger && Object.hasOwn(TRIGGER_LABELS, trigger.trim()) ? TRIGGER_LABELS[trigger.trim()] : undefined;
  const stamp = `atualizado em ${get('day')}/${get('month')}/${get('year')} às ${get('hour')}:${get('minute')}${origin ? ` · ${origin}` : ''}`;
  const [first, ...rest] = title.split('\n');
  return [[[`${first} · ${stamp}`, ...rest].join('\n'), ...rows[0].slice(1)], ...rows.slice(1)];
}

/** The months to mirror on `now`, oldest first. */
export function monthsToMirror(now: Date): string[] {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const year = get('year');
  const month = get('month');
  const current = `${year}-${String(month).padStart(2, '0')}`;
  if (get('day') > PREVIOUS_MONTH_DAYS) return [current];
  const previous = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
  return [previous, current];
}

export async function runSheetMirrorJob(input: {
  env: SheetMirrorEnv;
  now: Date;
  deps: SheetMirrorDeps;
}): Promise<Array<{ tabName: string; rows: number; created: boolean }>> {
  const { env, now, deps } = input;
  for (const name of ['GOOGLE_SHEETS_SA_JSON', 'MAXFIN_SHEET_ID', 'MAXFIN_HOUSEHOLD_ID'] as const) {
    if (!env[name]?.trim()) throw new SheetMirrorError(`${name} is not set`);
  }
  const manual = env.MAXFIN_MONTH?.trim();
  if (manual && !COMPETENCE_MONTH_RE.test(manual)) throw new SheetMirrorError('MAXFIN_MONTH must be YYYY-MM');
  const months = manual ? [manual] : monthsToMirror(now);

  const token = await deps.getToken();
  const summary: Array<{ tabName: string; rows: number; created: boolean }> = [];
  for (const month of months) {
    const grid = await deps.loadGrid({ householdId: env.MAXFIN_HOUSEHOLD_ID!.trim(), month });
    if (!grid.tabName.endsWith(MAXFIN_MIRROR_TAB_SUFFIX)) {
      throw new SheetMirrorError(`Refused to write "${grid.tabName}": only tabs named "MMM (Prumo)" are written`);
    }
    // The user's tab of the same month (DEZ for DEZ (Prumo)) lends its formatting; it is never written.
    const templateTab = grid.tabName.slice(0, -MAXFIN_MIRROR_TAB_SUFFIX.length);
    const result = await deps.writeTab({ sheetId: env.MAXFIN_SHEET_ID!.trim(), tabName: grid.tabName, templateTab, rows: stampTitle(grid.rows, now, env.MIRROR_TRIGGER), token });
    const notes = [result.created ? 'new tab' : '', result.formattedFrom ? `formatted from ${result.formattedFrom}` : ''].filter(Boolean);
    console.log(`[SheetMirrorJob] ${grid.tabName}: ${result.rows} rows${notes.length ? ` (${notes.join(', ')})` : ''}`);
    summary.push({ tabName: grid.tabName, rows: result.rows, created: result.created });
  }
  return summary;
}

async function main() {
  let code = 0;
  try {
    const env = process.env as SheetMirrorEnv;
    const fetcher = globalThis.fetch as unknown as FetchLike;
    await runSheetMirrorJob({
      env,
      now: new Date(),
      deps: {
        getToken: () => createGoogleAccessToken({ serviceAccountJson: env.GOOGLE_SHEETS_SA_JSON ?? '', fetch: fetcher, now: new Date() }),
        loadGrid: (args) => loadMaxFinExport(prismaMaxFinExportDb(), args),
        writeTab: (args) => writeMirrorTab({ ...args, fetch: fetcher }),
      },
    });
  } catch (error) {
    console.error('[SheetMirrorJob] ❌', error instanceof Error ? error.message : 'Unknown error');
    code = 1;
  } finally {
    await prisma.$disconnect();
  }
  process.exit(code);
}

const isMainModule = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMainModule || process.argv[1]?.includes('mirrorMaxfinSheet')) {
  main();
}
