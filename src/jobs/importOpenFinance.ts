/**
 * Daily Open Finance import (P25 L2c), run by the prumo-ops workflow "Open Finance" after Meu Pluggy's daily update.
 * Imports every household with a linked account (modules/open-finance/open-finance.import.ts), one after the other,
 * with ONE Pluggy client for the whole run (the keys are traded for an API key once). A blocked bank (expired
 * authorization) or a failing household does not stop the others; the run fails at the end so the workflow opens its
 * issue (the e-mail), saying which connection to renew. Never prints the keys.
 *
 * After each household's import, the fixed income values Pluggy reads at the broker become the anchors of the matching
 * positions (open-finance.fixed-income.ts, P29 "Renda fixa pelo Pluggy"). That step only warns when it fails: it never
 * fails the run, and the report carries counts only (no value, no name).
 */
import 'dotenv/config';
import '../shared/config/env.js';

import { prisma } from '../shared/db/prisma.js';
import { importOpenFinance, type ImportDb, type ImportResult } from '../modules/open-finance/open-finance.import.js';
import { ymd } from '../modules/open-finance/open-finance.analyze.js';
import { syncFixedIncomeAnchors, type FixedIncomeDb, type FixedIncomeSyncResult } from '../modules/open-finance/open-finance.fixed-income.js';
import { autoConfirmYieldsQuietly } from '../modules/captures/capture-yield.js';
import { createPluggyClient } from '../modules/open-finance/pluggy.client.js';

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
  /** Fixed income anchors from Pluggy; `warnings.error` counts a household whose sync threw. */
  fixedIncome: Omit<FixedIncomeSyncResult, 'warnings'> & { warnings: Record<string, number> };
}

/** The report line of the import: counts only (no value, no name). */
export function importLine(s: JobSummary): string {
  return (
    `[OpenFinanceJob] households: ${s.households}, references: ${s.refs}, drafts: ${s.drafts}, ` +
    `transfer drafts: ${s.transferDrafts}, yield drafts: ${s.yieldDrafts}, card drafts: ${s.cardDrafts}, card references: ${s.cardRefs}, ` +
    `card merged into notifications: ${s.cardMerged}, account merged into notifications: ${s.accountMerged}`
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

interface JobDb {
  openFinanceLink: { findMany(args: unknown): Promise<Array<{ householdId: string }>> };
}

export async function runOpenFinanceJob(input: {
  db: JobDb;
  runImport: (args: { householdId: string }) => Promise<ImportResult>;
  runFixedIncome?: (args: { householdId: string }) => Promise<FixedIncomeSyncResult>;
}): Promise<JobSummary> {
  const households = (
    await input.db.openFinanceLink.findMany({
      where: { pluggyAccountId: { not: null }, accountId: { not: null } },
      distinct: ['householdId'],
      select: { householdId: true },
    })
  ).map((row) => row.householdId);

  const summary: JobSummary = {
    households: households.length, refs: 0, drafts: 0, transferDrafts: 0, yieldDrafts: 0, blocked: [], cardDrafts: 0, cardRefs: 0, cardMerged: 0, accountMerged: 0,
    fixedIncome: { accounts: 0, positions: 0, written: 0, unchanged: 0, warnings: {} },
  };
  const fi = summary.fixedIncome;
  const warn = (reason: string, n: number) => {
    if (n > 0) fi.warnings[reason] = (fi.warnings[reason] ?? 0) + n;
  };
  const problems: string[] = [];
  for (const householdId of households) {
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
      runImport: async ({ householdId }) => {
        const imported = await importOpenFinance({ householdId, db: prisma as unknown as ImportDb, client });
        await autoConfirmYieldsQuietly(householdId); // the yield drafts just made confirm themselves (Rendimentos)
        return imported;
      },
      runFixedIncome: ({ householdId }) =>
        syncFixedIncomeAnchors({ householdId, db: prisma as unknown as FixedIncomeDb, client, today: ymd(new Date()) }),
    });
    console.log(importLine(summary));
    console.log(fixedIncomeLine(summary.fixedIncome));
  } catch (error) {
    if (error instanceof OpenFinanceJobError && error.summary) console.log(fixedIncomeLine(error.summary.fixedIncome));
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
