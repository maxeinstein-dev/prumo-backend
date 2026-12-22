/**
 * Card invoice OFX importer (phase 3 of the MaxFin importer): preview and confirm.
 *
 * The preview parses the invoice, loads what the card already stores (the month's sheet rows, stored future
 * installments, rows the generic importer stored, refs already recorded) and returns the reconciliation proposals
 * of ofx-reconcile.ts. The confirm never trusts the client's ids: it validates the echoed lines against their own
 * content, recomputes the reconciliation on fresh data and applies only the selected groups that still exist,
 * recording every OFX ref it uses in transaction_external_refs so a re-import shows everything reconciled.
 */
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';
import { originNote, parseOriginNote } from './installment-invoice-check.js';
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import { AccountType, CategoryName, CategoryType, TransactionType, getCategoriesByType } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryId } from '../../shared/utils/categoryHelpers.js';
import { assertNoNul } from '../../shared/utils/no-nul.js';
import { decimalFromCents } from '../people/people.common.js';
import { clampText } from './parsers/maxfin.parser.js';
import type { MaxFinMonth } from './parsers/maxfin.types.js';
import {
  cardOfxContentKey,
  cardOfxLineType,
  cardOfxRef,
  classifyCardOfxLine,
  fitidToken,
  installmentFromMemo,
  looksLikeUnconfirmedInstallment,
  merchantFromMemo,
  parseCardOfx,
  type CardOfxStatementLine,
} from './parsers/ofx-card.parser.js';
import {
  addMonths,
  firstDayOfMonth,
  invoicePaymentWhere,
  isFutureDraftRef,
  monthKey,
  normalizeLabel,
  parseLocalDateString,
  storedDateString,
  suggestCategory,
  type CategorySuggestion,
  type CustomCategoryRef,
} from './maxfin-import.helpers.js';
import {
  buildCategoryResolver,
  isUniqueViolation,
  loadCustomCategories,
  suggestionToDto,
  type AuthorizeHousehold,
} from './maxfin-import.service.js';
import type { MaxFinCategoryMapEntry, MaxFinCategoryMapInput } from './maxfin-import.types.js';
import { computeClosing } from './card-ofx-closing.js';
import { buildCardOfxCheck, isExactPair, uncheckCorrections } from './card-ofx-check.js';
import { isCaptureFutureRef } from '../captures/capture-installments.js';
import { installmentDates } from './installment-rule.js';
import { withoutPaymentMarkerWhere } from './invoice-payment-link.js';
import { followLastAmountInTx } from '../recurring-transactions/recurring-follow.js';
import {
  NOTIF_DAYS_LINE_AFTER,
  NOTIF_DAYS_LINE_BEFORE,
  NOTIF_REF_PREFIX,
  RECURRENCE_DAYS_LINE_AFTER,
  RECURRENCE_DAYS_LINE_BEFORE,
  parseGroupId,
  reconcileCardOfx,
  toCents,
  REFUND_LOOKBACK_DAYS,
  type ReconcileProposal,
  type RecurrenceOccurrence,
  type ReconcileResult,
  type StoredCardRow,
} from './ofx-reconcile.js';
import {
  createTransaction,
  deleteTransaction,
  payCreditCardInvoice,
  undoCreditCardPayment,
  updateTransaction,
} from './transactions.service.js';
import type {
  CardOfxConfirmLine,
  CardOfxConfirmRequest,
  CardOfxConfirmResponse,
  CardOfxLine,
  CardOfxOptionsInput,
  CardOfxPayment,
  CardOfxCheck,
  CardOfxCheckMissing,
  CardOfxPreviewResponse,
  CardOfxProposal,
  CardOfxTransactionRef,
} from './card-ofx-import.types.js';
import { MAX_REFUND_CANDIDATES, originRef, refundCandidates, refundOrigin } from '../captures/capture-refund-origin.js';
import { REFUND_PURCHASE_SELECT, refundPurchasesOf, type RefundPurchaseDb } from '../captures/refund-purchases.js';
import { assertRefundFitsInTx } from './refund-link.js';

/** Lines one invoice may hold (the confirm accepts as many). */
export const MAX_CARD_OFX_LINES = 1000;
/** BALAMT and the lines may differ by the bank's rounding; beyond this the preview says so. */
const BALANCE_WARNING_CENTS = 5;
const MAX_DESCRIPTION = 255;
const MAX_NOTES = 1000;
/** Bounds of the category-history lookup (merchants in one OR, rows read). */
const MAX_HISTORY_MERCHANTS = 200;
const MAX_HISTORY_ROWS = 2000;

// ---------------------------------------------------------------------------
// Card account and invoice month
// ---------------------------------------------------------------------------

export interface ResolvedCardAccount {
  id: string;
  name: string;
  type: AccountType;
  householdId: string;
  dueDay: number | null;
  closingDay: number | null;
}

/**
 * Load the card, authorize its household (the routes pass requireEditor) and only then check that it is a credit
 * card, so a caller outside the household learns nothing about the account.
 * @throws NotFoundError (404) when the account does not exist or is inactive; ACCOUNT_NOT_CREDIT_CARD (400) when it is not
 * a credit card.
 */
export async function resolveCardAccount(accountId: string, authorize?: AuthorizeHousehold): Promise<ResolvedCardAccount> {
  const account = await prisma.account.findFirst({
    where: { id: accountId, isActive: true },
    select: { id: true, name: true, type: true, householdId: true, dueDay: true, closingDay: true },
  });
  if (!account) throw new NotFoundError('Account');
  if (authorize) await authorize(account.householdId);
  if (account.type !== AccountType.CREDIT) {
    throw new CodedError('ACCOUNT_NOT_CREDIT_CARD', `Account "${account.name}" is not a credit card: the card invoice import needs a CREDIT account.`);
  }
  return {
    id: account.id,
    name: account.name,
    type: account.type as AccountType,
    householdId: account.householdId,
    dueDay: account.dueDay ?? null,
    // Explicit closing day, or due day - 7 when the card has none
    closingDay: effectiveClosingDay(account),
  };
}

/**
 * Invoice month = due month. The statement closes on DTEND; it is due in the same month when the card's due day
 * comes after its closing day (DTEND's day when the card has none), otherwise in the next month. Without a due
 * day the closing month is used (`guessed`).
 */
export function invoiceMonthFromStatement(
  closing: string,
  card: Pick<ResolvedCardAccount, 'dueDay' | 'closingDay'>,
): { month: MaxFinMonth; guessed: boolean } {
  const closingMonth: MaxFinMonth = { year: Number(closing.slice(0, 4)), month: Number(closing.slice(5, 7)) };
  if (card.dueDay == null) return { month: closingMonth, guessed: true };
  const closingDay = card.closingDay ?? Number(closing.slice(8, 10));
  return { month: card.dueDay > closingDay ? closingMonth : addMonths(closingMonth, 1), guessed: false };
}

// ---------------------------------------------------------------------------
// Small pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** True for the sourceRef of a future installment generated from an OFX line (`<line ref>:f<i>`). */
export function isOfxFutureRef(sourceRef: string | null | undefined): boolean {
  return !!sourceRef && /^ofx:[^:]+:[0-9a-f]{8}:f\d+$/.test(sourceRef);
}

/** "R$ 1.234,56" (negative values keep their sign). */
export function formatBRL(amount: number): string {
  const cents = toCents(amount);
  const abs = Math.abs(cents);
  const integer = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cents < 0 ? '-' : ''}R$ ${integer},${String(abs % 100).padStart(2, '0')}`;
}

/** A date-only bound for @db.Date columns (stored as UTC midnight): the day itself, whatever the server's time zone. */
function utcDay(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

function shiftUtcDay(day: Date, days: number): Date {
  const shifted = new Date(day);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted;
}

function formatDay(date: string): string {
  return `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
}

/** Existing notes + " · " + the appended text, cut to the 1000 characters a transaction holds. */
export function joinNotes(existing: string | null, append: string | null): string | null {
  if (!append) return existing;
  const base = existing?.trim();
  return clampText(base ? `${base} · ${append}` : append, MAX_NOTES);
}

/** The memo of installment `number` of the plan ("Loja - Parcela 3/10" -> "Loja - Parcela 4/10"). */
export function futureInstallmentMemo(memo: string, number: number, total: number): string {
  const pattern = /(parcela\s+)\d{1,3}(\s*\/\s*)\d{1,3}/i;
  if (!pattern.test(memo)) return `${merchantFromMemo(memo)} - Parcela ${number}/${total}`;
  return memo.replace(pattern, (_whole, before: string, slash: string) => `${before}${number}${slash}${total}`);
}

/** Plan id of the installments created from an OFX purchase. */
export function ofxPlanId(fitid: string): string {
  return `ofx:${fitidToken(fitid)}`;
}

/** Category-map key of a merchant (the monthly sheet's normalization: accents, case and spaces ignored). */
function mapKey(type: 'INCOME' | 'EXPENSE', key: string): string {
  return `${type}|${normalizeLabel(key)}`;
}

/** Merchant of a stored description for the category history: bank suffixes and the sheet's "N/M +K" dropped. */
function merchantKey(description: string): string {
  const withoutSheetInstallment = description.replace(/\s+\d{1,2}\s*\/\s*\d{1,2}(\s*\+\s*\d{1,2})?\s*$/, '');
  return normalizeLabel(merchantFromMemo(withoutSheetInstallment));
}

/** Net of lines in cents: purchases count up, credits (refunds, discounts) down. */
function netCents(lines: Array<{ type: 'INCOME' | 'EXPENSE'; amount: number }>): number {
  return lines.reduce((total, l) => total + (l.type === 'EXPENSE' ? toCents(l.amount) : -toCents(l.amount)), 0);
}

// ---------------------------------------------------------------------------
// Loading what the card stores
// ---------------------------------------------------------------------------

export const CARD_ROW_SELECT = {
  id: true,
  description: true,
  amount: true,
  type: true,
  date: true,
  sourceRef: true,
  notes: true,
  paid: true,
  installmentId: true,
  installmentNumber: true,
  totalInstallments: true,
  categoryName: true,
  isSplit: true,
  recurringTransactionId: true,
  attachmentUrl: true,
  invoicePaymentAccountId: true,
} as const;

interface CardRowRecord {
  id: string;
  description: string | null;
  amount: { toNumber(): number };
  type: string;
  date: Date;
  sourceRef: string | null;
  notes: string | null;
  paid: boolean;
  installmentId: string | null;
  installmentNumber: number | null;
  totalInstallments: number | null;
  categoryName?: string | null;
  isSplit?: boolean | null;
  recurringTransactionId?: string | null;
  attachmentUrl?: string | null;
  invoicePaymentAccountId?: string | null;
}

function toStoredRow(t: CardRowRecord): StoredCardRow | null {
  if (t.type !== TransactionType.INCOME && t.type !== TransactionType.EXPENSE) return null;
  return {
    id: t.id,
    description: t.description ?? '',
    amount: t.amount.toNumber(),
    type: t.type as 'INCOME' | 'EXPENSE',
    date: storedDateString(t.date),
    sourceRef: t.sourceRef,
    notes: t.notes,
    paid: t.paid,
    installmentId: t.installmentId,
    installmentNumber: t.installmentNumber,
    totalInstallments: t.totalInstallments,
    categoryName: t.categoryName ?? null,
    // Shares and settlements are added by markMergeBlocked.
    mergeBlocked: !!t.isSplit || !!t.recurringTransactionId || !!t.attachmentUrl || !!t.invoicePaymentAccountId,
    updateBlock: t.isSplit
      ? { kind: 'split', people: [] }
      : t.recurringTransactionId
        ? { kind: 'recurrence', people: [] }
        : t.installmentId || t.totalInstallments
          ? { kind: 'installment', people: [] }
          : null,
  };
}

/** Rows split with people (shares) or holding a settlement: their amount is not for an import to change. Adds the names for the warning. */
export async function markUpdateBlocked(rows: StoredCardRow[]): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.id);
  const [shares, settlements] = await Promise.all([
    prisma.transactionShare.findMany({ where: { transactionId: { in: ids } }, select: { transactionId: true, personId: true } }),
    prisma.settlement.findMany({ where: { transactionId: { in: ids } }, select: { transactionId: true } }),
  ]);
  const personIds = Array.from(new Set(shares.map((r) => (r as { personId?: string }).personId).filter((id): id is string => !!id)));
  const people = personIds.length > 0 ? await prisma.person.findMany({ where: { id: { in: personIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const namesByRow = new Map<string, string[]>();
  for (const share of shares as Array<{ transactionId: string; personId?: string }>) {
    const list = namesByRow.get(share.transactionId) ?? [];
    const name = share.personId ? nameOf.get(share.personId) : undefined;
    if (name && !list.includes(name)) list.push(name);
    namesByRow.set(share.transactionId, list);
  }
  const settled = new Set(settlements.map((r) => r.transactionId).filter((id): id is string => !!id));
  for (const row of rows) {
    if (namesByRow.has(row.id) || settled.has(row.id)) {
      row.mergeBlocked = true;
      row.updateBlock = { kind: 'split', people: namesByRow.get(row.id) ?? [] };
    } else if (row.updateBlock?.kind === 'split') {
      row.updateBlock = { kind: 'split', people: [] };
    }
  }
}

/** Why "update the amount" is not offered, as the end of a sentence: "é dividido com Fulana; ajuste pelo Extrato". */
export function updateBlockText(block: { kind: 'split' | 'installment' | 'recurrence'; people: string[] }): string {
  switch (block.kind) {
    case 'split':
      return block.people.length > 0 ? `é dividido com ${block.people.join(', ')}; ajuste pelo Extrato` : 'é dividido; ajuste pelo Extrato';
    case 'installment':
      return 'é parcela; ajuste pelo Extrato';
    default:
      return 'vem de recorrência; ajuste pelo Extrato';
  }
}

/** Rows with shares of other people or a settlement are never merged (deleting one would lose that link). */
export async function markMergeBlocked(rows: StoredCardRow[]): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.id);
  const [shares, settlements] = await Promise.all([
    prisma.transactionShare.findMany({ where: { transactionId: { in: ids } }, select: { transactionId: true } }),
    prisma.settlement.findMany({ where: { transactionId: { in: ids } }, select: { transactionId: true } }),
  ]);
  const blocked = new Set<string>([...shares, ...settlements].map((r) => r.transactionId).filter((id): id is string => !!id));
  for (const row of rows) if (blocked.has(row.id)) row.mergeBlocked = true;
}

export function storedRows(records: CardRowRecord[]): StoredCardRow[] {
  return records.map(toStoredRow).filter((row): row is StoredCardRow => row !== null);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sheet line number of `maxfin:<month>:credit:<line>`, to keep the sheet order. */
function sheetLine(sourceRef: string | null): number {
  const match = /:(\d+)$/.exec(sourceRef ?? '');
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

export interface RecordedPayment {
  id: string;
  amount: number;
  date: Date;
  accountId: string | null;
  description: string | null;
}

interface CardContext {
  input: Parameters<typeof reconcileCardOfx>[0];
  /** Payments recorded for the previous invoice from a bank account (not the card itself), latest first. */
  recordedPayments: RecordedPayment[];
  /** The card's invoice before the one this statement closes (the invoice the "Pagamento recebido" pays), as Cartões keys it. */
  previousKey: MaxFinMonth;
  /** Net purchases of the previous invoice's real window (Cartões' rule), in cents; null when the card holds none. */
  previousInvoiceCents: number | null;
  /**
   * The previous invoice is older than the first sheet month of the card and has no recorded payment: Prumo holds
   * none of its purchases, so a payment for it would be recorded against nothing.
   */
  paymentBeforeSheet: boolean;
  /** See ReconcileInput.vanished. */
  vanished: Array<{ row: StoredCardRow; fitids: string[] }>;
  /** Rows tied to OFX lines strictly inside the statement's period (preview only) that the file no longer lists. */
  gone: Array<{ row: StoredCardRow; fitids: string[] }>;
}

/** Earliest invoice month ('YYYY-MM') with sheet rows (not generated futures) on the card; null when there is none. */
export async function loadEarliestSheetMonth(householdId: string, cardId: string): Promise<string | null> {
  const rows = await prisma.transaction.findMany({
    where: { householdId, accountId: cardId, sourceRef: { startsWith: 'maxfin:', contains: ':credit:' } },
    select: { sourceRef: true },
  });
  let earliest: string | null = null;
  for (const row of rows) {
    if (isFutureDraftRef(row.sourceRef)) continue;
    const match = /^maxfin:(\d{4}-\d{2}):credit:\d+$/.exec(row.sourceRef ?? '');
    if (match && (earliest === null || match[1]! < earliest)) earliest = match[1]!;
  }
  return earliest;
}

/**
 * Occurrences a recurrence generated on the card (no sourceRef, recurrence link, no attachment, not split, no share or
 * settlement: its amount is about to change), dated so that a line of the file is within the RECURRENCE_DAYS_* window,
 * with the names (description and aliases) of the recurrence that generated each. Rows whose recurrence is gone are left out.
 */
async function loadRecurrenceOccurrences(householdId: string, cardId: string, start: Date, end: Date): Promise<RecurrenceOccurrence[]> {
  const records = await prisma.transaction.findMany({
    where: {
      householdId,
      accountId: cardId,
      sourceRef: null,
      attachmentUrl: null,
      recurringTransactionId: { not: null },
      date: { gte: shiftUtcDay(start, -RECURRENCE_DAYS_LINE_AFTER), lte: shiftUtcDay(end, RECURRENCE_DAYS_LINE_BEFORE) },
    },
    select: CARD_ROW_SELECT,
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  const kept = records.filter((r: CardRowRecord) => !r.isSplit && r.recurringTransactionId);
  const rows = storedRows(kept);
  const recurrenceOf = new Map(kept.map((r: CardRowRecord) => [r.id, r.recurringTransactionId!] as const));
  // The recurrence link is not a merge blocker here: only shares and settlements are.
  for (const row of rows) {
    row.mergeBlocked = false;
    row.recurringTransactionId = recurrenceOf.get(row.id) ?? null;
  }
  await markMergeBlocked(rows);
  const free = rows.filter((row) => !row.mergeBlocked);
  if (free.length === 0) return [];
  const recurrences = await prisma.recurringTransaction.findMany({
    where: { householdId, id: { in: [...new Set(free.map((row) => row.recurringTransactionId!))] } },
    select: { id: true, description: true, aliases: true },
  });
  const byId = new Map<string, { description: string | null; aliases: string[] }>(recurrences.map((r: { id: string; description: string | null; aliases: string[] }) => [r.id, r] as const));
  return free.flatMap((row) => {
    const recurrence = byId.get(row.recurringTransactionId!);
    return recurrence ? [{ row, names: [recurrence.description ?? '', ...(recurrence.aliases ?? [])] }] : [];
  });
}

async function loadCardContext(
  card: ResolvedCardAccount,
  month: MaxFinMonth,
  lines: CardOfxStatementLine[],
  period?: { start: string; end: string },
  ledgerBalance?: number | null,
  /** The statement's closing date (DTEND): the card's invoice window and its previous invoice come from it. */
  closingDate?: string,
): Promise<CardContext> {
  const { householdId } = card;
  const key = monthKey(month);
  // The card's own invoice of this statement (Cartões' key, which is the month of the closing date) and the one before it. For a card
  // due after its closing day that is the due month and the month before; for a card due before it (closing 28, due 5) it is not.
  const invoice = invoiceOfStatement(month, card, closingDate);
  const previous = addMonths(invoice.key, -1);
  const refs = lines.map((l) => l.ref);

  const sheetRows = storedRows(
    await prisma.transaction.findMany({
      where: { householdId, accountId: card.id, sourceRef: { startsWith: `maxfin:${key}:credit:` } },
      select: CARD_ROW_SELECT,
    }),
  )
    .filter((row) => !isFutureDraftRef(row.sourceRef))
    .sort((a, b) => sheetLine(a.sourceRef) - sheetLine(b.sourceRef));
  await markMergeBlocked(sheetRows);
  await markUpdateBlocked(sheetRows);

  // Sheet rows of the adjacent invoice months (+-1): candidates of the neighbour step (the sheet may have typed a
  // purchase in the wrong month).
  const neighbourRows = storedRows(
    await prisma.transaction.findMany({
      where: {
        householdId,
        accountId: card.id,
        OR: [
          { sourceRef: { startsWith: `maxfin:${monthKey(previous)}:credit:` } },
          { sourceRef: { startsWith: `maxfin:${monthKey(addMonths(month, 1))}:credit:` } },
        ],
      },
      select: CARD_ROW_SELECT,
    }),
  )
    .filter((row) => !isFutureDraftRef(row.sourceRef))
    .sort((a, b) => compareText(a.sourceRef ?? '', b.sourceRef ?? '') || sheetLine(a.sourceRef) - sheetLine(b.sourceRef));
  await markMergeBlocked(neighbourRows);

  const futures = storedRows(
    await prisma.transaction.findMany({
      where: {
        householdId,
        accountId: card.id,
        installmentNumber: { not: null },
        sourceRef: { contains: ':f' },
        // A future of a captured purchase is dated on the purchase day of its month, which can fall before the first
        // day of the invoice month it is charged on (P22): it is looked up from two months earlier.
        OR: [
          { date: { gte: firstDayOfMonth(month) } },
          { sourceRef: { startsWith: NOTIF_REF_PREFIX }, date: { gte: firstDayOfMonth(addMonths(month, -2)) } },
          // P31: a future the OFX import made is dated from the line it came from (the purchase or closing day of its
          // month), which can also fall before the first day of the invoice month it is charged on.
          { sourceRef: { startsWith: 'ofx:' }, date: { gte: firstDayOfMonth(addMonths(month, -2)) } },
        ],
      },
      select: CARD_ROW_SELECT,
    }),
  )
    .filter((row) => isFutureDraftRef(row.sourceRef) || isOfxFutureRef(row.sourceRef) || isCaptureFutureRef(row.sourceRef))
    .sort((a, b) => compareText(a.date, b.date) || compareText(a.sourceRef ?? '', b.sourceRef ?? ''));

  const days = lines.map((l) => l.date).sort();
  const legacyStart = utcDay(days[0]!);
  const legacyEnd = utcDay(days[days.length - 1]!);
  const legacy = storedRows(
    await prisma.transaction.findMany({
      where: { householdId, accountId: card.id, sourceRef: null, date: { gte: legacyStart, lte: legacyEnd } },
      select: CARD_ROW_SELECT,
      // A total order, so the preview and the confirm pair identical legacy rows the same way.
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    }),
  );
  await markUpdateBlocked(legacy);

  // Purchases already on the card before the file's lines: where a partial credit ("Estorno de ...") may come from.
  const hasRefund = lines.some((l) => l.kind === 'refund' && !l.installment);
  const refundOriginRows = hasRefund
    ? storedRows(
        await prisma.transaction.findMany({
          where: {
            householdId,
            accountId: card.id,
            type: 'EXPENSE',
            ...withoutPaymentMarkerWhere(),
            date: { gte: shiftUtcDay(legacyStart, -REFUND_LOOKBACK_DAYS), lte: legacyEnd },
          },
          select: CARD_ROW_SELECT,
          take: MAX_HISTORY_ROWS,
        }),
      )
    : [];

  // P50 16: refunds linked to their purchase (P48 01), typed on any day of the invoice.
  const refundRecords = hasRefund && invoice.window
    ? await prisma.transaction.findMany({
        where: {
          householdId,
          accountId: card.id,
          type: 'INCOME',
          isRefund: true,
          refundOfTransactionId: { not: null },
          date: { gte: utcDay(invoice.window.start), lt: utcDay(invoice.window.end) },
        },
        select: { ...CARD_ROW_SELECT, refundOfTransactionId: true },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      })
    : [];
  const refundedIds = [...new Set(refundRecords.map((r) => r.refundOfTransactionId).filter((id): id is string => !!id))];
  const refundedPurchases = new Map(
    refundedIds.length === 0
      ? []
      : (await prisma.transaction.findMany({ where: { householdId, id: { in: refundedIds } }, select: { id: true, description: true, date: true } })).map((t) => [t.id, t] as const),
  );
  const typedRefunds = refundRecords.flatMap((record) => {
    const row = toStoredRow(record);
    const purchase = refundedPurchases.get(record.refundOfTransactionId ?? '');
    return row && purchase?.description ? [{ row, purchase: purchase.description, purchaseId: purchase.id, purchaseDate: purchase.date.toISOString().slice(0, 10) }] : [];
  });

  // Transactions confirmed from bank notifications (`notif:<dedupKey>`) on this card, dated within the notification
  // window of the lines (see NOTIF_DAYS_*): the line is dated from 1 day before to 5 days after the notification.
  const notifRows = storedRows(
    await prisma.transaction.findMany({
      where: {
        householdId,
        accountId: card.id,
        sourceRef: { startsWith: NOTIF_REF_PREFIX },
        date: { gte: shiftUtcDay(legacyStart, -NOTIF_DAYS_LINE_AFTER), lte: shiftUtcDay(legacyEnd, NOTIF_DAYS_LINE_BEFORE) },
      },
      select: CARD_ROW_SELECT,
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    }),
  );
  // The future installments of a captured purchase (`notif:<dedupKey>:f<i>`) are in `futures`, never plain notifications.
  const plainNotifRows = notifRows.filter((row) => !isCaptureFutureRef(row.sourceRef));

  const recurrenceRows = await loadRecurrenceOccurrences(householdId, card.id, legacyStart, legacyEnd);

  // Refs already used: transactions an earlier import created from them, and the external refs table (which
  // also tells which candidate rows already represent OFX lines).
  const createdFromRefs = await prisma.transaction.findMany({
    where: { householdId, sourceRef: { in: refs } },
    select: { id: true, sourceRef: true },
  });
  const candidateIds = [...sheetRows, ...neighbourRows, ...futures, ...legacy, ...notifRows, ...typedRefunds.map((r) => r.row), ...recurrenceRows.map((o) => o.row)].map((row) => row.id);
  const externalRefs = await prisma.transactionExternalRef.findMany({
    where: { householdId, OR: [{ ref: { in: refs } }, { transactionId: { in: candidateIds } }] },
    select: { ref: true, transactionId: true },
  });
  const knownRefs = new Map<string, string>();
  for (const t of createdFromRefs) if (t.sourceRef) knownRefs.set(t.sourceRef, t.id);
  for (const r of externalRefs) knownRefs.set(r.ref, r.transactionId);
  // A bank line reference (`pluggy:<id>`, Open Finance) is not a statement line: it never makes a row "already linked".
  const linkedTransactionIds = new Set(externalRefs.filter((r) => !r.ref.startsWith(BANK_LINE_REF_PREFIX)).map((r) => r.transactionId));
  const ofxLinkedIds = new Set(externalRefs.filter((r) => r.ref.startsWith('ofx:')).map((r) => r.transactionId));

  // Rows tied to OFX refs the file does not list. Never touched: they hold back look-alike new purchases (the same
  // FITID and installment number under another ref: the statement changed the amount, date or memo) and feed a warning.
  const fileRefs = new Set(refs);
  const rowsByIds = async (ids: string[], range?: { gte: Date; lte: Date }) =>
    new Map(
      (
        await prisma.transaction.findMany({
          where: { householdId, accountId: card.id, ...withoutPaymentMarkerWhere(), id: { in: ids }, ...(range ? { date: range } : {}) },
          select: CARD_ROW_SELECT,
        })
      ).map((t) => [t.id, t] as const),
    );
  const groupRefs = (tied: Array<{ ref: string; transactionId: string }>, records: Map<string, CardRowRecord>) => {
    const byRow = new Map<string, { record: CardRowRecord; refs: string[] }>();
    for (const t of tied) {
      const record = records.get(t.transactionId);
      if (!record) continue;
      const entry = byRow.get(record.id) ?? { record, refs: [] };
      entry.refs.push(t.ref);
      byRow.set(record.id, entry);
    }
    const out: Array<{ row: StoredCardRow; fitids: string[] }> = [];
    for (const { record, refs: rowRefs } of byRow.values()) {
      if (rowRefs.some((r) => fileRefs.has(r))) continue;
      const row = toStoredRow(record);
      if (row) out.push({ row, fitids: rowRefs.map((r) => r.split(':')[1] ?? '') });
    }
    return out;
  };
  const tokens = Array.from(new Set(lines.map((l) => fitidToken(l.fitid))));
  const vanished: CardContext['vanished'] = [];
  // Only inside the statement's own period (boundary days included): the lines of one plan (purchase, discount, refund)
  // share a FITID across statements, so the same FITID elsewhere in time is not the same line.
  if (tokens.length > 0 && period) {
    const periodRange = { gte: utcDay(period.start), lte: utcDay(period.end) };
    const sameFitid = await prisma.transactionExternalRef.findMany({
      where: { householdId, OR: tokens.map((t) => ({ ref: { startsWith: `ofx:${t}:` } })) },
      select: { ref: true, transactionId: true },
    });
    vanished.push(...groupRefs(sameFitid, await rowsByIds(Array.from(new Set(sameFitid.map((r) => r.transactionId))), periodRange)));
  }
  // What the warning lists: rows strictly inside the statement's period (the boundary days belong to two statements).
  // Both bounds are UTC days, the ones a @db.Date column holds: a local 23:59:59.999 end reached one day further.
  const gone: CardContext['vanished'] = [];
  if (period) {
    const first = utcDay(period.start);
    first.setUTCDate(first.getUTCDate() + 1);
    const last = utcDay(period.end);
    last.setUTCDate(last.getUTCDate() - 2);
    const inside = await prisma.transaction.findMany({
      where: { householdId, accountId: card.id, ...withoutPaymentMarkerWhere(), date: { gte: first, lte: last } },
      select: CARD_ROW_SELECT,
    });
    const tied = await prisma.transactionExternalRef.findMany({
      where: { householdId, ref: { startsWith: 'ofx:' }, transactionId: { in: inside.map((t) => t.id) } },
      select: { ref: true, transactionId: true },
    });
    gone.push(...groupRefs(tied, new Map(inside.map((t) => [t.id, t] as const))));
  }

  const planIds = Array.from(new Set(lines.filter((l) => l.installment).map((l) => ofxPlanId(l.fitid))));
  const planNumbers = new Map<string, Set<number>>();
  if (planIds.length > 0) {
    const planRows = await prisma.transaction.findMany({
      where: { householdId, accountId: card.id, installmentId: { in: planIds } },
      select: { installmentId: true, installmentNumber: true },
    });
    for (const row of planRows) {
      if (!row.installmentId || row.installmentNumber == null) continue;
      planNumbers.set(row.installmentId, (planNumbers.get(row.installmentId) ?? new Set()).add(row.installmentNumber));
    }
  }

  // The payment is looked up under Cartões' key of the invoice AND under the one the MaxFin import and the earlier OFX imports used (the
  // sheet's due month, minus one): for a card due before its closing day they differ, and a payment recorded under the old key is
  // already recorded, not missing.
  const paymentKeys = [previous];
  const legacyPrevious = addMonths(month, -1);
  if (monthKey(legacyPrevious) !== monthKey(previous)) paymentKeys.push(legacyPrevious);
  const taggedById = new Map<string, RecordedPayment>();
  for (const paymentKey of paymentKeys) {
    const found = await prisma.transaction.findMany({
      where: { householdId, ...invoicePaymentWhere(card.id, paymentKey) },
      select: { id: true, amount: true, date: true, accountId: true, description: true },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    });
    for (const p of found) {
      // The old key is Cartões' key of the CURRENT invoice for a card due before its closing: a payment of the current invoice (made
      // after this statement closed) must not be taken for the previous invoice's, or an adjust would undo it.
      if (paymentKey === legacyPrevious && paymentKey !== previous && closingDate && storedDateString(p.date) >= closingDate) continue;
      taggedById.set(p.id, { id: p.id, amount: p.amount.toNumber(), date: p.date, accountId: p.accountId, description: p.description });
    }
  }
  const taggedPayments: RecordedPayment[] = [...taggedById.values()].sort((a, b) => b.date.getTime() - a.date.getTime());
  // A payment tagged to the invoice but recorded on the card itself (a refund the bank netted out, say) is not money that
  // left a bank account: the bank's "Pagamento recebido" never includes it, so it is neither compared with that line nor
  // undone by an adjust, nor counted as "another account".
  const recordedPayments = taggedPayments.filter((p) => p.accountId !== card.id);

  // The previous invoice as Cartões computes it: the net purchases of its window (the card's closing day, or due day - 7),
  // payments left out. Null when the card holds nothing of it (nothing to compare a payment with).
  const previousWindow = creditCardInvoiceWindow(previous.year, previous.month, effectiveClosingDay(card));
  const previousRows = await prisma.transaction.findMany({
    where: { householdId, accountId: card.id, date: { gte: previousWindow.start, lte: previousWindow.end }, ...withoutPaymentMarkerWhere() },
    select: { amount: true, type: true },
  });
  const previousInvoiceCents =
    previousRows.length === 0
      ? null
      : Math.max(0, previousRows.reduce((total, r) => total + (r.type === 'EXPENSE' ? 1 : -1) * toCents(r.amount.toNumber()), 0));

  // Which "Pagamento recebido" pays the previous invoice: the one closest to its recorded payment, else to the
  // total of its sheet rows on this card (only needed when the invoice holds several payments).
  let paymentReference: number | null = null;
  if (recordedPayments.length > 0) {
    paymentReference = recordedPayments.reduce((total, p) => total + toCents(p.amount), 0) / 100;
  } else if (lines.filter((l) => l.kind === 'payment').length > 1) {
    const previousSheet = storedRows(
      await prisma.transaction.findMany({
        where: { householdId, accountId: card.id, sourceRef: { startsWith: `maxfin:${monthKey(previous)}:credit:` } },
        select: CARD_ROW_SELECT,
      }),
    ).filter((row) => !isFutureDraftRef(row.sourceRef));
    const net = netCents(previousSheet);
    paymentReference = net > 0 ? net / 100 : null;
  }

  // Where each stored series began (its purchase day), only when that is trustworthy: the "Compra original" note of its rows (rows that
  // disagree with each other: no origin), or the day of installment 1 of a series the OFX import created (`ofx:`). A MaxFin sheet series
  // (`maxfin:<slug>:<total>`) has no purchase day of its own: the sheet dates every row on the 1st of its tab and the id is shared by
  // every purchase of that slug and total, so without a note it is not checked (it reconciles as it always did).
  const seriesIds = Array.from(new Set([...sheetRows, ...futures].map((r) => r.installmentId).filter((id): id is string => !!id)));
  const seriesOrigin = new Map<string, string>();
  if (seriesIds.length > 0) {
    const members = await prisma.transaction.findMany({
      where: { householdId, accountId: card.id, installmentId: { in: seriesIds } },
      select: { installmentId: true, installmentNumber: true, date: true, notes: true },
      orderBy: [{ installmentNumber: 'asc' }, { date: 'asc' }, { id: 'asc' }],
    });
    const noted = new Map<string, Set<string>>();
    const firstDay = new Map<string, string>();
    for (const m of members) {
      if (!m.installmentId) continue;
      const day = parseOriginNote(m.notes);
      if (day) noted.set(m.installmentId, (noted.get(m.installmentId) ?? new Set<string>()).add(day));
      else if (m.installmentNumber === 1 && m.installmentId.startsWith('ofx:') && !firstDay.has(m.installmentId)) firstDay.set(m.installmentId, storedDateString(m.date));
    }
    for (const id of seriesIds) {
      const days = noted.get(id);
      if (days) {
        if (days.size === 1) seriesOrigin.set(id, [...days][0]!);
      } else if (firstDay.has(id)) {
        seriesOrigin.set(id, firstDay.get(id)!);
      }
    }
  }

  const earliestSheetMonth = await loadEarliestSheetMonth(householdId, card.id);
  // History = purchases dated before the calendar month of the first sheet month (the sheet never covered them).
  const historyBefore = earliestSheetMonth ? `${earliestSheetMonth}-01` : null;

  return {
    input: {
      lines,
      sheetRows,
      futures,
      legacy,
      notifRows: plainNotifRows,
      recurrenceRows,
      knownRefs,
      linkedTransactionIds,
      planNumbers,
      paymentReference,
      ledgerBalance: ledgerBalance ?? null,
      historyBefore,
      neighbourRows,
      refundOriginRows,
      typedRefunds,
      window: invoice.window,
      closingDay: effectiveClosingDay(card),
      seriesOrigin,
      vanished,
      neighbourStatementMonths: new Set(
        neighbourRows
          .filter((row) => ofxLinkedIds.has(row.id))
          .map((row) => /^maxfin:(\d{4}-\d{2}):/.exec(row.sourceRef ?? '')?.[1])
          .filter((m): m is string => !!m),
      ),
    },
    recordedPayments,
    previousKey: previous,
    previousInvoiceCents,
    vanished,
    gone,
    paymentBeforeSheet: recordedPayments.length === 0 && earliestSheetMonth !== null && monthKey(previous) < earliestSheetMonth,
  };
}

// ---------------------------------------------------------------------------
// Payment of the previous invoice
// ---------------------------------------------------------------------------

/** ok: the recorded payment(s) match the bank; adjust: amount (or the single payment's date) differs; create: none. */
export function paymentProposal(line: Pick<CardOfxStatementLine, 'amount' | 'date'>, recorded: RecordedPayment[]): CardOfxPayment['proposal'] {
  if (recorded.length === 0) return 'create';
  const sum = recorded.reduce((total, p) => total + toCents(p.amount), 0);
  if (sum !== toCents(line.amount)) return 'adjust';
  if (recorded.length === 1 && storedDateString(recorded[0]!.date) !== line.date) return 'adjust';
  return 'ok';
}

/** Several recorded payments from different accounts become one payment from one account when adjusted. */
export function collapseWarning(recorded: RecordedPayment[], invoiceMonthKey: string): string | null {
  const accounts = new Set(recorded.map((p) => p.accountId));
  if (accounts.size < 2) return null;
  return `A fatura de ${invoiceMonthKey} tem pagamentos registrados de ${accounts.size} contas diferentes: o ajuste os troca por um só, pago de uma única conta.`;
}

/** The payment line is more than this many cents above the invoice it pays: probably another invoice's or a mistake. */
const PAYMENT_EXCEEDS_CENTS = 5;

function paymentDto(
  result: ReconcileResult,
  recorded: RecordedPayment[],
  month: MaxFinMonth,
  usableSource: string | null,
  beforeSheet: boolean,
  invoiceCents: number | null,
  previousKey: MaxFinMonth,
): CardOfxPayment | null {
  if (!result.payment) return null;
  const { line } = result.payment;
  const latest = recorded[0];
  const proposal = beforeSheet ? 'ok' : paymentProposal(line, recorded);
  const exceedsInvoice = proposal !== 'ok' && invoiceCents !== null && toCents(line.amount) - invoiceCents > PAYMENT_EXCEEDS_CENTS;
  return {
    ref: line.ref,
    amount: line.amount,
    date: line.date,
    invoiceMonthKey: monthKey(previousKey),
    recorded: latest
      ? {
          transactionId: latest.id,
          amount: recorded.reduce((total, p) => total + toCents(p.amount), 0) / 100,
          date: storedDateString(latest.date),
          sourceAccountId: usableSource,
        }
      : null,
    proposal,
    invoiceAmount: invoiceCents === null ? null : invoiceCents / 100,
    exceedsInvoice,
    // An adjust undoes payments already recorded and records one: never ticked for the user, who ticks it if they want it.
    defaultApply: proposal === 'create' && !exceedsInvoice,
  };
}

/** An account an invoice can be paid from: active, of the household, not a credit card. */
export async function payingAccount(accountId: string, householdId: string): Promise<'ok' | 'missing' | 'credit'> {
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, isActive: true },
    select: { type: true },
  });
  if (!account) return 'missing';
  return account.type === AccountType.CREDIT ? 'credit' : 'ok';
}

function paymentDescription(invoiceMonth: MaxFinMonth): string {
  return `Pagamento de fatura - ${String(invoiceMonth.month).padStart(2, '0')}/${invoiceMonth.year} (OFX)`;
}

// ---------------------------------------------------------------------------
// Categories of the lines that become transactions
// ---------------------------------------------------------------------------

/** Suggestion from the category of the household's latest transaction of that type and merchant, if it still fits. */
function historySuggestion(
  categoryName: string | undefined,
  type: 'INCOME' | 'EXPENSE',
  customs: CustomCategoryRef[],
): CategorySuggestion | null {
  if (!categoryName) return null;
  if (isCustomCategoryName(categoryName)) {
    const id = toCustomCategoryId(categoryName);
    const custom = customs.find((c) => c.id === id && c.type === type);
    return custom ? { kind: 'custom', categoryId: custom.id, categoryName, name: custom.name } : null;
  }
  const allowed = getCategoriesByType(type === 'INCOME' ? CategoryType.INCOME : CategoryType.EXPENSE) as string[];
  const fallback = type === 'INCOME' ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES;
  // "Other" says nothing about the merchant: let the label rules try.
  if (!allowed.includes(categoryName) || categoryName === fallback) return null;
  return { kind: 'system', categoryName: categoryName as CategoryName };
}

/**
 * One suggestion per (type, merchant): the category of the latest household transaction with that merchant, else
 * the monthly sheet's label rule (system category, existing custom category) and else the default category. A
 * merchant never suggests creating a category (one category per store would flood the list).
 */
export async function suggestMerchantCategories(
  householdId: string,
  items: Array<{ type: 'INCOME' | 'EXPENSE'; merchant: string }>,
): Promise<Map<string, CategorySuggestion>> {
  const suggestions = new Map<string, CategorySuggestion>();
  if (items.length === 0) return suggestions;
  const customs = await loadCustomCategories(householdId);
  const merchants = Array.from(new Set(items.map((item) => item.merchant.trim()).filter((m) => m.length > 0)));
  const history =
    merchants.length === 0
      ? []
      : await prisma.transaction.findMany({
          where: {
            householdId,
            type: { in: [TransactionType.INCOME, TransactionType.EXPENSE] },
            categoryName: { not: null },
            OR: merchants.slice(0, MAX_HISTORY_MERCHANTS).map((m) => ({ description: { contains: m, mode: 'insensitive' as const } })),
          },
          select: { description: true, categoryName: true, type: true },
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          take: MAX_HISTORY_ROWS,
        });
  const latest = new Map<string, string>();
  for (const t of history) {
    const key = `${t.type}|${merchantKey(t.description ?? '')}`;
    if (!latest.has(key) && t.categoryName) latest.set(key, t.categoryName);
  }
  for (const { type, merchant } of items) {
    const key = mapKey(type, merchant);
    if (suggestions.has(key)) continue;
    const fromHistory = historySuggestion(latest.get(`${type}|${merchantKey(merchant)}`), type, customs);
    if (fromHistory) {
      suggestions.set(key, fromHistory);
      continue;
    }
    const byLabel = suggestCategory(merchant, type, customs);
    suggestions.set(
      key,
      byLabel.kind === 'create'
        ? { kind: 'default', categoryName: type === 'INCOME' ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES }
        : byLabel,
    );
  }
  return suggestions;
}

function suggestionCategoryName(suggestion: CategorySuggestion | undefined, type: 'INCOME' | 'EXPENSE'): string {
  if (suggestion && suggestion.kind !== 'create') return suggestion.categoryName;
  return type === 'INCOME' ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES;
}

/** Category map of the merchants of the create proposals, one entry per (type, merchant). */
async function buildCardCategoryMap(householdId: string, lines: CardOfxStatementLine[]): Promise<MaxFinCategoryMapEntry[]> {
  const entries = new Map<string, { key: string; type: 'INCOME' | 'EXPENSE'; count: number }>();
  for (const l of lines) {
    const key = mapKey(l.type, l.merchant);
    const entry = entries.get(key) ?? { key: l.merchant, type: l.type, count: 0 };
    entry.count += 1;
    entries.set(key, entry);
  }
  const suggestions = await suggestMerchantCategories(
    householdId,
    [...entries.values()].map((e) => ({ type: e.type, merchant: e.key })),
  );
  return [...entries.entries()]
    .sort(([a, ea], [b, eb]) => (ea.type !== eb.type ? (ea.type === 'INCOME' ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0))
    .map(([key, e]) => ({
      key: e.key,
      type: e.type,
      count: e.count,
      sections: ['credit'],
      suggestion: suggestionToDto(suggestions.get(key) ?? { kind: 'default', categoryName: CategoryName.OTHER_EXPENSES }),
    }));
}

interface LineCategories {
  categoryNameFor(line: CardOfxStatementLine): string;
  created: CardOfxConfirmResponse['createdCategories'];
}

/**
 * Categories of the lines confirm creates: the client's map for the merchants it covers (categories to create are
 * found or created like in the monthly sheet), the preview's suggestion for the others (reversal pairs, a map
 * left out). Only entries used by these lines are resolved, so an unused 'create' entry creates nothing.
 */
async function resolveLineCategories(
  householdId: string,
  mapInput: MaxFinCategoryMapInput[],
  lines: CardOfxStatementLine[],
): Promise<LineCategories> {
  if (lines.length === 0) return { created: [], categoryNameFor: (l) => suggestionCategoryName(undefined, l.type) };
  const used = new Set(lines.map((l) => mapKey(l.type, l.merchant)));
  const entries = mapInput.filter((e) => used.has(mapKey(e.type, e.key)));
  const resolver = await buildCategoryResolver(householdId, entries);
  const mapped = new Set(entries.map((e) => mapKey(e.type, e.key)));
  const unmapped = lines.filter((l) => !mapped.has(mapKey(l.type, l.merchant)));
  const suggestions = await suggestMerchantCategories(householdId, unmapped.map((l) => ({ type: l.type, merchant: l.merchant })));
  return {
    created: resolver.created,
    categoryNameFor(line) {
      const key = mapKey(line.type, line.merchant);
      return mapped.has(key) ? resolver.categoryNameFor(line.merchant, line.type) : suggestionCategoryName(suggestions.get(key), line.type);
    },
  };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

function toTransactionRef(row: StoredCardRow): CardOfxTransactionRef {
  return {
    transactionId: row.id,
    description: row.description,
    amount: row.amount,
    type: row.type,
    date: row.date,
    sourceRef: row.sourceRef,
  };
}

function toProposalDto(p: ReconcileProposal): Omit<CardOfxProposal, 'suggested'> {
  return {
    group: p.group,
    kind: p.kind,
    refs: p.refs,
    defaultSelected: p.defaultSelected,
    ambiguous: p.ambiguous,
    target: p.target ? toTransactionRef(p.target) : null,
    absorbed: p.absorbed.map(toTransactionRef),
    reason: p.reason,
    counterpart: p.counterpart ? toTransactionRef(p.counterpart) : null,
    result: p.result,
    futureInstallments: p.futureNumbers.length,
    difference: p.differenceCents === null ? null : p.differenceCents / 100,
    origin: p.origin,
    updateBlocked: p.updateBlocked,
    partnerGroup: p.partnerGroup,
    expectedInvoice: p.expectedInvoice,
  };
}

/** The card's window of the invoice `month` (Cartões' rule), as `start` and `end` (the closing day, exclusive); null without a closing or due day. */
export function monthInvoiceWindow(month: MaxFinMonth, card: Pick<ResolvedCardAccount, 'dueDay' | 'closingDay'>): { start: string; end: string } | null {
  const closingDay = effectiveClosingDay(card);
  if (!closingDay) return null;
  const w = creditCardInvoiceWindow(month.year, month.month, closingDay);
  return { start: w.start.toISOString().slice(0, 10), end: shiftUtcDay(w.end, 1).toISOString().slice(0, 10) };
}

/**
 * The card's invoice of a statement: its window and its key (Cartões' key is the month of the closing date, the window's `end`).
 * From the statement's closing date when known (the preview always knows it, the confirm gets it echoed); otherwise from the invoice
 * month, which is the same thing for a card due after its closing day.
 */
export function invoiceOfStatement(
  month: MaxFinMonth,
  card: Pick<ResolvedCardAccount, 'dueDay' | 'closingDay'>,
  closingDate?: string,
): { window: { start: string; end: string } | null; key: MaxFinMonth } {
  const window = (closingDate ? statementInvoiceWindow(closingDate, card) : null) ?? monthInvoiceWindow(month, card);
  if (!window) return { window: null, key: month };
  return { window, key: { year: Number(window.end.slice(0, 4)), month: Number(window.end.slice(5, 7)) } };
}

function shiftIsoDay(day: string, days: number): string {
  return shiftUtcDay(utcDay(day), days).toISOString().slice(0, 10);
}

/**
 * The window Cartões counts for the invoice this statement closes (`creditCardInvoiceWindow` with the card's effective closing
 * day), as `start` (first day) and `end` (the closing day, exclusive): the invoice that holds the day before DTEND. Null when
 * the card has neither a closing nor a due day (Cartões would use the calendar month, which says nothing about this statement).
 */
export function statementInvoiceWindow(
  periodEnd: string,
  card: Pick<ResolvedCardAccount, 'dueDay' | 'closingDay'>,
): { start: string; end: string } | null {
  const closingDay = effectiveClosingDay(card);
  if (!closingDay) return null;
  const last = shiftUtcDay(utcDay(periodEnd), -1);
  const base = last.getUTCFullYear() * 12 + last.getUTCMonth();
  for (const ordinal of [base, base + 1]) {
    const w = creditCardInvoiceWindow(Math.floor(ordinal / 12), (ordinal % 12) + 1, closingDay);
    if (last >= w.start && last <= w.end) {
      return { start: w.start.toISOString().slice(0, 10), end: shiftUtcDay(w.end, 1).toISOString().slice(0, 10) };
    }
  }
  return null;
}

/** What the statement changed in a recorded line, said by name: the day, the description and/or the value, each with before and after. */
export function describeChange(
  row: Pick<StoredCardRow, 'description' | 'amount' | 'date'>,
  line: Pick<CardOfxStatementLine, 'memo' | 'amount' | 'date'>,
): string {
  const names: string[] = [];
  const details: string[] = [];
  if (toCents(row.amount) !== toCents(line.amount)) {
    names.push('o valor');
    details.push(`${formatBRL(row.amount)} no Prumo, ${formatBRL(line.amount)} no OFX`);
  }
  if (row.date !== line.date) {
    names.push('o dia');
    details.push(`${formatDay(row.date)} no Prumo, ${formatDay(line.date)} no OFX`);
  }
  if (row.description !== line.memo) {
    names.push('a descrição');
    details.push(`"${row.description}" no Prumo, "${line.memo}" no OFX`);
  }
  if (names.length === 0) return `${row.description} (${formatBRL(row.amount)} em ${formatDay(row.date)}; igual no OFX, com outra referência)`;
  return `${row.description} (mudou ${names.join(' e ')}: ${details.join('; ')})`;
}

export interface BuildCardOfxPreviewParams {
  /** Resolved (and authorized) by the route. */
  account: ResolvedCardAccount;
  buffer: Buffer;
  options?: CardOfxOptionsInput;
}

/**
 * P50 12: the refund items of the check ("Falta no Prumo", the creation of one credit line) read the purchase they probably
 * give back, by the rule of the refund captures (P50 07): the card's expenses of the REFUND_LOOKBACK_DAYS before the
 * credit, a series as a whole, what is already refunded off. A purchase that is a line of this file and is not recorded
 * yet is not on the card, so it is never a candidate. When the file has the purchase line with the credit's FITID, that
 * purchase is the origin, or there is none: never another one of the same store (P50 19).
 */
async function readRefundOrigins(check: CardOfxCheck, lines: readonly CardOfxStatementLine[], account: ResolvedCardAccount): Promise<void> {
  const lineByRef = new Map(lines.map((l) => [l.ref, l]));
  const items = check.missing
    .map((item) => ({ item, line: item.kind === 'create' && item.refs.length === 1 ? lineByRef.get(item.refs[0]!) : undefined }))
    .filter((x): x is { item: CardOfxCheckMissing; line: CardOfxStatementLine } => !!x.line && x.line.kind === 'refund' && !x.line.installment);
  if (items.length === 0) return;
  const days = items.map((x) => x.line.date).sort();
  const expenses = await prisma.transaction.findMany({
    where: {
      householdId: account.householdId,
      accountId: account.id,
      type: TransactionType.EXPENSE,
      date: { gte: utcDay(shiftIsoDay(days[0]!, -REFUND_LOOKBACK_DAYS)), lte: utcDay(days[days.length - 1]!) },
    },
    select: REFUND_PURCHASE_SELECT,
  });
  const purchases = await refundPurchasesOf(prisma as unknown as RefundPurchaseDb, account.householdId, expenses);
  for (const { item, line } of items) {
    const refund = { accountId: account.id, cents: toCents(line.amount), day: line.date, description: line.memo };
    const candidates = refundCandidates(refund, purchases);
    const own = lines.find((l) => l.kind === 'purchase' && !l.installment && l.fitid === line.fitid);
    const ownId = own ? check.matched.find((m) => m.refs.includes(own.ref))?.transactionId : undefined;
    const ownPurchase = candidates.find((p) => p.transactionId === ownId);
    item.refund = {
      origin: own ? (ownPurchase ? originRef(ownPurchase) : null) : refundOrigin(refund, purchases),
      candidates: candidates.slice(0, MAX_REFUND_CANDIDATES).map(originRef),
    };
  }
}

export async function buildCardOfxPreview(params: BuildCardOfxPreviewParams): Promise<CardOfxPreviewResponse> {
  const { account } = params;
  const statement = parseCardOfx(params.buffer);
  if (statement.lines.length === 0) {
    throw new CodedError('IMPORT_FILE_EMPTY', 'No readable transactions found in the card invoice.');
  }
  if (statement.lines.length > MAX_CARD_OFX_LINES) {
    throw new CodedError(
      'CARD_OFX_TOO_MANY_LINES',
      `The invoice holds ${statement.lines.length} transactions; at most ${MAX_CARD_OFX_LINES} are imported at once.`,
      { count: statement.lines.length, max: MAX_CARD_OFX_LINES },
    );
  }
  const warnings = [...statement.warnings];
  if (statement.skipped.length > 0) {
    const reasons = statement.skipped.slice(0, 5).map((s) => `#${s.position}: ${s.reason}`);
    warnings.push(`${statement.skipped.length} lançamento(s) do OFX não puderam ser lidos (${reasons.join('; ')}).`);
  }

  // P31: the issuer writes "Parcela N/M"; a memo that only ends in NN/TT stays a single purchase (no future installment
  // is created from a date or a store name), and the user is told which lines look like a plan.
  const unconfirmed = statement.lines.filter((l) => l.kind === 'purchase' && looksLikeUnconfirmedInstallment(l.memo));
  if (unconfirmed.length > 0) {
    const shown = unconfirmed.slice(0, 5).map((l) => `"${l.memo}"`).join(', ');
    warnings.push(
      `${unconfirmed.length} compra(s) terminam em NN/TT (${shown}${unconfirmed.length > 5 ? ', ...' : ''}) e entram como compra única, sem parcelas futuras: o banco escreve as parcelas como "Parcela N/M". Se for parcelada, lance as parcelas à mão.`,
    );
  }

  const days = statement.lines.map((l) => l.date).sort();
  const period = { start: statement.period.start ?? days[0]!, end: statement.period.end ?? days[days.length - 1]! };
  if (!statement.period.end) {
    warnings.push(`O OFX não traz o fim do período (DTEND): o fechamento foi tomado da última data (${formatDay(period.end)}).`);
  }

  let month: MaxFinMonth;
  let monthSource: CardOfxPreviewResponse['monthSource'];
  if (params.options?.monthOverride) {
    month = params.options.monthOverride;
    monthSource = 'override';
  } else {
    const derived = invoiceMonthFromStatement(period.end, account);
    month = derived.month;
    monthSource = 'statement';
    if (derived.guessed) {
      warnings.push(
        `O cartão "${account.name}" não tem dia de vencimento configurado: a fatura foi tomada como a do mês do fechamento (${formatDay(period.end)}); corrija o mês se precisar.`,
      );
    }
  }
  if (!account.closingDay) {
    warnings.push(
      `O cartão "${account.name}" não tem dia de fechamento nem de vencimento configurado: no Prumo as faturas seguem o mês calendário, e a data real de uma compra pode levá-la para outra fatura.`,
    );
  }

  const purchasesAndCredits = statement.lines.filter((l) => l.kind !== 'payment');
  const ofxTotalCents = netCents(purchasesAndCredits);
  if (statement.balance !== null && Math.abs(-toCents(statement.balance) - ofxTotalCents) > BALANCE_WARNING_CENTS) {
    warnings.push(
      `O saldo da fatura no OFX (${formatBRL(-statement.balance)}) difere do total das linhas (${formatBRL(ofxTotalCents / 100)}).`,
    );
  }

  // A month chosen by hand sets the window and the previous invoice by that month; only a month derived from the file follows its closing date.
  const context = await loadCardContext(account, month, statement.lines, period, statement.balance === null ? null : -statement.balance, monthSource === 'statement' ? period.end : undefined);
  const result = reconcileCardOfx(context.input);
  // P50 09: the statement only checks. The warnings read the reconciliation as it was; the proposals answered and the
  // closing come with nothing ticked but the exact pairs.
  const checked = uncheckCorrections(result, statement.lines);
  const lineByRef = new Map(statement.lines.map((l) => [l.ref, l]));

  const lines: CardOfxLine[] = statement.lines.map((l, i) => ({
    ...l,
    status: result.lines[i]!.status,
    group: result.lines[i]!.group,
  }));
  const proposals = checked.proposals.map((p, i) => ({ ...toProposalDto(p), suggested: result.proposals[i]!.defaultSelected }));
  const creates = result.proposals.filter((p) => p.kind === 'create');
  // The line of a possible pair can be created apart ("create another"): its merchant gets a category choice too.
  const apartCandidates = result.proposals.filter((p) => p.reason === 'value-differs');
  const createLines = [...creates, ...apartCandidates].flatMap((p) => p.refs.map((ref) => lineByRef.get(ref)!));

  if (result.payment && context.paymentBeforeSheet) {
    const { line } = result.payment;
    warnings.push(
      `O pagamento de ${formatBRL(line.amount)} em ${formatDay(line.date)} quita a fatura de ${monthKey(context.previousKey)}, anterior à planilha: o Prumo não tem as compras dela, então o pagamento não será registrado.`,
    );
  }
  if (result.mergeBudgetExhausted) {
    warnings.push('A busca por linhas da planilha que somam uma compra do banco foi interrompida por excesso de combinações: algumas compras ficaram sem proposta de mesclagem.');
  }
  const heldRecurrences = result.proposals.filter((p) => p.kind === 'enrich-recurrence' && !p.defaultSelected);
  if (heldRecurrences.length > 0) {
    warnings.push(
      `${heldRecurrences.length} pareamento(s) com lançamento gerado por recorrência vieram desmarcados (mais de uma linha ou lançamento possível): confira antes de aplicar.`,
    );
  }
  const heldLinks = result.proposals.filter((p) => (p.kind === 'enrich-neighbour' || p.kind === 'enrich-group' || p.kind === 'enrich-near') && !p.defaultSelected && p.reason !== 'value-differs');
  if (heldLinks.length > 0) {
    warnings.push(
      `${heldLinks.length} pareamento(s) por mês vizinho, grupo do mesmo estabelecimento ou valor próximo vieram desmarcados (ambíguos, sem palavra em comum ou com lista grande demais): confira antes de aplicar.`,
    );
  }
  const valuePairs = result.proposals.filter((p) => p.reason === 'value-differs');
  if (valuePairs.length > 0) {
    const describe = (p: (typeof valuePairs)[number]) => {
      const bank = lineByRef.get(p.refs[0]!)!;
      return `${bank.memo} (${formatBRL(bank.amount)} no banco; ${formatBRL(p.target!.amount)} no Prumo, diferença ${formatBRL(Math.abs(bank.amount - p.target!.amount))})`;
    };
    const free = valuePairs.filter((p) => !p.updateBlocked);
    const blocked = valuePairs.filter((p) => p.updateBlocked);
    if (free.length > 0) {
      warnings.push(
        `${free.length} possível par(es) com valor diferente (mesmo dia e nome parecido) vieram desmarcados: ${free.slice(0, 5).map(describe).join('; ')}. Para cada um, atualize o valor do Prumo para o do banco ou crie outra compra; nada é lançado sem a sua escolha.`,
      );
    }
    if (blocked.length > 0) {
      warnings.push(
        `${blocked.length} possível par(es) com valor diferente não podem ter o valor atualizado por aqui: ${blocked.slice(0, 5).map((p) => `${describe(p)}: ${updateBlockText(p.updateBlocked!)}`).join('; ')}. Crie outra compra ou deixe como está.`,
      );
    }
  }
  const adoptions = result.proposals.filter((p) => p.kind === 'enrich-near' && p.defaultSelected);
  if (adoptions.length > 0) {
    const paid = await prisma.transaction.findMany({
      where: { householdId: account.householdId, ...invoicePaymentWhere(account.id, month) },
      select: { amount: true },
    });
    if (paid.length > 0) {
      const sum = paid.reduce((total, p) => total + toCents(p.amount.toNumber()), 0) / 100;
      warnings.push(
        `${adoptions.length} linha(s) vão adotar o valor do banco (centavos de diferença), mas a fatura de ${monthKey(month)} já tem pagamento registrado (${formatBRL(sum)}): confira se o pagamento ainda bate com a fatura.`,
      );
    }
  }
  const heldMerges = result.proposals.filter((p) => p.kind === 'enrich-merge' && !p.defaultSelected);
  if (heldMerges.length > 0) {
    warnings.push(
      `${heldMerges.length} mesclagem(ns) de linhas da planilha vieram desmarcadas (ambígua, sem palavras em comum com a compra, ou categorias diferentes): confira antes de aplicar.`,
    );
  }
  const lookAlikes = result.proposals.filter((p) => p.kind === 'create' && p.counterpart && p.reason !== 'changed-in-statement');
  if (lookAlikes.length > 0) {
    const rows = new Map(lookAlikes.map((p) => [p.counterpart!.id, p.counterpart!]));
    const listed = [...rows.values()].map((row) => `${row.description} (${formatBRL(row.amount)})`).join('; ');
    warnings.push(
      `${lookAlikes.length} compra(s) anterior(es) à planilha ficaram desmarcadas porque lembram linhas sem par do cartão: ${listed}. Se forem as mesmas compras, resolva a linha da planilha antes; se não, marque-as.`,
    );
  }
  if (result.proposals.some((p) => p.kind === 'create' && p.reason === 'sheet-residue')) {
    warnings.push(
      'Há compras novas desmarcadas porque ainda sobram linhas da planilha sem par no OFX (elas podem ser as mesmas compras com outro valor ou data): resolva as sobras antes de importar.',
    );
  }
  if (result.payment?.legacyDuplicateId) {
    const { line } = result.payment;
    warnings.push(
      `Já existe no cartão um crédito "${line.memo}" de ${formatBRL(line.amount)} em ${formatDay(line.date)} (importação genérica): com o pagamento da fatura ele conta duas vezes; apague esse lançamento.`,
    );
  }
  const held = result.proposals.filter((p) => (p.kind === 'create' || p.kind === 'advance-payment') && p.reason === 'changed-in-statement');
  if (held.length > 0) {
    warnings.push(
      `${held.length} lançamento(s) mudaram de valor, data ou descrição no OFX em relação ao que já foi importado e vieram desmarcados para não duplicar: ` +
        `${held.map((p) => describeChange(p.counterpart!, lineByRef.get(p.refs[0]!)!)).slice(0, 5).join('; ')}. ` +
        'Corrija o lançamento existente à mão (ou apague-o) antes de marcar o novo.',
    );
  }
  const heldIds = new Set(held.map((p) => p.counterpart!.id));
  // A row that a proposal takes (an enrich of the same line under a new ref) is not gone.
  const takenIds = new Set(result.proposals.flatMap((p) => (p.target ? [p.target.id] : [])));
  const gone = context.gone.filter((v) => !heldIds.has(v.row.id) && !takenIds.has(v.row.id));
  if (gone.length > 0) {
    const sum = netCents(gone.map((v) => ({ type: v.row.type, amount: v.row.amount }))) / 100;
    warnings.push(
      `${gone.length} lançamento(s) importado(s) de um OFX deste período não aparece(m) mais neste arquivo (saldo líquido ${formatBRL(sum)}): ` +
        `${gone.slice(0, 5).map((v) => `${v.row.description} (${formatBRL(v.row.amount)} em ${formatDay(v.row.date)})`).join('; ')}. ` +
        'O Prumo não apaga nada sozinho: se a compra foi cancelada, apague o lançamento.',
    );
  }
  const advanceProposals = result.proposals.filter((p) => p.kind === 'advance-payment');
  const heldAdvances = advanceProposals.filter((p) => !p.defaultSelected && p.reason !== 'changed-in-statement');
  const advanceText = (p: (typeof advanceProposals)[number]) => `${formatBRL(lineByRef.get(p.refs[0]!)!.amount)} em ${formatDay(lineByRef.get(p.refs[0]!)!.date)}`;
  const nearCredit = heldAdvances.filter((p) => p.reason === 'sheet-credit-near');
  if (nearCredit.length > 0) {
    const listed = nearCredit.map((p) => `${advanceText(p)} (planilha: ${p.counterpart!.description}, ${formatBRL(p.counterpart!.amount)})`).join('; ');
    warnings.push(
      `${nearCredit.length} pagamento(s) antecipado(s) vieram desmarcados porque sobra na planilha um crédito de pagamento ou de valor quase igual: ${listed}. Se for o mesmo pagamento, resolva a linha da planilha antes; se não, marque-o.`,
    );
  }
  const ambiguousAdvances = heldAdvances.filter((p) => p.reason === 'payment-ambiguous');
  if (ambiguousAdvances.length > 0) {
    warnings.push(
      `${ambiguousAdvances.length} pagamento(s) antecipado(s) vieram desmarcados porque não deu para distinguir, entre os pagamentos recebidos desta fatura, qual quita a fatura anterior: ${ambiguousAdvances.map(advanceText).join('; ')}. Confira antes de marcar.`,
    );
  }
  const thirdParty = result.proposals.filter((p) => p.kind === 'create' && p.reason === 'third-party-paid');
  if (thirdParty.length > 0) {
    const listed = thirdParty.slice(0, 5).map((p) => `${lineByRef.get(p.refs[0]!)!.memo} (${formatBRL(lineByRef.get(p.refs[0]!)!.amount)} em ${formatDay(lineByRef.get(p.refs[0]!)!.date)})`).join('; ');
    warnings.push(
      `${thirdParty.length} compra(s) com um "Pagamento recebido" de mesmo valor parecem compras de terceiro pagas antecipadamente: ${listed}. A prévia não lança essas despesas nem os pagamentos (vêm desmarcados, juntos); o que ficou de fora explica a diferença do fechamento. Para registrar uma delas, marque a compra e o pagamento juntos.`,
    );
  }
  const wrongInvoice = result.proposals.filter((p) => p.reason === 'installment-invoice-differs');
  if (wrongInvoice.length > 0) {
    const here = monthKey(addMonths(context.previousKey, 1));
    warnings.push(
      wrongInvoice
        .slice(0, 5)
        .map((p) => {
          const l = lineByRef.get(p.refs[0]!)!;
          return `a parcela ${l.installment!.number}/${l.installment!.total} (${l.merchant}), de uma compra de ${formatDay(l.date)}, cai na fatura de ${p.expectedInvoice} e não nesta (${here})`;
        })
        .join('; ') + '. Vem desmarcada: confira se o arquivo é o do mês certo ou se o banco adiantou ou atrasou a parcela; nada é gravado em outro mês.',
    );
  }
  const otherSeries = result.proposals.filter((p) => p.reason === 'installment-series-differs');
  if (otherSeries.length > 0) {
    warnings.push(
      otherSeries
        .slice(0, 5)
        .map((p) => {
          const l = lineByRef.get(p.refs[0]!)!;
          return `a parcela ${l.installment!.number}/${l.installment!.total} (${l.merchant}), de uma compra de ${formatDay(l.date)}, tem o valor de uma série do Prumo que começou em outra data (${p.counterpart!.description}, ${formatBRL(p.counterpart!.amount)} em ${formatDay(p.counterpart!.date)}): é outra compra`;
        })
        .join('; ') + '. Vem desmarcada para não juntar duas compras parceladas de mesmo valor e total.',
    );
  }
  const selectedAdvances = advanceProposals.filter((p) => p.defaultSelected);
  if (selectedAdvances.length > 0) {
    warnings.push(`${selectedAdvances.length} pagamento(s) antecipado(s) a registrar como crédito no cartão: ${selectedAdvances.map(advanceText).join('; ')}.`);
  }
  const latestPayment = context.recordedPayments[0];
  const usableSource = latestPayment ? await usableRecordedSource(latestPayment, account.householdId) : null;
  if (result.payment && latestPayment && !usableSource && paymentProposal(result.payment.line, context.recordedPayments) === 'adjust') {
    warnings.push(
      `O pagamento registrado da fatura de ${monthKey(context.previousKey)} saiu de uma conta que não está mais disponível: escolha a conta de origem para o ajuste.`,
    );
  }
  const collapse = result.payment && collapseWarning(context.recordedPayments, monthKey(context.previousKey));
  if (collapse && paymentProposal(result.payment!.line, context.recordedPayments) === 'adjust') warnings.push(collapse);
  const paymentDtoNow = paymentDto(result, context.recordedPayments, month, usableSource, context.paymentBeforeSheet, context.previousInvoiceCents, context.previousKey);
  if (paymentDtoNow?.exceedsInvoice) {
    warnings.push(
      `O pagamento de ${formatBRL(paymentDtoNow.amount)} em ${formatDay(paymentDtoNow.date)} é maior que a fatura de ${paymentDtoNow.invoiceMonthKey} no Prumo (${formatBRL(paymentDtoNow.invoiceAmount!)}): pode ser de outra fatura ou haver compras faltando. Ele vem desmarcado; confira antes de registrar.`,
    );
  }
  if (paymentDtoNow?.proposal === 'adjust') {
    warnings.push(
      `O pagamento de ${formatBRL(paymentDtoNow.amount)} do OFX difere do registrado no Prumo: ajustar desfaz o pagamento registrado da fatura de ${paymentDtoNow.invoiceMonthKey} e registra outro com o valor e a data do OFX. Por isso vem desmarcado; marque se quiser ajustar.`,
    );
  }
  if (context.recordedPayments.length > 1 && result.payment && paymentProposal(result.payment.line, context.recordedPayments) === 'adjust') {
    const sum = context.recordedPayments.reduce((total, p) => total + toCents(p.amount), 0) / 100;
    warnings.push(
      `A fatura de ${monthKey(context.previousKey)} tem ${context.recordedPayments.length} pagamentos registrados (soma ${formatBRL(sum)}); o ajuste os troca por um só, com o valor e a data do OFX.`,
    );
  }
  if (result.monthHasSheet && (creates.length > 0 || result.sheetOnly.length > 0)) {
    const leftoverLines = result.proposals
      .filter((p) => p.kind === 'create' || p.kind === 'reversal')
      .flatMap((p) => p.refs.map((ref) => lineByRef.get(ref)!));
    warnings.push(
      `Sobram ${formatBRL(netCents(result.sheetOnly) / 100)} na planilha e ${formatBRL(netCents(leftoverLines) / 100)} no OFX. ` +
        'As compras novas de meses cobertos pela planilha vêm desmarcadas porque a planilha pode agrupar compras de outro jeito: confira antes de importar para não duplicar.',
    );
  }

  // The closing compares with the invoice as Cartões counts it (the card's closing window), not with the statement's own
  // DTSTART..DTEND: a line the bank dated on the closing day (or any day the window leaves out) is named apart.
  const invoiceWindow = context.input.window ?? null;
  const closingPeriod = invoiceWindow ?? period;
  const closingEndInclusive = invoiceWindow ? false : statement.lines.some((l) => l.kind !== 'payment' && l.date === period.end);
  const storedInPeriod = storedRows(
    await prisma.transaction.findMany({
      where: {
        householdId: account.householdId,
        accountId: account.id,
        attachmentUrl: null,
        date: { gte: utcDay(closingPeriod.start), lte: utcDay(closingPeriod.end) },
      },
      select: CARD_ROW_SELECT,
    }),
  );
  // An installment an earlier import recorded on the bank's day (before the invoice window, the old rule): the line is reconciled with a
  // row that sits in a past invoice, so the difference of this closing comes from it. Named, so it is not a mystery.
  const oldInstallments = statement.lines
    .map((l, i) => ({ line: l, id: result.lines[i]?.status === 'reconciled' ? result.lines[i]!.transactionId : null }))
    .filter((x): x is { line: CardOfxStatementLine; id: string } => x.id !== null && x.line.kind === 'purchase' && x.line.installment !== null);
  if (oldInstallments.length > 0 && invoiceWindow) {
    const rows = await prisma.transaction.findMany({
      where: { householdId: account.householdId, accountId: account.id, id: { in: oldInstallments.map((x) => x.id) } },
      select: { id: true, date: true },
    });
    const dayById = new Map(rows.map((r) => [r.id, storedDateString(r.date)]));
    const stale = oldInstallments.filter((x) => {
      const day = dayById.get(x.id);
      return day !== undefined && day < invoiceWindow.start;
    });
    if (stale.length > 0) {
      warnings.push(
        stale
          .slice(0, 5)
          .map((x) => `a parcela ${x.line.installment!.number}/${x.line.installment!.total} (${x.line.merchant}) foi gravada em ${formatDay(dayById.get(x.id)!)} por uma importação anterior, numa fatura passada`)
          .join('; ') + '; por isso ela não entra no total desta fatura. Mude a data do lançamento para dentro da fatura se quiser que conte aqui.',
      );
    }
  }
  const closing = computeClosing({
    period: closingPeriod,
    endInclusive: closingEndInclusive,
    ofxTotalCents,
    lines: statement.lines,
    result: checked,
    stored: storedInPeriod,
  });
  const check = buildCardOfxCheck({
    lines: statement.lines,
    result: checked,
    stored: storedInPeriod,
    period: closingPeriod,
    endInclusive: closingEndInclusive,
    statementTotal: ofxTotalCents / 100,
    prumoTotal: closing.recordedTotal,
  });
  await readRefundOrigins(check, statement.lines, account);

  // Lines inside the statement's own period that the card's window leaves out: the bank and the card disagree on the closing day.
  const outside = statement.lines.filter(
    (l) => l.kind !== 'payment' && !(l.date >= closingPeriod.start && l.date < closingPeriod.end) && l.date >= period.start && l.date <= period.end,
  );
  if (invoiceWindow && outside.length > 0) {
    warnings.push(
      `${outside.length} linha(s) do OFX (${formatBRL(netCents(outside) / 100)} líquidos) caem fora da janela da fatura no Prumo (${formatDay(closingPeriod.start)} a ${formatDay(shiftIsoDay(closingPeriod.end, -1))}, pelo dia de fechamento do cartão): ` +
        `${outside.slice(0, 5).map((l) => `${l.memo} em ${formatDay(l.date)}`).join('; ')}. O Prumo conta essas linhas na fatura vizinha, então o total desta fatura no Prumo fica abaixo do total do OFX; se o banco fechou em outro dia, ajuste o dia de fechamento do cartão.`,
    );
  }

  return {
    accountId: account.id,
    householdId: account.householdId,
    month,
    monthKey: monthKey(month),
    monthSource,
    period,
    ofxTotal: ofxTotalCents / 100,
    ledgerBalance: statement.balance === null ? null : -statement.balance,
    lines,
    proposals,
    sheetOnly: result.sheetOnly.map(toTransactionRef),
    payment: paymentDto(result, context.recordedPayments, month, usableSource, context.paymentBeforeSheet, context.previousInvoiceCents, context.previousKey),
    closing,
    categoryMap: await buildCardCategoryMap(account.householdId, createLines),
    totals: {
      lines: lines.length,
      reconciled: lines.filter((l) => l.status === 'reconciled').length,
      proposals: proposals.length,
      create: creates.length,
      sheetOnly: result.sheetOnly.length,
    },
    warnings,
    check,
  };
}

// ---------------------------------------------------------------------------
// Confirm: validation
// ---------------------------------------------------------------------------

/** 'YYYY-MM' -> month. @throws CARD_OFX_PREVIEW_STALE (400) on anything else. */
export function parseMonthKey(key: string): MaxFinMonth {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
  if (!match) throw new CodedError('CARD_OFX_PREVIEW_STALE', `Invalid monthKey "${key}" (expected YYYY-MM)`);
  return { year: Number(match[1]), month: Number(match[2]) };
}

/**
 * The client echoes the preview's lines; everything about a line is derived from its fitid, date, signed amount
 * and memo, so derive it again and reject what does not match (a client bug or a tampered request), before any
 * write. Identical lines must carry the refs the parser numbers them with.
 */
export function validateConfirmLines(lines: CardOfxConfirmLine[]): CardOfxStatementLine[] {
  const byContent = new Map<string, { refs: string[]; line: CardOfxConfirmLine }>();
  const seen = new Set<string>();
  assertNoNul(lines);
  for (const l of lines) {
    if (seen.has(l.ref)) throw new CodedError('CARD_OFX_PREVIEW_STALE', `Duplicate ref in lines: ${l.ref}`);
    seen.add(l.ref);
    try {
      parseLocalDateString(l.date);
    } catch {
      throw new CodedError('CARD_OFX_PREVIEW_STALE', `Line ${l.ref}: invalid date "${l.date}"`);
    }
    const signed = l.type === 'EXPENSE' ? -l.amount : l.amount;
    const kind = classifyCardOfxLine(l.memo, signed);
    const installment = installmentFromMemo(l.memo);
    const consistent =
      toCents(l.amount) > 0 &&
      kind === l.kind &&
      cardOfxLineType(kind) === l.type &&
      merchantFromMemo(l.memo) === l.merchant &&
      (installment === null
        ? l.installment === null
        : l.installment !== null && l.installment.number === installment.number && l.installment.total === installment.total);
    if (!consistent) throw new CodedError('CARD_OFX_PREVIEW_STALE', `Line ${l.ref} does not match its memo, amount and type`);
    const key = cardOfxContentKey(l.fitid, l.memo, signed, l.date);
    const entry = byContent.get(key) ?? { refs: [], line: l };
    entry.refs.push(l.ref);
    byContent.set(key, entry);
  }
  for (const { refs, line } of byContent.values()) {
    const signed = line.type === 'EXPENSE' ? -line.amount : line.amount;
    const expected = refs.map((_, i) => cardOfxRef(line.fitid, line.memo, signed, line.date, i + 1)).sort();
    const sent = [...refs].sort();
    if (expected.some((ref, i) => ref !== sent[i])) {
      throw new CodedError('CARD_OFX_PREVIEW_STALE', `Line ${refs[0]} does not carry the ref of its content`);
    }
  }
  return lines.map((l) => ({
    ref: l.ref,
    fitid: l.fitid,
    date: l.date,
    amount: toCents(l.amount) / 100,
    type: l.type,
    kind: l.kind,
    memo: l.memo,
    merchant: l.merchant,
    installment: l.installment ? { number: l.installment.number, total: l.installment.total } : null,
  }));
}

/** Group ids the client selected; each must be a group id whose refs all came in the lines. */
export function parseSelectedGroups(groups: string[], lineRefs: ReadonlySet<string>): string[] {
  const unique = Array.from(new Set(groups));
  for (const group of unique) {
    const parsed = parseGroupId(group);
    if (!parsed) throw new CodedError('CARD_OFX_PREVIEW_STALE', `Malformed group id: ${group.slice(0, 200)}`);
    const missing = parsed.refs.find((ref) => !lineRefs.has(ref));
    if (missing) throw new CodedError('CARD_OFX_PREVIEW_STALE', `Group ${group.slice(0, 200)} covers ${missing}, which is not in lines`);
  }
  return unique;
}

// ---------------------------------------------------------------------------
// Confirm: writes
// ---------------------------------------------------------------------------

type PaymentPlan =
  | { kind: 'none' }
  | { kind: 'create'; line: CardOfxStatementLine; sourceAccountId: string }
  | { kind: 'adjust'; line: CardOfxStatementLine; sourceAccountId: string; recorded: RecordedPayment[]; description: string };

/** Decide (and validate, before any write) what the confirm does with the previous invoice's payment. */
async function planPayment(
  input: CardOfxConfirmRequest['payment'],
  result: ReconcileResult,
  recorded: RecordedPayment[],
  householdId: string,
  invoiceMonth: MaxFinMonth,
  beforeSheet: boolean,
): Promise<PaymentPlan> {
  if (!input?.apply || !result.payment || beforeSheet) return { kind: 'none' };
  const { line } = result.payment;
  const proposal = paymentProposal(line, recorded);
  if (proposal === 'ok') return { kind: 'none' };
  if (proposal === 'create') {
    const source = await requestedSource(input.sourceAccountId, householdId, 'no payment is recorded for that invoice');
    return { kind: 'create', line, sourceAccountId: source };
  }
  // Adjust: undo and pay again from the account of the recorded payment, or from the request's when it has none
  // (or it is no longer usable).
  const latest = recorded[0]!;
  const source =
    (await usableRecordedSource(latest, householdId)) ??
    (await requestedSource(input.sourceAccountId, householdId, 'the recorded payment has no usable source account'));
  return { kind: 'adjust', line, sourceAccountId: source, recorded, description: latest.description || paymentDescription(invoiceMonth) };
}

/** The recorded payment's account when it can still pay an invoice (active, of the household, not a card). */
async function usableRecordedSource(payment: RecordedPayment, householdId: string): Promise<string | null> {
  if (!payment.accountId) return null;
  return (await payingAccount(payment.accountId, householdId)) === 'ok' ? payment.accountId : null;
}

/** The request's payment.sourceAccountId, validated. @throws CARD_OFX_PAYMENT_ACCOUNT_REQUIRED, ACCOUNT_SOURCE_UNAVAILABLE or INVOICE_PAY_FROM_CARD (400) when missing or unusable. */
async function requestedSource(sourceAccountId: string | undefined, householdId: string, why: string): Promise<string> {
  if (!sourceAccountId) throw new CodedError('CARD_OFX_PAYMENT_ACCOUNT_REQUIRED', `payment.sourceAccountId is required: ${why}.`);
  const status = await payingAccount(sourceAccountId, householdId);
  if (status === 'missing') throw new CodedError('ACCOUNT_SOURCE_UNAVAILABLE', 'payment.sourceAccountId: account not found or inactive in this household.');
  if (status === 'credit') throw new CodedError('INVOICE_PAY_FROM_CARD', 'payment.sourceAccountId: an invoice cannot be paid from a credit card.');
  return sourceAccountId;
}

/**
 * A write lost a race and wrote nothing: P2002, another confirm recorded a ref first; P2003 (the refs' foreign key) or
 * P2025, the target was deleted after the recompute.
 */
export function isAlreadyTakenOrGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return isUniqueViolation(error) || code === 'P2003' || code === 'P2025';
}

/** The transaction service's NotFoundError (404) or Prisma's P2025: the row to update is gone. */
export function isNotFound(error: unknown): boolean {
  const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
  return code === 'NOT_FOUND' || code === 'P2025' || statusCode === 404;
}

/** Record the refs and rewrite the target in one database transaction; false when that lost a race (nothing written). */
async function claimAndUpdate(
  householdId: string,
  proposal: ReconcileProposal,
  data: { date: Date; description: string; notes: string | null },
): Promise<boolean> {
  const target = proposal.target!;
  try {
    await prisma.$transaction([
      prisma.transactionExternalRef.createMany({
        data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
      }),
      prisma.transaction.update({ where: { id: target.id }, data }),
    ]);
    return true;
  } catch (error) {
    if (isAlreadyTakenOrGone(error)) return false;
    throw error;
  }
}

/** P50 03: the reference Open Finance gives a transaction (`pluggy:<line id>`); it is not a line of any statement. */
const BANK_LINE_REF_PREFIX = 'pluggy:';

/**
 * The external refs that make a row "already taken" by a statement: every ref but the bank line's (`pluggy:`), which a
 * purchase confirmed from an Open Finance capture carries from the start (P50 02/03) and the statement still has to pair.
 */
function statementRefsOf(transactionId: string): Prisma.TransactionExternalRefWhereInput {
  return { transactionId, NOT: { ref: { startsWith: BANK_LINE_REF_PREFIX } } };
}

/**
 * The statement refs of an exact pair's row that belong to another line. Refs of the same FITID do not count (P50 16): the
 * bank listed the line again on another day, and the row it already holds gets the new ref beside the old one.
 */
function otherLineRefsOf(proposal: ReconcileProposal): Prisma.TransactionExternalRefWhereInput {
  const sameFitid = [...new Set(proposal.refs.map((ref) => ref.split(':')[1] ?? ''))].map((token) => ({ ref: { startsWith: `ofx:${token}:` } }));
  return { transactionId: proposal.target!.id, NOT: [{ ref: { startsWith: BANK_LINE_REF_PREFIX } }, ...sameFitid] };
}

/**
 * Merge: the first sheet row stays as the bank line (amount, date, description), the other rows are deleted and their
 * detail is in the notes. One database transaction records the refs (the line's, and the sourceRef of every absorbed
 * row, so a re-imported workbook does not bring them back), rewrites the kept row and deletes the others. The sum of
 * the rows equals the bank amount and all of them are paid, so the card balance does not move and the transaction
 * service's balance bookkeeping is not needed. False when that lost a race or the stored rows changed (nothing written).
 */
async function applyMerge(householdId: string, cardId: string, proposal: ReconcileProposal, amount: number): Promise<boolean> {
  const target = proposal.target!;
  const absorbed = proposal.absorbed;
  const rows = [target, ...absorbed];
  if (rows.some((row) => row.type !== 'EXPENSE' || !row.paid) || rows.reduce((total, row) => total + toCents(row.amount), 0) !== toCents(amount)) {
    return false;
  }
  const data = { ...targetData(proposal), amount };
  const absorbedRefs = absorbed.map((row) => row.sourceRef).filter((ref): ref is string => !!ref);
  try {
    await prisma.$transaction(async (tx) => {
      // Shares or settlements that appeared since the preview: refuse (rollback), checked under the row locks.
      await lockRowsOrThrowIfLinked(tx, rows.map((row) => row.id));
      // Same rows, same amounts, still paid expenses on this card: otherwise nothing is written (rollback).
      const kept = await tx.transaction.updateMany({
        where: { id: target.id, householdId, accountId: cardId, type: TransactionType.EXPENSE, paid: true, amount: target.amount },
        data,
      });
      if (kept.count !== 1) throw new MergeConflict();
      await tx.transactionExternalRef.createMany({
        data: [...proposal.refs, ...absorbedRefs].map((ref) => ({ householdId, transactionId: target.id, ref })),
      });
      const removed = await tx.transaction.deleteMany({
        where: {
          householdId,
          accountId: cardId,
          OR: absorbed.map((row) => ({ id: row.id, type: TransactionType.EXPENSE, paid: true, amount: row.amount })),
        },
      });
      if (removed.count !== absorbed.length) throw new MergeConflict();
    });
    return true;
  } catch (error) {
    if (error instanceof MergeConflict || error instanceof LinkedRowError || isAlreadyTakenOrGone(error)) return false;
    throw error;
  }
}

/** A row has shares or a settlement: it must be neither merged nor deleted by the import tools. */
export class LinkedRowError extends Error {
  constructor() {
    super('The row has shares or a settlement');
  }
}

/**
 * Lock the rows (FOR UPDATE: a share or settlement being created for one waits for this transaction) and count what
 * hangs on them. Run inside the transaction that deletes them, so the check and the delete cannot be split by a
 * concurrent share.
 * @throws LinkedRowError when any of the rows has a share or a settlement.
 */
export async function lockRowsOrThrowIfLinked(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT id FROM transactions WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
  const [shares, settlements] = await Promise.all([
    tx.transactionShare.count({ where: { transactionId: { in: ids } } }),
    tx.settlement.count({ where: { transactionId: { in: ids } } }),
  ]);
  if (shares + settlements > 0) throw new LinkedRowError();
}

class MergeConflict extends Error {
  constructor() {
    super('The rows of the merge changed meanwhile');
  }
}

function targetData(proposal: ReconcileProposal) {
  const result = proposal.result!;
  return {
    date: parseLocalDateString(result.date),
    description: result.description.slice(0, MAX_DESCRIPTION),
    notes: joinNotes(proposal.target!.notes, result.notesAppend),
  };
}

/**
 * Enrich with the strongest claim, for the kinds that can reach rows of another month or that sum several lines
 * (neighbour, group): in one database transaction the row is locked (FOR UPDATE), must still have no external ref at all
 * (a concurrent confirm that linked it first wins), and is rewritten only if it still has the state the recompute saw.
 * False when any of that fails: nothing is written.
 */
async function applyEnrichClaimed(householdId: string, cardId: string, proposal: ReconcileProposal): Promise<boolean> {
  const target = proposal.target!;
  const data = targetData(proposal);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${target.id}::uuid FOR UPDATE`;
      if ((await tx.transactionExternalRef.count({ where: statementRefsOf(target.id) })) > 0) throw new MergeConflict();
      const claimed = await tx.transaction.updateMany({
        where: {
          id: target.id,
          householdId,
          accountId: cardId,
          type: target.type,
          paid: target.paid,
          amount: target.amount,
          sourceRef: target.sourceRef,
        },
        data,
      });
      if (claimed.count !== 1) throw new MergeConflict();
      await tx.transactionExternalRef.createMany({
        data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
      });
    });
    return true;
  } catch (error) {
    if (error instanceof MergeConflict || isAlreadyTakenOrGone(error)) return false;
    throw error;
  }
}

/**
 * Enrich a transaction confirmed from a notification: like applyEnrichClaimed (row locked FOR UPDATE, no external ref
 * yet, still the state the recompute saw, refs recorded in the same database transaction), except that the amount is
 * compared after the lock, in cents. A double in a `where` on the numeric column can miss the row on a real database
 * (64.9 does), and the row is locked, so reading it and comparing is just as safe.
 */
async function applyEnrichNotification(householdId: string, cardId: string, proposal: ReconcileProposal): Promise<boolean> {
  const target = proposal.target!;
  const data = targetData(proposal);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${target.id}::uuid FOR UPDATE`;
      if ((await tx.transactionExternalRef.count({ where: otherLineRefsOf(proposal) })) > 0) throw new MergeConflict();
      const [row] = await tx.transaction.findMany({
        where: { id: target.id, householdId, accountId: cardId, type: target.type, paid: target.paid, sourceRef: target.sourceRef },
        select: { amount: true },
      });
      if (!row || toCents(row.amount.toNumber()) !== toCents(target.amount)) throw new MergeConflict();
      await tx.transaction.update({ where: { id: target.id }, data });
      await tx.transactionExternalRef.createMany({
        data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
      });
    });
    return true;
  } catch (error) {
    if (error instanceof MergeConflict || isAlreadyTakenOrGone(error)) return false;
    throw error;
  }
}

/**
 * Near amount: the sheet row adopts the BANK amount (a few cents of difference), so the card balance and limit must
 * move by exactly that difference: the update goes through the transaction service, whose transaction claims and
 * locks the row, adjusts the balance, recalculates the card limit — and, through the hook, requires that the row has
 * no external ref yet, is still the row the recompute saw, and records the line's ref in the same transaction.
 */
async function applyNear(householdId: string, cardId: string, proposal: ReconcileProposal, bankAmount: number): Promise<boolean> {
  const target = proposal.target!;
  const data = targetData(proposal);
  try {
    await updateTransaction(
      target.id,
      householdId,
      { amount: bankAmount, description: data.description, date: data.date, notes: data.notes },
      {
        beforeWrite: async (tx) => {
          const same = await tx.transaction.count({
            where: {
              id: target.id,
              householdId,
              accountId: cardId,
              type: target.type,
              paid: target.paid,
              amount: target.amount,
              sourceRef: target.sourceRef,
            },
          });
          if (same !== 1) throw new MergeConflict();
          if ((await tx.transactionExternalRef.count({ where: statementRefsOf(target.id) })) > 0) throw new MergeConflict();
          // A share or a settlement that appeared since the preview: refuse (rollback), checked under the row lock.
          await lockRowsOrThrowIfLinked(tx, [target.id]);
          await tx.transactionExternalRef.createMany({
            data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
          });
        },
      },
    );
    return true;
  } catch (error) {
    if (error instanceof MergeConflict || error instanceof LinkedRowError || isAlreadyTakenOrGone(error) || isNotFound(error) || (error as { statusCode?: number })?.statusCode === 409) return false;
    throw error;
  }
}

/**
 * A recurrence occurrence (generated by the job, no sourceRef) takes the real charge of the statement line: its amount
 * and date go through the transaction service (it keeps its description, the bank's name goes to the notes), whose transaction locks the row and moves the card balance
 * by the difference of a paid row, and the recurrence follows the new amount when it asks to (the same rule as editing
 * the occurrence by hand). In the same database transaction, after the lock: the row must still exist on the card, be
 * the state the recompute saw (type, paid flag, no sourceRef, still tied to the same recurrence, amount equal in
 * cents), have no external ref at all and no share or settlement; then the line's refs are recorded.
 * False when any of that fails: nothing is written.
 */
async function applyEnrichRecurrence(householdId: string, cardId: string, proposal: ReconcileProposal, bankAmount: number): Promise<boolean> {
  const target = proposal.target!;
  const data = targetData(proposal);
  try {
    await updateTransaction(
      target.id,
      householdId,
      { amount: bankAmount, description: data.description, date: data.date, notes: data.notes },
      {
        beforeWrite: async (tx) => {
          const [row] = await tx.transaction.findMany({
            where: { id: target.id, householdId, accountId: cardId, type: target.type, paid: target.paid, sourceRef: null },
            select: { amount: true, recurringTransactionId: true },
          });
          if (!row || row.recurringTransactionId !== (target.recurringTransactionId ?? null)) throw new MergeConflict();
          if (toCents(row.amount.toNumber()) !== toCents(target.amount)) throw new MergeConflict();
          if ((await tx.transactionExternalRef.count({ where: statementRefsOf(target.id) })) > 0) throw new MergeConflict();
          await lockRowsOrThrowIfLinked(tx, [target.id]);
          await tx.transactionExternalRef.createMany({
            data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
          });
        },
        inTransaction: async (tx) => {
          await followLastAmountInTx(
            tx,
            { id: target.id, householdId, recurringTransactionId: target.recurringTransactionId ?? null, date: parseLocalDateString(target.date), amount: target.amount },
            { amount: bankAmount, date: data.date },
          );
        },
      },
    );
    return true;
  } catch (error) {
    if (error instanceof MergeConflict || error instanceof LinkedRowError || isAlreadyTakenOrGone(error) || isNotFound(error) || (error as { statusCode?: number })?.statusCode === 409) return false;
    throw error;
  }
}

/** Enrich a sheet row (exact, plan or sum). */
async function applyEnrich(householdId: string, proposal: ReconcileProposal): Promise<boolean> {
  return claimAndUpdate(householdId, proposal, targetData(proposal));
}

/**
 * The real line replaces a stored future installment (a placeholder the importer generated): its date, memo, amount
 * and paid flag (true) go to the future.
 */
async function applyConsumeFuture(householdId: string, proposal: ReconcileProposal, amount: number): Promise<boolean> {
  const data = targetData(proposal);
  const target = proposal.target!;
  if (target.paid && toCents(target.amount) === toCents(amount)) return claimAndUpdate(householdId, proposal, data);
  // A new amount or the paid flag moves the card balance: claim the refs, then go through the transaction service.
  try {
    await prisma.transactionExternalRef.createMany({
      data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
    });
  } catch (error) {
    if (isAlreadyTakenOrGone(error)) return false;
    throw error;
  }
  try {
    await updateTransaction(target.id, householdId, { ...data, amount, paid: true });
  } catch (error) {
    await prisma.transactionExternalRef.deleteMany({ where: { householdId, transactionId: target.id, ref: { in: proposal.refs } } });
    // The row was deleted after the claim, or changed under another request (409): nothing consumed, like a lost race.
    if (isNotFound(error) || (error as { statusCode?: number })?.statusCode === 409) return false;
    throw error;
  }
  return true;
}

/** Category of an advance payment credit (the same the sheet gives its "Pagamento recebido" rows). */
const ADVANCE_PAYMENT_CATEGORY = 'OTHER_INCOME';

interface CreateContext {
  householdId: string;
  card: ResolvedCardAccount;
  month: MaxFinMonth;
  userId?: string;
  categories: LineCategories;
  lineByRef: ReadonlyMap<string, CardOfxStatementLine>;
  lineOrder: ReadonlyMap<string, number>;
  /** Partial credit ref -> the purchase it comes from (create proposals of a refund with one clear candidate). */
  originOf: ReadonlyMap<string, NonNullable<ReconcileProposal['origin']>>;
  /** P50 12: credit ref -> the purchase the user linked it to (`refundOf`), recorded with `refundOfTransactionId`. */
  refundOf?: ReadonlyMap<string, RefundLink>;
  /** The card's invoice window of the statement month (Cartões' rule); null without a closing or due day. */
  window: { start: string; end: string } | null;
}

/**
 * Create one card transaction per line of the proposal (purchase = EXPENSE, credits = INCOME), recording each ref.
 * A line whose ref is already used elsewhere is left alone (the transaction just created is removed again).
 * Returns the transactions created with the ref of their line.
 */
async function createLines(ctx: CreateContext, refs: string[], fixedCategory?: string): Promise<Array<{ id: string; ref: string }>> {
  const created: Array<{ id: string; ref: string }> = [];
  const ordered = [...refs].sort((a, b) => ctx.lineOrder.get(a)! - ctx.lineOrder.get(b)!);
  for (const ref of ordered) {
    const line = ctx.lineByRef.get(ref)!;
    const installment = line.kind === 'purchase' ? line.installment : null;
    // An installment the bank dated on the original purchase day (before the invoice window) is recorded on the window's first day, so
    // it stays in the invoice its statement closes (the same day the closing counts it on).
    const recordedDay = installment && ctx.window && line.date < ctx.window.start ? ctx.window.start : line.date;
    // A partial credit ties to its purchase: its category (the credit offsets that spending) and a note saying where it came from.
    // P50 12: a credit the user linked to a purchase takes that purchase (its category); the partial-credit note would name another one.
    const link = fixedCategory === undefined ? ctx.refundOf?.get(ref) : undefined;
    const origin = fixedCategory === undefined && !link ? ctx.originOf.get(ref) : undefined;
    const originLine = origin?.ref ? ctx.lineByRef.get(origin.ref) : undefined;
    const originCategory = link ? link.categoryName : origin ? (origin.categoryName ?? (originLine ? ctx.categories.categoryNameFor(originLine) : null)) : null;
    let transactionId: string;
    try {
      const transaction = await createTransaction(
        {
          householdId: ctx.householdId,
          accountId: ctx.card.id,
          type: line.type === 'INCOME' ? TransactionType.INCOME : TransactionType.EXPENSE,
          categoryName: fixedCategory ?? originCategory ?? ctx.categories.categoryNameFor(line),
          amount: line.amount,
          description: line.memo.slice(0, MAX_DESCRIPTION),
          ...(origin ? { notes: clampText(`Crédito parcial de ${origin.description} (${formatBRL(origin.amount)} em ${formatDay(origin.date)})`, MAX_NOTES) } : {}),
          // The bank day of an installment that is the purchase day (installment 1, or dated before the window) is kept, so a later statement can
          // check the series against it.
          ...(installment && purchaseDayKnown(line, ctx.window) ? { notes: originNote(line.date) } : {}),
          date: parseLocalDateString(recordedDay),
          paid: true,
          isSplit: false,
          sourceRef: line.ref,
          // The credit of a purchase (not the payment of the invoice, not the early-payment discount) is a refund
          ...(line.kind === 'refund' ? { isRefund: true } : {}),
          ...(link ? { refundOfTransactionId: link.transactionId } : {}),
          ...(installment
            ? { installmentId: ofxPlanId(line.fitid), installmentNumber: installment.number, totalInstallments: installment.total }
            : {}),
        },
        ctx.userId,
      );
      transactionId = transaction.id;
    } catch (error) {
      // The sourceRef is unique per household: a concurrent confirm created this line first.
      if (isUniqueViolation(error)) continue;
      throw error;
    }
    try {
      await prisma.transactionExternalRef.create({ data: { householdId: ctx.householdId, transactionId, ref: line.ref } });
      created.push({ id: transactionId, ref: line.ref });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // The ref was reconciled with another transaction meanwhile: this one would be a duplicate.
      await deleteTransaction(transactionId, ctx.householdId);
    }
  }
  return created;
}

/**
 * Record the refs of lines that matched a transaction the generic importer stored. A repeated ref is skipped, and
 * when one of those transactions was deleted meanwhile (its foreign key fails the whole statement) the others are
 * recorded one by one: this runs after the groups were applied and must not fail the confirm.
 */
async function recordLegacyRefs(householdId: string, items: Array<{ transactionId: string; ref: string }>): Promise<void> {
  if (items.length === 0) return;
  try {
    await prisma.transactionExternalRef.createMany({
      data: items.map((item) => ({ householdId, ...item })),
      skipDuplicates: true,
    });
  } catch (error) {
    if (!isAlreadyTakenOrGone(error)) throw error;
    for (const item of items) {
      try {
        await prisma.transactionExternalRef.create({ data: { householdId, ...item } });
      } catch (itemError) {
        if (!isAlreadyTakenOrGone(itemError)) throw itemError;
      }
    }
  }
}

/** Future installments of a new purchase, one per following month, like the monthly sheet's (`<ref>:f<i>`). */
async function createFutureInstallments(ctx: CreateContext, proposal: ReconcileProposal): Promise<string[]> {
  if (proposal.futureNumbers.length === 0 || !proposal.futureBaseRef) return [];
  const base = ctx.lineByRef.get(proposal.futureBaseRef)!;
  const { number: last, total } = base.installment!;
  // P31: the dates come from the common rule, one month after each other from the date of the line the bank showed
  // (installment 1: the purchase day; installment 2 on: the closing day of its statement, the way the issuer dates them).
  // The plan continues from the day the installment N was RECORDED (an installment the bank dated before the window sits on the
  // window's first day), with the card's closing day, so no installment lands in a past invoice or twice in one.
  const recorded = last >= 1 && ctx.window && base.date < ctx.window.start ? ctx.window.start : base.date;
  const dates = installmentDates(parseLocalDateString(recorded), total - last + 1, effectiveClosingDay(ctx.card));
  const created: string[] = [];
  for (const n of proposal.futureNumbers) {
    const offset = n - last;
    try {
      const transaction = await createTransaction(
        {
          householdId: ctx.householdId,
          accountId: ctx.card.id,
          type: TransactionType.EXPENSE,
          categoryName: ctx.categories.categoryNameFor(base),
          amount: base.amount,
          description: futureInstallmentMemo(base.memo, n, total).slice(0, MAX_DESCRIPTION),
          date: dates[offset]!,
          notes: `parcela futura gerada na importação do OFX da fatura ${monthKey(ctx.month)}${purchaseDayKnown(base, ctx.window) ? `; ${originNote(base.date)}` : ''}`,
          paid: true,
          isSplit: false,
          sourceRef: `${base.ref}:f${offset}`,
          installmentId: ofxPlanId(base.fitid),
          installmentNumber: n,
          totalInstallments: total,
        },
        ctx.userId,
      );
      created.push(transaction.id);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return created;
}

/** The bank day of an installment line is the purchase day: installment 1, or dated before the invoice window (the original day). */
function purchaseDayKnown(line: CardOfxStatementLine, window: { start: string; end: string } | null): boolean {
  if (!line.installment) return false;
  return line.installment.number === 1 || (window !== null && line.date < window.start);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function applyPayment(
  plan: PaymentPlan,
  householdId: string,
  card: ResolvedCardAccount,
  invoiceMonth: MaxFinMonth,
  warnings: string[],
): Promise<CardOfxConfirmResponse['payment']> {
  if (plan.kind === 'none') return null;
  const month = monthKey(invoiceMonth);
  const payWith = (input: { sourceAccountId: string; amount: number; description: string; paymentDate: Date }) =>
    payCreditCardInvoice({ householdId, accountId: card.id, month, ...input });
  const paymentDate = parseLocalDateString(plan.line.date);
  const pay = (sourceAccountId: string, description: string) =>
    payWith({ sourceAccountId, amount: plan.line.amount, description, paymentDate });

  if (plan.kind === 'create') {
    const result = await pay(plan.sourceAccountId, paymentDescription(invoiceMonth));
    return { action: 'created', transactionId: result.paymentTransaction.id, amount: plan.line.amount, date: plan.line.date };
  }

  const undone: RecordedPayment[] = [];
  let result: Awaited<ReturnType<typeof pay>>;
  try {
    for (const recorded of plan.recorded) {
      await undoCreditCardPayment({ accountId: card.id, transactionId: recorded.id }, householdId);
      undone.push(recorded);
    }
    result = await pay(plan.sourceAccountId, plan.description);
  } catch (error) {
    // All or nothing: put back the payments already undone, with their own amount, date and account.
    try {
      for (const recorded of undone) {
        await payWith({
          sourceAccountId: recorded.accountId ?? plan.sourceAccountId,
          amount: recorded.amount,
          description: recorded.description || paymentDescription(invoiceMonth),
          paymentDate: parseLocalDateString(storedDateString(recorded.date)),
        });
      }
    } catch (restoreError) {
      throw new Error(
        `${errorText(error)}; and the recorded payment of the ${month} invoice could not be put back (${errorText(restoreError)}): check it`,
        { cause: error },
      );
    }
    throw error;
  }
  return { action: 'adjusted', transactionId: result.paymentTransaction.id, amount: plan.line.amount, date: plan.line.date };
}

/** Proposal kinds a line of another person can come from: a purchase made for them, a payment they made. */
const OTHER_PERSON_KINDS: ReadonlySet<ReconcileProposal['kind']> = new Set(['create', 'advance-payment']);

/** P50 12: the purchase a refund item's credit is linked to. */
interface RefundLink {
  transactionId: string;
  categoryName: string | null;
}

/**
 * P50 12: checks `refundOf` before the first write. Each group is selected, is the creation of one credit line (a refund)
 * and is not also another person's; a group that no longer exists was applied meanwhile and is skipped. Then the rules of
 * P48 01 run on what is stored now (purchase of the household, plain, the credit within what is left of it, a series as a
 * whole): a refusal comes with its own code (TRANSACTION_REFUND_OVER_PURCHASE and the others) before anything is written,
 * and createTransaction checks the ceiling again under the lock.
 */
async function resolveRefundLinks(
  entries: CardOfxConfirmRequest['refundOf'],
  selected: ReadonlySet<string>,
  proposals: ReconcileProposal[],
  lineByRef: ReadonlyMap<string, CardOfxConfirmLine>,
  otherPeople: ReadonlyMap<string, string>,
  householdId: string,
): Promise<Map<string, RefundLink>> {
  const byRef = new Map<string, RefundLink>();
  if (!entries || entries.length === 0) return byRef;
  const seen = new Set<string>();
  const wanted: Array<{ ref: string; transactionId: string; amount: number }> = [];
  for (const entry of entries) {
    if (seen.has(entry.group)) throw new CodedError('CARD_OFX_SELECTION_INVALID', 'A refund item can give back only one purchase');
    seen.add(entry.group);
    if (!selected.has(entry.group)) throw new CodedError('CARD_OFX_SELECTION_INVALID', 'The purchase of a refund (refundOf) goes with its item in the selected groups');
    if (otherPeople.has(entry.group)) throw new CodedError('CARD_OFX_SELECTION_INVALID', 'A refund item linked to a purchase cannot also belong to another person');
    const proposal = proposals.find((p) => p.group === entry.group);
    if (!proposal) continue;
    const line = proposal.kind === 'create' && proposal.refs.length === 1 ? lineByRef.get(proposal.refs[0]!) : undefined;
    if (!line || line.kind !== 'refund' || line.installment) {
      throw new CodedError('CARD_OFX_SELECTION_INVALID', 'refundOf applies to the creation of one refund line only');
    }
    wanted.push({ ref: line.ref, transactionId: entry.transactionId, amount: line.amount });
  }
  if (wanted.length === 0) return byRef;
  await prisma.$transaction(async (tx) => {
    for (const w of wanted) await assertRefundFitsInTx(tx, { householdId, purchaseId: w.transactionId, amount: w.amount });
  });
  const purchases = await prisma.transaction.findMany({
    where: { householdId, id: { in: wanted.map((w) => w.transactionId) } },
    select: { id: true, categoryName: true },
  });
  const categoryOf = new Map(purchases.map((p) => [p.id, p.categoryName ?? null]));
  for (const w of wanted) byRef.set(w.ref, { transactionId: w.transactionId, categoryName: categoryOf.get(w.transactionId) ?? null });
  return byRef;
}

/**
 * Checks `otherPeople` before the first write: each group is selected, still exists and is a new purchase or an advance
 * payment, appears once; each person is an active person of the card's household. Returns group -> personId.
 */
async function resolveOtherPeople(
  entries: CardOfxConfirmRequest['otherPeople'],
  selected: ReadonlySet<string>,
  proposals: ReconcileProposal[],
  householdId: string,
): Promise<Map<string, string>> {
  const byGroup = new Map<string, string>();
  if (!entries || entries.length === 0) return byGroup;
  const kindOf = new Map(proposals.map((p) => [p.group, p.kind]));
  for (const entry of entries) {
    if (byGroup.has(entry.group)) throw new CodedError('CARD_OFX_SELECTION_INVALID', 'A group can belong to only one person');
    if (!selected.has(entry.group)) throw new CodedError('CARD_OFX_SELECTION_INVALID', 'A line of another person must be in the selected groups');
    const kind = kindOf.get(entry.group);
    // A group that no longer exists was applied meanwhile by another confirm: it is skipped, so is its person.
    if (!kind) continue;
    if (!OTHER_PERSON_KINDS.has(kind)) {
      throw new CodedError('CARD_OFX_OTHER_PERSON_KIND', 'Only new purchases and advance payments can belong to another person');
    }
    byGroup.set(entry.group, entry.personId);
  }
  const ids = [...new Set(byGroup.values())];
  if (ids.length === 0) return byGroup;
  const people = await prisma.person.findMany({ where: { householdId, id: { in: ids } }, select: { id: true, name: true, isActive: true } });
  const found = new Map(people.map((p) => [p.id, p]));
  for (const id of ids) {
    const person = found.get(id);
    if (!person) throw new NotFoundError('Person');
    if (!person.isActive) throw new CodedError('CARD_OFX_PERSON_INACTIVE', `${person.name} is inactive: reactivate the person before assigning lines to them`, { name: person.name });
  }
  return byGroup;
}

/**
 * Split the transaction 100% to the person (THEY_OWE_ME, source 'import'), or, for a credit, record the RECEIVED
 * settlement linked to it. When that fails the transaction (and its ref) is removed again and the error goes up: a
 * line left without its person would not come back in the next preview.
 */
async function assignToPerson(
  ctx: CreateContext,
  transactionId: string,
  line: { amount: number; date: string; type: 'INCOME' | 'EXPENSE' },
  personId: string,
): Promise<void> {
  const amount = decimalFromCents(toCents(line.amount));
  try {
    if (line.type === 'INCOME') {
      await prisma.settlement.create({
        data: {
          householdId: ctx.householdId,
          personId,
          direction: 'RECEIVED',
          amount,
          date: parseLocalDateString(line.date),
          transactionId,
          note: `Pagamento antecipado da fatura ${monthKey(ctx.month)} (OFX)`,
        },
      });
    } else {
      await prisma.transactionShare.create({
        data: { householdId: ctx.householdId, transactionId, personId, amount, direction: 'THEY_OWE_ME', source: 'import' },
      });
    }
  } catch (error) {
    try {
      await deleteTransaction(transactionId, ctx.householdId);
    } catch (cleanup) {
      console.error('[card-ofx confirm] Could not remove a line whose person could not be saved:', cleanup);
    }
    throw error;
  }
}

/**
 * The statement's closing date the confirm builds the invoice window from, the one the preview used. A month chosen by hand (monthSource
 * 'override') has none: the window follows the month. A `periodEnd` must lead to the `monthKey` by the preview's own rule (400 otherwise).
 * An old client sends neither: the date is derived from the card's closing day when it has one; a card whose closing day is only
 * derived from a due day that comes before it cannot be guaranteed to match the preview, so the confirm asks for `periodEnd` (400).
 */
export function confirmClosingDate(
  request: Pick<CardOfxConfirmRequest, 'periodEnd' | 'monthSource'>,
  month: MaxFinMonth,
  card: Pick<ResolvedCardAccount, 'dueDay' | 'closingDay'>,
  lines: ReadonlyArray<{ date: string }> = [],
): string | undefined {
  if (request.monthSource === 'override') return undefined;
  if (request.periodEnd) {
    const derived = invoiceMonthFromStatement(request.periodEnd, card).month;
    if (derived.year !== month.year || derived.month !== month.month) {
      throw new CodedError('CARD_OFX_PREVIEW_STALE', `periodEnd ${request.periodEnd} does not lead to the invoice month ${monthKey(month)} (the preview's rule gives ${monthKey(derived)}).`);
    }
    return request.periodEnd;
  }
  if (card.closingDay) {
    const closingMonth = card.dueDay != null && card.dueDay > card.closingDay ? month : addMonths(month, -1);
    const lastDay = new Date(Date.UTC(closingMonth.year, closingMonth.month, 0)).getUTCDate();
    return `${String(closingMonth.year).padStart(4, '0')}-${String(closingMonth.month).padStart(2, '0')}-${String(Math.min(card.closingDay, lastDay)).padStart(2, '0')}`;
  }
  const effective = effectiveClosingDay(card);
  if (effective && card.dueDay != null && card.dueDay <= effective) {
    // No closing day configured and the due day comes before the derived closing: derive the closing date the same way, and refuse only
    // when a line sits on it or after it (the file's real closing is then another day, so the window could differ from the preview's).
    const closingMonth = addMonths(month, -1);
    const lastDay = new Date(Date.UTC(closingMonth.year, closingMonth.month, 0)).getUTCDate();
    const derived = `${String(closingMonth.year).padStart(4, '0')}-${String(closingMonth.month).padStart(2, '0')}-${String(Math.min(effective, lastDay)).padStart(2, '0')}`;
    if (lines.some((l) => l.date >= derived)) {
      throw new CodedError('CARD_OFX_PREVIEW_STALE', `periodEnd is required: a line is dated on or after ${derived}, the closing day derived for this card; send the preview's period.end.`);
    }
    return derived;
  }
  return undefined;
}

/**
 * The statement period the confirm looks for re-dated rows in (the rows a changed line leaves behind, see ReconcileInput.vanished): the
 * preview's own when the client echoes it, else from one month before the closing date (or the last line) to it, never later than the first line.
 */
function confirmPeriod(
  request: Pick<CardOfxConfirmRequest, 'periodStart' | 'periodEnd'>,
  closingDate: string | undefined,
  lines: ReadonlyArray<{ date: string }>,
): { start: string; end: string } | undefined {
  if (lines.length === 0) return undefined;
  const days = lines.map((l) => l.date).sort();
  const end = request.periodEnd ?? closingDate ?? days[days.length - 1]!;
  const monthBefore = utcDay(end);
  monthBefore.setUTCMonth(monthBefore.getUTCMonth() - 1);
  const fallback = monthBefore.toISOString().slice(0, 10);
  const start = request.periodStart ?? (fallback < days[0]! ? fallback : days[0]!);
  return { start, end: end < days[days.length - 1]! ? days[days.length - 1]! : end };
}

export interface ConfirmCardOfxParams {
  request: CardOfxConfirmRequest;
  /** Resolved (and authorized) by the route. */
  account: ResolvedCardAccount;
  userId?: string;
}

export async function confirmCardOfxImport(params: ConfirmCardOfxParams): Promise<CardOfxConfirmResponse> {
  const { request, account, userId } = params;
  const { householdId } = account;

  // Everything the client sends is checked before the first write.
  assertNoNul(request);
  const month = parseMonthKey(request.monthKey);
  const lines = validateConfirmLines(request.lines);
  const lineByRef = new Map(lines.map((l) => [l.ref, l]));
  const selected = new Set(parseSelectedGroups(request.selectedGroups, new Set(lineByRef.keys())));
  // P50 09: closing the check records refs only; a correction is a call of its own.
  if (request.refsOnly && (selected.size > 0 || (request.createInstead ?? []).length > 0 || (request.otherPeople ?? []).length > 0)) {
    throw new CodedError('CARD_OFX_SELECTION_INVALID', 'refsOnly records the refs of what matches only: selectedGroups, createInstead and otherPeople must be empty');
  }

  // Recompute on what is stored now; apply only the selected groups that still exist.
  const closingDate = confirmClosingDate(request, month, account, lines);
  const context = await loadCardContext(account, month, lines, confirmPeriod(request, closingDate, lines), request.ledgerBalance ?? null, closingDate);
  const invoiceMonth = context.previousKey;
  const result = reconcileCardOfx(context.input);
  if (request.refsOnly) return recordMatchedRefs(householdId, account.id, lines, result);
  const ticked = result.proposals.filter((p) => selected.has(p.group));
  // Possible pairs the user keeps apart: the line becomes a new purchase and the card's row is left as it is.
  const createInstead = parseSelectedGroups(request.createInstead ?? [], new Set(lineByRef.keys()));
  const apart: ReconcileProposal[] = [];
  let missingApart = 0;
  for (const group of createInstead) {
    if (selected.has(group)) throw new CodedError('CARD_OFX_SELECTION_INVALID', `Group ${group.slice(0, 200)} is both selected and kept apart (createInstead)`);
    const proposal = result.proposals.find((p) => p.group === group);
    if (!proposal) {
      missingApart += 1;
      continue;
    }
    if (proposal.reason !== 'value-differs') throw new CodedError('CARD_OFX_SELECTION_INVALID', `Group ${group.slice(0, 200)} is not a possible pair: createInstead applies to those only`);
    apart.push({ ...proposal, kind: 'create', target: null, absorbed: [], result: null, reason: null, defaultSelected: true, ambiguous: false, differenceCents: null, futureNumbers: [], futureBaseRef: null });
  }
  // A possible pair whose row cannot take another amount (split, installment, recurrence) is never "updated": 400, nothing written.
  const refused = ticked.find((p) => p.reason === 'value-differs' && p.updateBlocked);
  if (refused) {
    throw new CodedError(
      'CARD_OFX_AMOUNT_UPDATE_BLOCKED',
      `The amount of "${refused.target!.description}" cannot be updated from the statement (${updateBlockText(refused.updateBlocked!)}): create another purchase or leave it as is.`,
      { description: refused.target!.description, block: refused.updateBlocked!.kind },
    );
  }
  const toApply = [...ticked, ...apart];
  const otherPeople = await resolveOtherPeople(request.otherPeople, selected, result.proposals, householdId);
  const refundLinks = await resolveRefundLinks(request.refundOf, selected, result.proposals, lineByRef, otherPeople, householdId);
  let skipped = selected.size - ticked.length + missingApart;

  const warnings: string[] = [];
  // With several "Pagamento recebido" lines the confirm must pick the same previous-invoice payment the user saw in the
  // preview, else it would pay (or credit) the wrong amount: it applies neither the payment nor the advances unless the
  // request proves agreement (the echoed payment line) or the confirm itself has solid evidence (the echoed balance, or
  // a reference equal to the recorded payment).
  const paymentLineCount = lines.filter((l) => l.kind === 'payment').length;
  let paymentBlocked = false;
  if (paymentLineCount > 1) {
    const chosen = result.payment?.line.ref ?? null;
    if (request.paymentLineRef != null) {
      if (request.paymentLineRef !== chosen) {
        paymentBlocked = true;
        warnings.push(
          'O pagamento da fatura anterior escolhido agora é outro que o da prévia (os pagamentos recebidos desta fatura foram classificados de outro jeito): o pagamento e os antecipados não foram aplicados. Reabra a prévia.',
        );
      }
    } else if (result.paymentBasis !== 'ledger' && result.paymentBasis !== 'reference') {
      paymentBlocked = true;
      warnings.push(
        'Esta fatura tem mais de um "Pagamento recebido" e o pedido não trouxe o saldo do extrato (ledgerBalance) nem a linha do pagamento principal (paymentLineRef), ou eles não bastam para distinguir o pagamento da fatura anterior: o pagamento e os antecipados não foram aplicados. Reabra a prévia.',
      );
    }
  }
  const paymentPlan = paymentBlocked
    ? ({ kind: 'none' } as PaymentPlan)
    : await planPayment(request.payment, result, context.recordedPayments, householdId, invoiceMonth, context.paymentBeforeSheet);
  if (paymentPlan.kind === 'adjust') {
    const collapse = collapseWarning(paymentPlan.recorded, monthKey(invoiceMonth));
    if (collapse) warnings.push(collapse);
  }

  const importedLines = toApply
    .filter((p) => p.kind === 'create' || p.kind === 'reversal')
    .flatMap((p) => p.refs.map((ref) => lineByRef.get(ref)!));
  // A partial credit takes the category of the purchase it comes from: when that is a line of this file, its category is resolved too.
  const originLines = toApply
    .filter((p) => p.kind === 'create' && p.origin?.source === 'file')
    .map((p) => lineByRef.get(p.origin!.ref!)!)
    .filter((l) => l !== undefined && !importedLines.includes(l));
  const categories = await resolveLineCategories(householdId, request.categoryMap, [...importedLines, ...originLines]);
  const originOf = new Map<string, NonNullable<ReconcileProposal['origin']>>();
  for (const p of toApply) if (p.kind === 'create' && p.origin && p.refs.length === 1) originOf.set(p.refs[0]!, p.origin);
  const createContext: CreateContext = {
    householdId,
    card: account,
    month,
    userId,
    categories,
    lineByRef,
    lineOrder: new Map(lines.map((l, i) => [l.ref, i])),
    originOf,
    refundOf: refundLinks,
    window: context.input.window ?? null,
  };

  let enriched = 0;
  let absorbedRows = 0;
  let consumedFutures = 0;
  let created = 0;
  let futureInstallments = 0;
  let reversalsImported = 0;
  let advancePayments = 0;
  let sharedWithPeople = 0;
  let settlementsRecorded = 0;
  for (const proposal of toApply) {
    switch (proposal.kind) {
      case 'enrich-exact':
      case 'enrich-plan':
      case 'enrich-sum': {
        // A transaction confirmed from a notification is claimed under a row lock (no other ref, same state as seen).
        const fromNotification = (proposal.target?.sourceRef ?? '').startsWith(NOTIF_REF_PREFIX);
        const applied = fromNotification
          ? await applyEnrichNotification(householdId, account.id, proposal)
          : await applyEnrich(householdId, proposal);
        if (applied) enriched += 1;
        else skipped += 1;
        break;
      }
      case 'enrich-near':
        if (await applyNear(householdId, account.id, proposal, lineByRef.get(proposal.refs[0]!)!.amount)) enriched += 1;
        else skipped += 1;
        break;
      case 'enrich-recurrence':
        if (await applyEnrichRecurrence(householdId, account.id, proposal, lineByRef.get(proposal.refs[0]!)!.amount)) enriched += 1;
        else skipped += 1;
        break;
      case 'enrich-neighbour':
      case 'enrich-group':
        if (await applyEnrichClaimed(householdId, account.id, proposal)) enriched += 1;
        else skipped += 1;
        break;
      case 'enrich-merge':
        if (await applyMerge(householdId, account.id, proposal, lineByRef.get(proposal.refs[0]!)!.amount)) {
          enriched += 1;
          absorbedRows += proposal.absorbed.length;
        } else skipped += 1;
        break;
      case 'consume-future':
        if (await applyConsumeFuture(householdId, proposal, lineByRef.get(proposal.refs[0]!)!.amount)) consumedFutures += 1;
        else skipped += 1;
        break;
      case 'create': {
        // The future installments go first: once the line exists its group is gone, so a failure after it would
        // lose them for good, while a failure before it leaves the group to be retried (stored numbers are skipped).
        const futureIds = await createFutureInstallments(createContext, proposal);
        futureInstallments += futureIds.length;
        const ids = await createLines(createContext, proposal.refs);
        if (ids.length === 0) skipped += 1;
        else created += ids.length;
        const personId = otherPeople.get(proposal.group);
        if (personId) {
          // The purchase and each future installment: the whole amount is the person's, the holder's own share is zero.
          const base = lineByRef.get(proposal.futureBaseRef ?? proposal.refs[0]!)!;
          for (const id of futureIds) {
            await assignToPerson(createContext, id, { amount: base.amount, date: base.date, type: 'EXPENSE' }, personId);
            sharedWithPeople += 1;
          }
          for (const { id, ref } of ids) {
            await assignToPerson(createContext, id, lineByRef.get(ref)!, personId);
            sharedWithPeople += 1;
          }
        }
        break;
      }
      case 'reversal': {
        const count = (await createLines(createContext, proposal.refs)).length;
        if (count > 0) reversalsImported += count;
        else skipped += 1;
        break;
      }
      case 'advance-payment': {
        if (paymentBlocked) {
          skipped += 1;
          break;
        }
        // A credit on the card on the bank's day: the debt drops, no bank account moves (the source is unknown).
        const ids = await createLines(createContext, proposal.refs, ADVANCE_PAYMENT_CATEGORY);
        if (ids.length > 0) advancePayments += ids.length;
        else skipped += 1;
        const advancePerson = otherPeople.get(proposal.group);
        if (advancePerson) {
          for (const { id, ref } of ids) {
            await assignToPerson(createContext, id, lineByRef.get(ref)!, advancePerson);
            settlementsRecorded += 1;
          }
        }
        break;
      }
    }
  }

  // Lines the generic importer already stored: record their refs so the next preview finds them by ref.
  const legacy = result.lines
    .map((state, i) => ({ state, line: lines[i]! }))
    .filter(({ state }) => state.reconciledBy === 'legacy' && state.transactionId);
  await recordLegacyRefs(
    householdId,
    legacy.map(({ state, line }) => ({ transactionId: state.transactionId!, ref: line.ref })),
  );

  const payment = await applyPayment(paymentPlan, householdId, account, invoiceMonth, warnings);

  return {
    enriched,
    absorbedRows,
    consumedFutures,
    created,
    futureInstallments,
    reversalsImported,
    advancePayments,
    payment,
    sharedWithPeople,
    settlementsRecorded,
    skipped,
    createdCategories: categories.created,
    warnings,
    refsRecorded: 0,
  };
}

/**
 * P50 09, closing the check: the lines that match (exact pairs recomputed now, and lines the generic importer stored) get
 * their refs on the row that holds them. Nothing else is written: the row keeps its date, description, notes and amount,
 * no row is created, merged or deleted and the payment is left as it is. A row that meanwhile got the ref of another
 * statement line (or changed) is left alone and counted as skipped.
 */
async function recordMatchedRefs(householdId: string, cardId: string, lines: CardOfxStatementLine[], result: ReconcileResult): Promise<CardOfxConfirmResponse> {
  const lineByRef = new Map(lines.map((l) => [l.ref, l]));
  let refsRecorded = 0;
  let skipped = 0;
  for (const proposal of result.proposals) {
    if (!isExactPair(proposal, lineByRef)) continue;
    if (await claimRefsOnly(householdId, cardId, proposal)) refsRecorded += proposal.refs.length;
    else skipped += 1;
  }
  const legacy = result.lines
    .map((state, i) => ({ state, line: lines[i]! }))
    .filter(({ state }) => state.reconciledBy === 'legacy' && state.transactionId);
  await recordLegacyRefs(
    householdId,
    legacy.map(({ state, line }) => ({ transactionId: state.transactionId!, ref: line.ref })),
  );
  refsRecorded += legacy.length;
  return {
    enriched: 0,
    absorbedRows: 0,
    consumedFutures: 0,
    created: 0,
    futureInstallments: 0,
    reversalsImported: 0,
    advancePayments: 0,
    payment: null,
    sharedWithPeople: 0,
    settlementsRecorded: 0,
    skipped,
    createdCategories: [],
    warnings: [],
    refsRecorded,
  };
}

/**
 * The refs of an exact pair, recorded on its row under a row lock (FOR UPDATE) when the row still has no statement ref and
 * is still the row the recompute saw (type, paid flag, sourceRef, amount in cents). The row itself is not written.
 */
async function claimRefsOnly(householdId: string, cardId: string, proposal: ReconcileProposal): Promise<boolean> {
  const target = proposal.target!;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${target.id}::uuid FOR UPDATE`;
      if ((await tx.transactionExternalRef.count({ where: otherLineRefsOf(proposal) })) > 0) throw new MergeConflict();
      const [row] = await tx.transaction.findMany({
        where: { id: target.id, householdId, accountId: cardId, type: target.type, paid: target.paid, sourceRef: target.sourceRef },
        select: { amount: true },
      });
      if (!row || toCents(row.amount.toNumber()) !== toCents(target.amount)) throw new MergeConflict();
      await tx.transactionExternalRef.createMany({
        data: proposal.refs.map((ref) => ({ householdId, transactionId: target.id, ref })),
      });
    });
    return true;
  } catch (error) {
    if (error instanceof MergeConflict || isAlreadyTakenOrGone(error)) return false;
    throw error;
  }
}
