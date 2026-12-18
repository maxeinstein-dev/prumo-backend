import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError } from '../../shared/errors/app-error.js';
import { CategoryName, TransactionType } from '../../shared/enums/index.js';
import { parseCsvStatement } from './parsers/csv.parser.js';
import { isCardStatementOfx } from './parsers/ofx-card.parser.js';
import { parseOfxStatement } from './parsers/ofx.parser.js';
import {
  decodeStatement,
  type CsvMapping,
  type CsvMappingRequest,
  type FileBalance,
  type ParsedRow,
  type ParseResult,
  type SkippedRow,
} from './parsers/statement.common.js';
import { effectOn } from '../dashboard/net-worth.loader.js';
import { createTransaction } from './transactions.service.js';

export type { ParsedRow, FileBalance, CsvMapping };

/** The preview lists at most this many skipped lines; `skippedCount` always has the real total. */
const MAX_LISTED_SKIPPED = 100;

export interface ImportPreviewRow extends ParsedRow {
  index: number;
  /** Already on the account (counted by occurrence). */
  duplicate: boolean;
  /** The same line (type, day, amount, description) appears more than once in this file: the user confirms them. */
  repeatedInFile: boolean;
}

export interface ImportPreview {
  rows: ImportPreviewRow[];
  total: number;
  duplicateCount: number;
  newCount: number;
  /** Rows marked `repeatedInFile` that are not already on the account (the ones the user has to confirm). */
  repeatedInFileCount: number;
  /** The balance the file prints (OFX LEDGERBAL), or null. Send it back on confirm to compare it with the account. */
  fileBalance: FileBalance | null;
  /** CSV with an unknown header: no rows; the client asks which column is which and sends the preview again with `mapping`. */
  needsMapping?: CsvMappingRequest;
  /** Lines of the file that could not be read, with the reason, so nothing disappears silently. */
  skipped: SkippedRow[];
  skippedCount: number;
}

export interface ConfirmImportResult {
  imported: number;
  skipped: number;
  ids: string[];
  /** Only when the file printed a balance: the file's against the account's on that day. */
  balanceCheck: BalanceCheck | null;
}

export interface BalanceCheck {
  fileBalance: number;
  /** 'YYYY-MM-DD' */
  asOf: string;
  /** Balance of the account at the end of that day, as the app computes it. */
  appBalance: number;
  /** app minus file, in reais (rounded to cents). */
  difference: number;
  /** True when they are within one cent. */
  matches: boolean;
}

/** Tolerance for in-memory amount comparison (half a cent). */
const AMOUNT_TOLERANCE = 0.005;

/**
 * Pure helper: day window for a parsed row, both bounds the UTC-midnight Date of the day the row is stored on.
 * Transaction.date is @db.Date (day precision) and the driver stores the UTC date part of the instant, so dedup must
 * ignore the time component that OFX/CSV parsers may include and compare that same day. A 23:59:59.999 end bound
 * would be the next day in UTC in time zones behind it, and a purchase would match a duplicate from the next day.
 */
export function getDayRange(date: Date): { start: Date; end: Date } {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  return { start: day, end: new Date(day) };
}

/**
 * Pure helper: float-safe amount comparison for unit tests and docs.
 * The DB query below uses exact Prisma.Decimal equality instead, which is
 * correct because Postgres `numeric` comparison is scale-insensitive
 * (89.9 = 89.90) and import duplicates always originate from the same
 * parser path (same JS number -> same Decimal -> same numeric value).
 */
export function amountsEqual(a: number, b: number, tolerance = AMOUNT_TOLERANCE): boolean {
  return Math.abs(a - b) <= tolerance;
}

/**
 * Parse an uploaded statement file. Selects the parser by extension.
 * @throws IMPORT_FILE_TYPE_UNSUPPORTED or IMPORT_FILE_EMPTY (400), or a CSV mapping refusal of the parser.
 */
export function parseImportBuffer(filename: string, buffer: Buffer, mapping?: CsvMapping): ParseResult {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot).toLowerCase() : '';

  if (ext !== '.ofx' && ext !== '.csv') {
    throw new CodedError(
      'IMPORT_FILE_TYPE_UNSUPPORTED',
      `Unsupported file type "${ext || filename}". Only .ofx and .csv files are accepted.`,
    );
  }

  const text = decodeStatement(buffer);
  const parsed = ext === '.ofx' ? parseOfxStatement(text) : parseCsvStatement(text, mapping);

  if (!parsed.needsMapping && parsed.rows.length === 0 && parsed.skipped.length === 0) {
    throw new CodedError('IMPORT_FILE_EMPTY', 'No readable transactions found in the file.');
  }

  return parsed;
}

/**
 * A credit card invoice (an OFX holding CCSTMTRS) sent to any account must go through the card importer: stored as raw
 * statement rows on a CREDIT account it would duplicate everything the monthly sheet already put on the card, and on a
 * checking account it would put the card purchases there and the invoice payment in as income.
 * @throws IMPORT_FILE_IS_CARD_INVOICE or IMPORT_FILE_MIXED_OFX (400) pointing to POST /transactions/import/card-ofx/preview.
 */
export function assertNotCardInvoice(_accountType: string, filename: string, buffer: Buffer): void {
  if (!filename.toLowerCase().endsWith('.ofx')) return;
  // The tag is ASCII: any single-byte reading finds it, whatever the file's encoding.
  const text = buffer.toString('latin1');
  if (!isCardStatementOfx(text)) return;
  if (/<BANKMSGSRSV1>/i.test(text)) {
    throw new CodedError(
      'IMPORT_FILE_MIXED_OFX',
      'This OFX holds both a bank statement (BANKMSGSRSV1) and a credit card statement (CCSTMTRS), so nothing was read from it: ' +
        'the card invoice goes through the invoice import (POST /transactions/import/card-ofx/preview), and the bank statement needs its own file.',
    );
  }
  throw new CodedError(
    'IMPORT_FILE_IS_CARD_INVOICE',
    'This OFX is a credit card invoice (CCSTMTRS), not a bank statement: import it on the card\'s invoice screen ' +
      '(POST /transactions/import/card-ofx/preview), which reconciles it with the transactions already on the card ' +
      'instead of duplicating them. Nothing was read from this file.',
  );
}

const dayKey = (date: Date) => date.toISOString().slice(0, 10);

/** Two rows are "the same transaction" when type, day, amount in cents and description match. */
function rowKey(type: string, date: Date, amount: number | Prisma.Decimal, description: string | null): string {
  const cents = Math.round(Number(amount) * 100);
  return `${type}|${dayKey(date)}|${cents}|${description ?? ''}`;
}

/**
 * Which rows already exist on the account, comparing by occurrence: when the file holds the same row three times and
 * the account already has two of it, the first two are duplicates and the third is new. Comparing only "does one
 * exist" would drop the second of two identical purchases (two coffees on the same day) without a word.
 * One query for the whole file. Preview and confirm both use it, so they always agree.
 */
export async function flagDuplicates(
  accountId: string,
  householdId: string,
  rows: ParsedRow[],
): Promise<boolean[]> {
  if (rows.length === 0) return [];
  let min = rows[0]!.date;
  let max = rows[0]!.date;
  for (const row of rows) {
    if (row.date < min) min = row.date;
    if (row.date > max) max = row.date;
  }

  const existing = await prisma.transaction.findMany({
    where: { householdId, accountId, date: { gte: min, lte: max }, type: { in: ['INCOME', 'EXPENSE'] } },
    select: { type: true, date: true, amount: true, description: true },
  });
  const stored = new Map<string, number>();
  for (const tx of existing) {
    const key = rowKey(tx.type, tx.date, tx.amount, tx.description);
    stored.set(key, (stored.get(key) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  return rows.map((row) => {
    const key = rowKey(row.type, row.date, row.amount, row.description);
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    return occurrence <= (stored.get(key) ?? 0);
  });
}

/**
 * Rows whose same line (type, day, amount, description) appears more than once in the file: all the copies are marked,
 * so the preview can leave them unchecked until the user confirms them (the bank sometimes sends two equal purchases
 * for real). Independent of what the account already holds (`flagDuplicates`, by occurrence).
 */
export function flagRepeatedInFile(rows: ParsedRow[]): boolean[] {
  const keys = rows.map((row) => rowKey(row.type, row.date, row.amount, row.description));
  const count = new Map<string, number>();
  for (const key of keys) count.set(key, (count.get(key) ?? 0) + 1);
  return keys.map((key) => (count.get(key) ?? 0) > 1);
}

/** Balance of the account at the end of `asOf` ('YYYY-MM-DD'): today's balance minus what was paid after that day. */
async function accountBalanceOn(accountId: string, asOf: string): Promise<number> {
  const account = await prisma.account.findUniqueOrThrow({ where: { id: accountId }, select: { totalBalance: true } });
  // Everything from the day after the file's day on. The column is a calendar day, so the bound is a whole day and
  // whatever time of day a row was saved with (local midnight is 03:00Z in São Paulo) stays on its own day.
  const nextDay = new Date(new Date(`${asOf}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000);
  const later = await prisma.transaction.findMany({
    where: {
      paid: true,
      date: { gte: nextDay },
      type: { in: ['INCOME', 'EXPENSE', 'TRANSFER'] },
      OR: [{ accountId }, { fromAccountId: accountId }, { toAccountId: accountId }],
    },
    select: { type: true, amount: true, date: true, accountId: true, fromAccountId: true, toAccountId: true, attachmentUrl: true, invoicePaymentAccountId: true, notes: true, categoryName: true, isSplit: true },
  });
  let cents = Math.round(account.totalBalance.toNumber() * 100);
  for (const tx of later) {
    cents -= effectOn(tx, accountId) ?? 0;
  }
  return cents / 100;
}

/** The file's balance against the account's on the same day: a difference of more than one cent is a mismatch. */
export async function checkFileBalance(accountId: string, fileBalance: FileBalance): Promise<BalanceCheck> {
  const appBalance = await accountBalanceOn(accountId, fileBalance.asOf);
  const differenceCents = Math.round(appBalance * 100) - Math.round(fileBalance.amount * 100);
  return {
    fileBalance: fileBalance.amount,
    asOf: fileBalance.asOf,
    appBalance,
    difference: differenceCents / 100,
    matches: Math.abs(differenceCents) <= 1,
  };
}

export async function buildImportPreview(
  accountId: string,
  householdId: string,
  parsed: ParseResult,
): Promise<ImportPreview> {
  const flags = await flagDuplicates(accountId, householdId, parsed.rows);
  const repeats = flagRepeatedInFile(parsed.rows);
  const rows: ImportPreviewRow[] = parsed.rows.map((row, index) => ({
    ...row,
    index,
    duplicate: flags[index] === true,
    repeatedInFile: repeats[index] === true,
  }));
  const duplicateCount = flags.filter(Boolean).length;
  return {
    rows,
    total: rows.length,
    duplicateCount,
    newCount: rows.length - duplicateCount,
    // Copies that are already on the account are duplicates, not something the user has to confirm.
    repeatedInFileCount: repeats.filter((repeated, index) => repeated && flags[index] !== true).length,
    fileBalance: parsed.balance ?? null,
    ...(parsed.needsMapping && { needsMapping: parsed.needsMapping }),
    skipped: parsed.skipped.slice(0, MAX_LISTED_SKIPPED),
    skippedCount: parsed.skipped.length,
  };
}

/**
 * Persist the rows that are not already on the account. Send the whole file, duplicates included: the rows already on
 * the account are found with the same rule as the preview (by occurrence), which only gives the preview's answer when
 * it sees the same list.
 *
 * A per-account advisory lock serialises confirms: two requests with the same file (a double click, or a retry after
 * the browser gave up waiting) cannot both see "not there yet" and import it twice. The lock lives in a transaction
 * that does nothing else, because createTransaction owns its own database transaction (and balance update) on another
 * connection and cannot join this one. The lock is only tried, never waited for: a waiting request would hold a pool
 * connection for the whole import ahead of it. A second confirm on the same account gets 409 right away instead.
 *
 * The rows are not atomic: if one fails, the rows before it stay saved and the error is thrown; sending the same file
 * again continues from there, because the saved rows now count as duplicates.
 */
export async function confirmImport(
  accountId: string,
  householdId: string,
  rows: ParsedRow[],
  userId?: string,
  fileBalance?: FileBalance,
): Promise<ConfirmImportResult> {
  const result = await prisma.$transaction(
    async (lock) => {
      const [{ locked }] = await lock.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${`statement-import:${accountId}`})) AS locked`;
      if (!locked) throw new CodedError('IMPORT_ALREADY_RUNNING', 'An import is already running for this account.');

      const flags = await flagDuplicates(accountId, householdId, rows);
      const ids: string[] = [];
      let skipped = 0;

      for (let index = 0; index < rows.length; index++) {
        const row = rows[index] as ParsedRow;
        if (flags[index]) {
          skipped += 1;
          continue;
        }
        const created = await createTransaction(
          {
            householdId,
            accountId,
            type: row.type === 'INCOME' ? TransactionType.INCOME : TransactionType.EXPENSE,
            categoryName: row.type === 'INCOME' ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES,
            amount: row.amount,
            description: row.description,
            date: row.date,
            paid: true,
            isSplit: false,
          },
          userId,
        );
        ids.push(created.id);
      }

      return { imported: ids.length, skipped, ids };
    },
    // The loop can run for minutes on a large file; the default 5 s would abort it midway.
    { timeout: 10 * 60 * 1000, maxWait: 30 * 1000 },
  );
  // After the import, outside the lock: the balance already holds the rows that were just saved.
  const balanceCheck = fileBalance ? await checkFileBalance(accountId, fileBalance) : null;
  return { ...result, balanceCheck };
}
