/**
 * Open Finance import (P25 L2c), run by the prumo-ops workflow "Open Finance" every 3 hours (P50 08; it was daily).
 * Imports every household with a linked account (modules/open-finance/open-finance.import.ts), one after the other,
 * with ONE Pluggy client for the whole run (the keys are traded for an API key once). A blocked bank (expired
 * authorization) or a failing household does not stop the others; the run fails at the end so the workflow opens its
 * issue (the e-mail), saying which connection to renew. Never prints the keys.
 *
 * After each household's import, the fixed income values Pluggy reads at the broker become the anchors of the matching
 * positions (open-finance.fixed-income.ts, P29 "Renda fixa pelo Pluggy"). That step only warns when it fails: it never
 * fails the run, and the report carries counts only (no value, no name).
 *
 * P50 08: before importing a household, the job reads the state of each of its connections (one call each). When every
 * connection still has the bank data of the last clean import (same `lastUpdatedAt` at Pluggy, no error kept on a link,
 * not blocked) and that import is less than a day old, the household is skipped: no accounts, transactions, bills,
 * cards or fixed income are listed. The whole household is read or skipped together, because a move between two linked
 * accounts of different banks needs both sides. A connection with no date is always read. The import by hand
 * (POST /open-finance/import) never skips. One line per connection says its status and the time of the bank data, to
 * measure how often the bank really updates.
 */
import 'dotenv/config';
import '../shared/config/env.js';

import { prisma } from '../shared/db/prisma.js';
import { importOpenFinance, type ImportDb, type ImportResult } from '../modules/open-finance/open-finance.import.js';
import { ymd } from '../modules/open-finance/open-finance.analyze.js';
import { syncFixedIncomeAnchors, type FixedIncomeDb, type FixedIncomeSyncResult } from '../modules/open-finance/open-finance.fixed-income.js';
import { autoConfirmYieldsQuietly } from '../modules/captures/capture-yield.js';
import { blockedText } from '../modules/open-finance/open-finance.analyze.js';
import { createPluggyClient, type PluggyItem } from '../modules/open-finance/pluggy.client.js';

/** A household is read at least this often, even when the bank date does not move (what the daily run guaranteed). */
const FULL_READ_EVERY_MS = 24 * 60 * 60 * 1000;

export class OpenFinanceJobError extends Error {
  /** What the run did anyway (the report still prints the fixed income counts). */
  readonly summary?: JobSummary;

  constructor(problems: string[], summary?: JobSummary) {
    super(`Open Finance import had ${problems.length} problem(s): ${problems.join(' | ')}`);
    this.name = 'OpenFinanceJobError';
    this.summary = summary;
  }
}

export interface JobSummary {
  households: number;
  refs: number;
  drafts: number;
  transferDrafts: number;
  yieldDrafts: number;
  blocked: ImportResult['blocked'];
  /** P50 02: card purchases drafted, and card purchases Prumo had that got the reference. */
  cardDrafts: number;
  cardRefs: number;
  /** P50 04: card purchases whose notification, waiting in the box, took the bank data. */
  cardMerged: number;
  /** P50 05: Pix of a bank account whose notification, waiting in the box, took the bank data. */
  accountMerged: number;
  /** P50 15: card lines the bank listed, not posted yet (open bill) and posted. */
  cardPending: number;
  cardPosted: number;
  /** P50 08: connections not listed because their bank data did not change since the last clean import. */
  skipped: number;
  /** P50 08: the state of each connection read before importing (empty when the job does not read it). */
  connections: ConnectionState[];
  /** Fixed income anchors from Pluggy; `warnings.error` counts a household whose sync threw. */
  fixedIncome: Omit<FixedIncomeSyncResult, 'warnings'> & { warnings: Record<string, number> };
}

export interface ConnectionState {
  itemId: string;
  executionStatus: string | null;
  /** When the bank data was last updated at Pluggy (ISO), or null when unknown. */
  bankUpdatedAt: string | null;
  /** false = skipped (bank data unchanged). */
  read: boolean;
}

/** The report line of the import: counts only (no value, no name). */
export function importLine(s: JobSummary): string {
  const newLines = s.refs + s.drafts + s.transferDrafts + s.yieldDrafts + s.cardDrafts + s.cardRefs + s.cardMerged + s.accountMerged;
  return (
    `[OpenFinanceJob] households: ${s.households}, references: ${s.refs}, drafts: ${s.drafts}, ` +
    `transfer drafts: ${s.transferDrafts}, yield drafts: ${s.yieldDrafts}, card drafts: ${s.cardDrafts}, card references: ${s.cardRefs}, ` +
    `card merged into notifications: ${s.cardMerged}, account merged into notifications: ${s.accountMerged}, ` +
    `card lines pending: ${s.cardPending}, card lines posted: ${s.cardPosted}, ` +
    `skipped (bank data unchanged): ${s.skipped}, new lines: ${newLines}`
  );
}

/** P50 08: one line per connection (short id, status, time of the bank data): how often the bank really updates. */
export function connectionLine(c: ConnectionState): string {
  return (
    `[OpenFinanceJob] connection ${c.itemId.slice(0, 8)}: execution ${c.executionStatus ?? 'unknown'}, ` +
    `bank data of ${c.bankUpdatedAt ?? 'unknown'}, ${c.read ? 'read' : 'skipped'}`
  );
}

/** The report line of the fixed income step: counts only. */
export function fixedIncomeLine(fi: JobSummary['fixedIncome']): string {
  const reasons = Object.entries(fi.warnings).filter(([, n]) => n > 0);
  const total = reasons.reduce((s, [, n]) => s + n, 0);
  const detail = reasons.length > 0 ? ` (${reasons.map(([r, n]) => `${r}: ${n}`).join(', ')})` : '';
  return (
    `[OpenFinanceJob] fixed income from Pluggy: accounts: ${fi.accounts}, positions: ${fi.positions}, ` +
    `anchors written: ${fi.written}, unchanged: ${fi.unchanged}, warnings: ${total}${detail}`
  );
}

interface JobLinkRow {
  householdId: string;
  pluggyItemId?: string;
  bankUpdatedAt?: Date | null;
  lastSyncAt?: Date | null;
  lastError?: string | null;
}

interface JobDb {
  openFinanceLink: { findMany(args: unknown): Promise<JobLinkRow[]> };
}

/**
 * P50 08: whether a household can be skipped: every connection still has the bank data of the last clean import, which
 * is less than a day old. Reads the state of each connection (pushed to `connections`); any doubt means read.
 */
async function unchanged(
  rows: JobLinkRow[],
  readItem: (itemId: string) => Promise<PluggyItem>,
  now: Date,
  connections: ConnectionState[],
): Promise<boolean> {
  let skip = true;
  const states: ConnectionState[] = [];
  for (const itemId of [...new Set(rows.map((r) => r.pluggyItemId))]) {
    if (!itemId) {
      skip = false;
      continue;
    }
    let item: PluggyItem | null = null;
    try {
      item = await readItem(itemId);
    } catch {
      // The import reads it again and reports the problem.
    }
    const at = item?.lastUpdatedAt ? Date.parse(item.lastUpdatedAt) : NaN;
    states.push({ itemId, executionStatus: item?.executionStatus ?? null, bankUpdatedAt: Number.isNaN(at) ? null : new Date(at).toISOString(), read: true });
    const same =
      !!item &&
      !Number.isNaN(at) &&
      !blockedText(item.status, item.executionStatus) &&
      rows
        .filter((r) => r.pluggyItemId === itemId)
        .every((r) => !r.lastError && r.bankUpdatedAt?.getTime() === at && !!r.lastSyncAt && now.getTime() - r.lastSyncAt.getTime() < FULL_READ_EVERY_MS);
    if (!same) skip = false;
  }
  for (const state of states) connections.push({ ...state, read: !skip });
  return skip;
}

export async function runOpenFinanceJob(input: {
  db: JobDb;
  runImport: (args: { householdId: string }) => Promise<ImportResult>;
  runFixedIncome?: (args: { householdId: string }) => Promise<FixedIncomeSyncResult>;
  /** P50 08: reads the state of a connection (one call, no listing); without it every household is read. */
  readItem?: (itemId: string) => Promise<PluggyItem>;
  now?: Date;
}): Promise<JobSummary> {
  const now = input.now ?? new Date();
  const rows = await input.db.openFinanceLink.findMany({
    where: { pluggyAccountId: { not: null }, accountId: { not: null } },
    select: { householdId: true, pluggyItemId: true, bankUpdatedAt: true, lastSyncAt: true, lastError: true },
    orderBy: { createdAt: 'asc' },
  });
  const households = [...new Set(rows.map((row) => row.householdId))];

  const summary: JobSummary = {
    households: households.length, refs: 0, drafts: 0, transferDrafts: 0, yieldDrafts: 0, blocked: [], cardDrafts: 0, cardRefs: 0, cardMerged: 0, accountMerged: 0, cardPending: 0, cardPosted: 0,
    skipped: 0, connections: [],
    fixedIncome: { accounts: 0, positions: 0, written: 0, unchanged: 0, warnings: {} },
  };
  const fi = summary.fixedIncome;
  const warn = (reason: string, n: number) => {
    if (n > 0) fi.warnings[reason] = (fi.warnings[reason] ?? 0) + n;
  };
  const problems: string[] = [];
  for (const householdId of households) {
    if (input.readItem) {
      const mine = rows.filter((r) => r.householdId === householdId);
      if (await unchanged(mine, input.readItem, now, summary.connections)) {
        summary.skipped += new Set(mine.map((r) => r.pluggyItemId)).size;
        continue;
      }
    }
    try {
      const result = await input.runImport({ householdId });
      summary.refs += result.refs;
      summary.drafts += result.drafts;
      summary.transferDrafts += result.transferDrafts;
      summary.yieldDrafts += result.yieldDrafts;
      summary.blocked.push(...result.blocked);
      for (const b of result.blocked) problems.push(`connection ${b.itemId.slice(0, 8)}: ${b.reason}`);
      summary.cardDrafts += result.cardDrafts ?? 0;
      summary.cardRefs += result.cardRefs ?? 0;
      summary.cardMerged += result.cardMerged ?? 0;
      summary.accountMerged += result.accountMerged ?? 0;
      summary.cardPending += result.cardPending ?? 0;
      summary.cardPosted += result.cardPosted ?? 0;
      for (const f of result.cardFailed ?? []) problems.push(`card of connection ${f.itemId.slice(0, 8)}: ${f.reason}`);
    } catch (error) {
      problems.push(`household ${householdId.slice(0, 8)}: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    if (input.runFixedIncome) {
      try {
        const r = await input.runFixedIncome({ householdId });
        fi.accounts += r.accounts;
        fi.positions += r.positions;
        fi.written += r.written;
        fi.unchanged += r.unchanged;
        for (const [reason, n] of Object.entries(r.warnings)) warn(reason, n ?? 0);
      } catch {
        warn('error', 1);
      }
    }
  }
  if (problems.length > 0) throw new OpenFinanceJobError(problems, summary);
  return summary;
}

async function main() {
  let code = 0;
  try {
    const client = createPluggyClient({ clientId: process.env.PLUGGY_CLIENT_ID, clientSecret: process.env.PLUGGY_CLIENT_SECRET });
    const summary = await runOpenFinanceJob({
      db: prisma as unknown as JobDb,
      readItem: (itemId) => client.getItem(itemId),
      runImport: async ({ householdId }) => {
        const imported = await importOpenFinance({ householdId, db: prisma as unknown as ImportDb, client });
        await autoConfirmYieldsQuietly(householdId); // the yield drafts just made confirm themselves (Rendimentos)
        return imported;
      },
      runFixedIncome: ({ householdId }) =>
        syncFixedIncomeAnchors({ householdId, db: prisma as unknown as FixedIncomeDb, client, today: ymd(new Date()) }),
    });
    for (const c of summary.connections) console.log(connectionLine(c));
    console.log(importLine(summary));
    console.log(fixedIncomeLine(summary.fixedIncome));
  } catch (error) {
    if (error instanceof OpenFinanceJobError && error.summary) {
      for (const c of error.summary.connections) console.log(connectionLine(c));
      console.log(fixedIncomeLine(error.summary.fixedIncome));
    }
    console.error('[OpenFinanceJob] ❌', error instanceof Error ? error.message : 'Unknown error');
    code = 1;
  } finally {
    await prisma.$disconnect();
  }
  process.exit(code);
}

const isMainModule = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMainModule || process.argv[1]?.includes('importOpenFinance')) {
  main();
}
