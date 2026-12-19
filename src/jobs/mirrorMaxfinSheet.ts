/**
 * Daily spreadsheet mirror (P28 L2), run by the prumo-ops workflow "Espelho da planilha" after the Open Finance import.
 * Writes the month of the app, in the layout of the monthly tab (modules/transactions/maxfin-export.ts), into the
 * `MMM (Prumo)` tab of the user's Google spreadsheet, rewriting it whole. Consultation only: nothing is read back.
 *
 * Months: the current one in the user's local time (Aracaju, America/Maceio), plus the previous one during the first 5 days (it may still change),
 * plus the month each card's open invoice is paid in: a tab holds the payments of its month, so a purchase made after the
 * card closed (19/12 on a card closing on the 2nd) shows in the next month's tab (JAN) right away. A month given in
 * MAXFIN_MONTH (YYYY-MM, run by hand) replaces all of them.
 *
 * Needs GOOGLE_SHEETS_SA_JSON (the service account key), MAXFIN_SHEET_ID and MAXFIN_HOUSEHOLD_ID, plus DATABASE_URL.
 * Only tabs ending in " (Prumo)" are written. Prints tab names and row counts only: no amounts, ids, keys or tokens.
 */
import 'dotenv/config';
import '../shared/config/env.js';

import { prisma } from '../shared/db/prisma.js';
import { addMonths, COMPETENCE_MONTH_RE } from '../shared/utils/competence.js';
import { effectiveClosingDay } from '../modules/accounts/closing-day.js';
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

/** A credit card of the household: what decides which invoice is open today. */
export interface SheetMirrorCard {
  closingDay: number | null;
  dueDay: number | null;
}

export interface SheetMirrorDeps {
  getToken(): Promise<string>;
  /** The household's credit cards (not read when a month is asked by hand). */
  listCards(args: { householdId: string }): Promise<SheetMirrorCard[]>;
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

/**
 * The tab month of a card purchase made today, by the invoice window of the export (credit-card-invoice-window.ts):
 * from the closing day on, the purchase is in the next invoice. The closing day of a short month is its last day.
 * A card with neither closing nor due day follows the calendar month.
 */
function openInvoiceMonth(year: number, month: number, day: number, card: SheetMirrorCard): string {
  const current = `${year}-${String(month).padStart(2, '0')}`;
  const closingDay = effectiveClosingDay(card);
  if (!closingDay) return current;
  const closesOn = Math.min(closingDay, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return day >= closesOn ? addMonths(current, 1) : current;
}

/** The months to mirror on `now`, oldest first: today's month(s) plus the months the cards' open invoices are paid in. */
export function monthsToMirror(now: Date, cards: readonly SheetMirrorCard[] = []): string[] {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const current = `${year}-${String(month).padStart(2, '0')}`;
  const months = new Set([current]);
  if (day <= PREVIOUS_MONTH_DAYS) months.add(addMonths(current, -1));
  for (const card of cards) months.add(openInvoiceMonth(year, month, day, card));
  return [...months].sort();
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
  const householdId = env.MAXFIN_HOUSEHOLD_ID!.trim();
  const months = manual ? [manual] : monthsToMirror(now, await deps.listCards({ householdId }));

  const token = await deps.getToken();
  const summary: Array<{ tabName: string; rows: number; created: boolean }> = [];
  for (const month of months) {
    const grid = await deps.loadGrid({ householdId, month });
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
        listCards: ({ householdId }) =>
          prisma.account.findMany({ where: { householdId, type: 'CREDIT' }, select: { closingDay: true, dueDay: true } }),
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
