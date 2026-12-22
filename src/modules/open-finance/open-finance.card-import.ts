/**
 * Card purchases from Open Finance (P50 02; replaces decision 3 of the P25, where the card was only checked). For each
 * Pluggy card account linked to a Prumo card, the purchases paid at once (DEBIT, no installment) are handled like the
 * lines of a bank account:
 *
 * - a line already referenced (`pluggy:<id>`) or already drafted (`of:<id>`) is left alone;
 * - a line whose purchase Prumo already has on the card (an expense of the same value up to 3 days away, not in
 *   installments and not referenced to another line) only gets the reference, whatever its day;
 * - else, only from the day the card import started (`import_from` of the link, written on the first run: the past is
 *   only referenced, never drafted) and when no notification of it is waiting in the box, it becomes a PENDING capture
 *   of the 'open-finance' package (`kind: 'CARD_PURCHASE'`, the Prumo card in `accountId`).
 *
 * Purchases in installments (P50 03): Pluggy lists each installment as a line (`creditCardMetadata`). Only installment 1
 * of N may become a capture, already in N installments (the total of the purchase, the value of each one and the bill
 * month the bank gives it); confirming it creates the whole series (captures.service, confirmInInstallments). An
 * installment Prumo already has (same card, number, plan size and value, 1 cent apart) only gets the reference; the
 * installments 2 to N never become captures (a series that starts in the middle stays in the installment check, L7).
 *
 * A purchase Prumo already has that the bank shows otherwise (P50 06, capture-adjust.ts): installment 1 of N of a purchase
 * Prumo has in cash with the whole total, or a purchase of another value at the same store on the same day (one candidate
 * on each side), becomes the item "O banco mostra diferente": a capture of the line (`of:<id>`) whose reading carries
 * `adjust` (the transaction and the fix). Only for a purchase that came from a capture (`notif:`) or was typed by hand, not
 * referenced to a bank line yet; one item per purchase, ever (`adjustedTransactionIds`). The start of the card import does
 * not cut it: the purchase is already in the books, nothing new is drafted.
 *
 * The same purchase seen by the phone notification (P50 04, capture-bank-merge.ts): a line whose notification still waits
 * in the box (same card, same value or similar place) does not become a capture; the notification takes the bank data
 * (`parsed.bank`) and the line is kept as a hidden mark (`of:<id>`, DISMISSED, `mergedInto`). A PENDING line may complete a
 * notification too (marked `pending`, and taken over by another line only when its own is gone from the bank).
 *
 * Refunds (P50 07, decision 5 of the user): a CREDIT line whose text is a refund (the reading of the card OFX,
 * `classifyCardOfxLine`; "Pagamento recebido" and the discount of an early payment stay out) is handled like a purchase,
 * as an income: a refund Prumo already has (`isRefund`, same value, up to 3 days away) only gets the reference; a
 * notification of it waiting in the box takes the bank data; else it becomes a capture of kind REFUND that already points
 * to the probable purchase (`parsed.refundOf`, capture-refund-origin.ts: only with one candidate) and keeps the
 * candidates for the user to pick another one (`parsed.refundCandidates`). Confirming it links the refund (P48 01).
 *
 * PENDING lines (P50 15): Pluggy sends every purchase of the open bill as PENDING, so they are handled like the posted
 * ones, reference included (the id stays when the line is posted). Left alone: a PENDING line of a day after today and a
 * PENDING installment 2 to N. When the data change so much that Pluggy deletes the line and creates another, the new line
 * meets what the old one became (open-finance.gone-lines.ts): the transaction gets the new reference, the capture still in
 * the box follows the new line (`moves`), a dismissed one stays dismissed. A card that cannot be
 * read is reported and does not stop the import of the bank accounts. Plans only: the caller writes the rows.
 */
import type { AnalyzeLink } from './open-finance.analyze.js';
import { goneLines, type GoneDraft, type StoredDraft } from './open-finance.gone-lines.js';
import { PluggyError, type PluggyClient } from './pluggy.client.js';
import { bankMergePairs, bankOf, mergedReading, type BankFacts, type MergeBankLine, type MergeNotification } from '../captures/capture-bank-merge.js';
import { refundPurchasesOf } from '../captures/refund-purchases.js';
import { MAX_REFUND_CANDIDATES, REFUND_LOOKBACK_DAYS, originRef, refundCandidates, refundOrigin, type RefundPurchase } from '../captures/capture-refund-origin.js';
import { PURCHASE_FACTS_SELECT, type PurchaseFacts } from '../transactions/refund-link.js';
import { classifyCardOfxLine } from '../transactions/parsers/ofx-card.parser.js';
import { adjustableSource, amountBlock, type CaptureAdjust } from '../captures/capture-adjust.js';
import { samePlace } from '../captures/capture-bank-merge.js';
import { totalAdjustWithinLimit } from '../transactions/installment-replan.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far the Prumo purchase may be from the bank's day (the notification, the OFX and the bank may disagree). */
export const CARD_MATCH_DAYS = 3;
/**
 * How far an installment 2..N of Prumo may be from the bank's line of the same number: the bank and Prumo date the later
 * installments differently (the purchase day a month later, or the eve of the closing day), never more than a cycle apart.
 */
export const INSTALLMENT_MATCH_DAYS = 35;
/** Installments 1 cent apart are the same (the leftover cents of the division go to the first one, P31). */
const INSTALLMENT_TOLERANCE_CENTS = 1;
/** The most installments a capture is confirmed in (confirmCaptureSchema). */
const MAX_CAPTURE_INSTALLMENTS = 24;
const REF_PREFIX = 'pluggy:';

const SAO_PAULO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

export interface CardImportDb {
  openFinanceLink: { update(args: unknown): Promise<unknown> };
  transaction: {
    findMany(args: unknown): Promise<
      Array<{
        id: string;
        type: string;
        accountId: string | null;
        amount: unknown;
        date: Date;
        totalInstallments?: number | null;
        installmentNumber?: number | null;
        // P50 07: what the origin of a refund reads.
        description?: string | null;
        categoryName?: string | null;
        installmentId?: string | null;
        isRefund?: boolean;
        refundOfTransactionId?: string | null;
        // P50 06: which purchases may get the item "O banco mostra diferente", and whether it may take another value.
        sourceRef?: string | null;
        isSplit?: boolean | null;
        recurringTransactionId?: string | null;
        _count?: { shares?: number };
        settlement?: { id: string } | null;
      } & Partial<Omit<PurchaseFacts, 'type' | 'isRefund'>>>
    >;
  };
}

export interface CardLine {
  id: string;
  /** Prumo card. */
  accountId: string;
  cents: number;
  /** Sao Paulo day of the purchase ('YYYY-MM-DD'). */
  day: string;
  description: string;
  posted: boolean;
  cardLast4: string | null;
  /** The installment this line is (P50 03); absent for a purchase paid at once. */
  installment?: { number: number; total: number; billMonth: string | null };
  /** Cents of the whole purchase, as the bank sends it (`creditCardMetadata.totalAmount`), when it does. */
  totalCents?: number;
}

/** P50 04: a notification still waiting in the box, as the merge sees it, with its reading. */
export interface WaitingNotification extends MergeNotification {
  parsed: Record<string, unknown>;
}

/** P50 07: what a refund capture reads about its purchase. */
export interface RefundReading {
  /** The probable purchase; null when there is none or more than one. */
  refundOf: ReturnType<typeof originRef> | null;
  /** The purchases the user may pick, closest first. */
  refundCandidates: Array<ReturnType<typeof originRef>>;
}

const noOrigin = (): RefundReading => ({ refundOf: null, refundCandidates: [] });

export interface CardImportPlan {
  refRows: Array<{ householdId: string; transactionId: string; ref: string }>;
  captures: Array<{ dedupKey: string; text: string; postedAt: Date; parsed: Record<string, unknown> }>;
  /**
   * P50 04: notifications that take the bank data of a line (their new reading), and the hidden mark of the line. The caller
   * writes the reading only while the notification is still PENDING, and the mark only when it did.
   */
  merges: Array<{ notificationId: string; parsed: Record<string, unknown>; mark: { dedupKey: string; text: string; postedAt: Date; parsed: Record<string, unknown>; status: 'DISMISSED' } }>;
  /** P50 06: the items "O banco mostra diferente" (captures of a line, with `adjust`), one per purchase. */
  adjusts: Array<{ dedupKey: string; text: string; postedAt: Date; parsed: Record<string, unknown> }>;
  /** P50 15: captures still in the box whose line the bank replaced: they take the new line (only while PENDING). */
  moves: Array<{ captureId: string; capture: CardImportPlan['captures'][number] }>;
  /** P50 15: card lines the bank listed, by status (counts for the log). */
  pendingLines: number;
  postedLines: number;
  /** Card links that could not be read, with the reason (a Pluggy failure; never a key). */
  failed: Array<{ linkId: string | undefined; itemId: string; reason: string }>;
}

const ymd = (date: Date): string => date.toISOString().slice(0, 10);
const daysApart = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
const shiftDay = (day: string, days: number) => ymd(new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS));
const isFatal = (e: unknown) => e instanceof PluggyError && (e.kind === 'auth' || e.kind === 'not_configured');

export async function planCardImport(input: {
  householdId: string;
  db: CardImportDb;
  client: PluggyClient;
  cardLinks: ReadonlyArray<AnalyzeLink & { pluggyAccountId: string; accountId: string }>;
  from: string;
  today: string;
  /** Line already referenced or drafted by an earlier run. */
  handled: (lineId: string) => boolean;
  /** Prumo transactions already referenced to a bank line: never offered to another one. */
  takenTransactionIds: ReadonlySet<string>;
  /** P50 15: the bank lines each Prumo transaction is referenced to, to release it when all of them are gone. */
  bankLines?: ReadonlyMap<string, readonly string[]>;
  /** P50 15: the captures of bank lines made by earlier runs (any status). */
  drafts?: readonly StoredDraft[];
  /** P50 06: Prumo transactions that already had an item "O banco mostra diferente" (any status): never a second one. */
  adjustedTransactionIds?: ReadonlySet<string>;
  /** A notification of the same move is still waiting in the box (it takes the notification, once). */
  waitingInBox: (type: 'EXPENSE' | 'INCOME', cents: number, day: string) => boolean;
  /** P50 04: the notifications still waiting in the box that a line may complete (none already completed by a posted line). */
  notifications?: readonly WaitingNotification[];
  /** Called for each notification a line completes, before any `waitingInBox` (that notification is spoken for). */
  onMerge?: (notificationId: string) => void;
  /** The dedupKey of the capture of a bank line. */
  draftKey: (lineId: string) => string;
  /** The instant a capture of that day is posted at. */
  postedAt: (day: string) => Date;
}): Promise<CardImportPlan> {
  const { householdId, db, today } = input;
  const plan: CardImportPlan = { refRows: [], captures: [], merges: [], adjusts: [], moves: [], pendingLines: 0, postedLines: 0, failed: [] };
  const adjusted = input.adjustedTransactionIds ?? new Set<string>();
  const lines: CardLine[] = [];
  const refunds: CardLine[] = [];
  const startOf = new Map<string, string>();
  const listed = new Set<string>();
  const unread = new Set<string>();

  for (const link of input.cardLinks) {
    let rows;
    try {
      rows = await input.client.listTransactions(link.pluggyAccountId, { from: input.from, to: today });
    } catch (error) {
      if (isFatal(error) || !(error instanceof PluggyError)) throw error;
      plan.failed.push({ linkId: link.id, itemId: link.pluggyItemId, reason: error.message });
      unread.add(link.accountId);
      continue;
    }
    let start = link.importFrom ? ymd(link.importFrom) : null;
    if (!start) {
      start = today;
      await db.openFinanceLink.update({ where: { id: link.id }, data: { importFrom: new Date(`${today}T00:00:00Z`) } });
    }
    startOf.set(link.accountId, start);
    for (const t of rows) {
      listed.add(t.id);
      const posted = t.status === 'POSTED';
      if (posted) plan.postedLines++;
      else plan.pendingLines++;
      const day = t.at ? SAO_PAULO_DAY.format(new Date(t.at)) : t.date;
      // P50 15: a future installment (or anything the bank only announces) is left for when it is charged.
      if (!posted && (day > today || (t.installment && t.installment.number !== 1))) continue;
      const cents = Math.abs(Math.round(t.amount * 100));
      if (cents === 0 || input.handled(t.id)) continue;
      if (t.type === 'CREDIT' && classifyCardOfxLine(t.description, 1) === 'refund') {
        refunds.push({
          id: t.id,
          accountId: link.accountId,
          cents,
          day,
          description: t.description.trim(),
          posted,
          cardLast4: t.card?.cardLast4 ?? null,
        });
        continue;
      }
      if (t.type !== 'DEBIT') continue;
      const totalCents = t.card?.totalAmount ? Math.abs(Math.round(t.card.totalAmount * 100)) : undefined;
      lines.push({
        id: t.id,
        accountId: link.accountId,
        cents,
        day,
        description: t.description.trim(),
        posted,
        cardLast4: t.card?.cardLast4 ?? null,
        ...(t.installment ? { installment: t.installment } : {}),
        ...(totalCents ? { totalCents } : {}),
      });
    }
  }
  if (lines.length === 0 && refunds.length === 0) return plan;

  const nearest = <T extends { id: string; day: string }>(pool: T[], day: string): T | undefined =>
    pool.sort((a, b) => daysApart(a.day, day) - daysApart(b.day, day) || a.day.localeCompare(b.day) || a.id.localeCompare(b.id))[0];

  const cards = [...startOf.keys()];
  // P50 15: what earlier runs tied to a line the bank no longer lists. The first days are left out: a line and what it
  // became may be a few days apart, on both sides of the start of the listing.
  const gone = goneLines({
    bankLines: input.bankLines ?? new Map(),
    drafts: input.drafts ?? [],
    listed,
    cards: new Set(cards.filter((id) => !unread.has(id))),
    firstDay: shiftDay(input.from, CARD_MATCH_DAYS),
    waitingNotificationIds: new Set((input.notifications ?? []).map((n) => n.id)),
  });
  const free = (r: { id: string; accountId: string | null; date: Date }) =>
    !input.takenTransactionIds.has(r.id) || gone.transactionGone(r.id, r.accountId!, ymd(r.date));
  const used = new Set<string>();
  const usedDrafts = new Set<string>();
  /** The new line of a purchase whose old line is gone. True when nothing else has to be done with the line. */
  const followGone = (type: GoneDraft['type'], line: CardLine, cents: number, installments: number, build: () => CardImportPlan['captures'][number], otherValue = false): boolean => {
    const hits = gone.drafts
      .filter((d) => !usedDrafts.has(d.id) && !(d.transactionId && used.has(d.transactionId)))
      .filter((d) => d.type === type && d.accountId === line.accountId && d.installments === installments)
      .filter((d) => (otherValue ? d.status !== 'CONFIRMED' && d.day === line.day && samePlace(d.place, line.description) : d.cents === cents && daysApart(d.day, line.day) <= CARD_MATCH_DAYS));
    if (otherValue && hits.length !== 1) return false;
    const draft = nearest(hits, line.day);
    if (!draft) return false;
    usedDrafts.add(draft.id);
    if (draft.status === 'PENDING') plan.moves.push({ captureId: draft.id, capture: build() });
    else if (draft.transactionId) {
      used.add(draft.transactionId);
      plan.refRows.push({ householdId, transactionId: draft.transactionId, ref: `${REF_PREFIX}${line.id}` });
    }
    return true;
  };
  const prumo = lines.length === 0 ? [] : (
    await db.transaction.findMany({
      where: {
        householdId,
        accountId: { in: cards },
        type: 'EXPENSE',
        date: {
          gte: new Date(`${shiftDay(input.from, -CARD_MATCH_DAYS)}T00:00:00Z`),
          // The later installments of a series Prumo has are dated up to a cycle after the bank's line.
          lte: new Date(`${shiftDay(today, INSTALLMENT_MATCH_DAYS)}T00:00:00Z`),
        },
      },
      select: {
        id: true,
        type: true,
        accountId: true,
        amount: true,
        date: true,
        totalInstallments: true,
        installmentNumber: true,
        description: true,
        sourceRef: true,
        isSplit: true,
        recurringTransactionId: true,
        _count: { select: { shares: true } },
        settlement: { select: { id: true } },
      },
    })
  )
    .filter((r) => r.type === 'EXPENSE' && !!r.accountId && cards.includes(r.accountId))
    // An installment 2..N is dated up to a cycle away from its line: it is never taken for gone.
    .filter((r) => !input.takenTransactionIds.has(r.id) || ((r.installmentNumber ?? 1) === 1 && free(r)))
    .map((r) => ({
      id: r.id,
      accountId: r.accountId!,
      cents: Math.abs(Math.round(Number(r.amount) * 100)),
      day: ymd(r.date),
      total: r.totalInstallments ?? 1,
      number: r.installmentNumber ?? 1,
      description: r.description ?? '',
      adjustable: adjustableSource(r.sourceRef),
      block: amountBlock({ isSplit: r.isSplit, recurringTransactionId: r.recurringTransactionId, shares: r._count?.shares ?? 0, settlement: !!r.settlement }),
    }));
  const cash = prumo.filter((p) => p.total <= 1);
  const parts = prumo.filter((p) => p.total > 1);

  // Lines that may still become a capture, or complete a notification (P50 04), once Prumo's own purchases are paired.
  const open: Array<{ line: CardLine; series?: { total: number; installments: number; billMonth: string | null } }> = [];
  const ordered = lines.sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  for (const line of ordered) {
    const inst = line.installment;
    const pair = inst
      ? nearest(
          parts.filter(
            (p) =>
              !used.has(p.id) &&
              p.accountId === line.accountId &&
              p.total === inst.total &&
              p.number === inst.number &&
              Math.abs(p.cents - line.cents) <= INSTALLMENT_TOLERANCE_CENTS &&
              daysApart(p.day, line.day) <= (inst.number === 1 ? CARD_MATCH_DAYS : INSTALLMENT_MATCH_DAYS),
          ),
          line.day,
        )
      : nearest(
          cash.filter((p) => !used.has(p.id) && p.accountId === line.accountId && p.cents === line.cents && daysApart(p.day, line.day) <= CARD_MATCH_DAYS),
          line.day,
        );
    if (pair) {
      used.add(pair.id);
      plan.refRows.push({ householdId, transactionId: pair.id, ref: `${REF_PREFIX}${line.id}` });
      continue;
    }
    // Installments 2..N never become captures: only installment 1 opens the purchase.
    if (inst && (inst.number !== 1 || inst.total > MAX_CAPTURE_INSTALLMENTS)) continue;
    const seriesTotal = !inst ? line.cents : line.totalCents && line.totalCents >= line.cents ? line.totalCents : line.cents * inst.total;
    const series = inst ? { total: seriesTotal, installments: inst.total, billMonth: inst.billMonth } : undefined;
    if (followGone('EXPENSE', line, seriesTotal, inst?.total ?? 1, () => capture(line, series))) continue;
    if (inst) {
      const total = seriesTotal;
      // Prumo has the purchase as one expense of the whole total: no capture of a new purchase. P50 06: the item "O banco
      // mostra diferente" offers the series (only for a purchase from a capture or typed by hand).
      // P50 14: with equal installments at the bank (N x installment = total), a total a few cents off (up to 5 per
      // installment, the limit of the replan) is the same purchase too: the item carries the bank installment.
      const equalAtBank = line.cents * inst.total === total;
      const asOneAt = (p: (typeof cash)[number]) =>
        !used.has(p.id) && p.accountId === line.accountId && daysApart(p.day, line.day) <= CARD_MATCH_DAYS && (p.cents === total || (equalAtBank && totalAdjustWithinLimit(p.cents, inst.total, line.cents)));
      const asOne = cash.filter(asOneAt);
      if (asOne.length > 0) {
        const exact = asOne.filter((p) => p.cents === total);
        const pool = (exact.length > 0 ? exact : asOne).filter((p) => p.adjustable);
        const target = nearest(pool, line.day);
        if (target) {
          used.add(target.id);
          if (!adjusted.has(target.id)) {
            const bankInstallment = target.cents !== total ? { installmentAmountCents: line.cents } : {};
            plan.adjusts.push(
              adjustCapture(line, { transactionId: target.id, kind: 'INSTALLMENTS', installments: inst.total, ...bankInstallment, prumo: prumoOf(target) }, { total, installments: inst.total, billMonth: inst.billMonth }),
            );
          }
        }
        continue;
      }
      open.push({ line, series });
      continue;
    }
    open.push({ line });
  }

  // P50 04: the notification waiting in the box takes the bank data, the line becomes a hidden mark.
  // One that already took a line the bank still lists waits for nothing else (P50 15: a PENDING line keeps its id).
  const notifications = (input.notifications ?? []).filter((n) => {
    const bank = bankOf(n.parsed);
    if (!bank || !listed.has(bank.pluggyTransactionId)) return true;
    input.onMerge?.(n.id);
    return false;
  });
  const byNotification = new Map(notifications.map((n) => [n.id, n]));
  const asMergeLine = ({ line, series }: (typeof open)[number]): MergeBankLine => ({
    id: line.id,
    accountId: line.accountId,
    type: 'EXPENSE',
    cents: line.cents,
    ...(series ? { totalCents: series.total } : {}),
    day: line.day,
    place: line.description || null,
  });
  const refundSide = refunds.length > 0 ? await refundsPlan() : { open: [] as CardLine[], originOf: noOrigin };
  const refundLine = (line: CardLine): MergeBankLine => ({ id: line.id, accountId: line.accountId, type: 'INCOME', cents: line.cents, day: line.day, place: line.description || null });
  const merged = new Map(
    bankMergePairs(notifications, [...open.map(asMergeLine), ...refundSide.open.map(refundLine)]).map((p) => [p.lineId, p.notificationId]),
  );
  for (const { line, series } of open) {
    const notificationId = merged.get(line.id);
    if (notificationId) {
      const notification = byNotification.get(notificationId)!;
      const bank: BankFacts = {
        pluggyTransactionId: line.id,
        amountCents: series ? series.total : line.cents,
        date: line.day,
        ...(series ? { installments: series.installments, installmentAmountCents: line.cents, ...(series.billMonth ? { billMonth: series.billMonth } : {}) } : {}),
        ...(line.posted ? {} : { pending: true as const }),
      };
      const mark = capture(line, series);
      plan.merges.push({
        notificationId,
        parsed: mergedReading(notification.parsed, bank),
        mark: { ...mark, parsed: { ...mark.parsed, mergedInto: notificationId }, status: 'DISMISSED' },
      });
      input.onMerge?.(notificationId);
    }
  }
  // P50 07: a refund the notification of it did not take.
  for (const line of refundSide.open) {
    const notificationId = merged.get(line.id);
    const reading = refundSide.originOf(line);
    if (notificationId) {
      const notification = byNotification.get(notificationId)!;
      const bank: BankFacts = { pluggyTransactionId: line.id, amountCents: line.cents, date: line.day, ...(line.posted ? {} : { pending: true as const }) };
      const mark = refundCapture(line, reading);
      plan.merges.push({
        notificationId,
        parsed: { ...mergedReading(notification.parsed, bank), ...reading },
        mark: { ...mark, parsed: { ...mark.parsed, mergedInto: notificationId }, status: 'DISMISSED' },
      });
      input.onMerge?.(notificationId);
      continue;
    }
    if (line.day < startOf.get(line.accountId)!) continue;
    if (input.waitingInBox('INCOME', line.cents, line.day)) continue;
    plan.captures.push(refundCapture(line, reading));
  }
  // P50 15: the bank replaced a line with one of another value: the same store and day, one capture and one line.
  const replaced = new Set<string>();
  const rest = open.filter(({ line }) => !merged.has(line.id));
  for (const { line, series } of rest) {
    const alone = !rest.some((o) => o.line !== line && o.line.accountId === line.accountId && o.line.day === line.day && samePlace(o.line.description, line.description));
    if (alone && followGone('EXPENSE', line, series?.total ?? line.cents, series?.installments ?? 1, () => capture(line, series), true)) replaced.add(line.id);
  }
  // P50 06: a purchase of another value at the same store on the same day, one candidate on each side (no exact pair).
  const otherValue = (line: CardLine) =>
    cash.filter((p) => !used.has(p.id) && p.adjustable && p.accountId === line.accountId && p.day === line.day && p.cents !== line.cents && samePlace(p.description, line.description));
  const amountLines = open.filter(({ line, series }) => !series && !merged.has(line.id) && !replaced.has(line.id)).map(({ line }) => line);
  const amountTargets = new Map<string, (typeof cash)[number]>();
  for (const line of amountLines) {
    const mine = otherValue(line);
    if (mine.length !== 1) continue;
    const target = mine[0]!;
    if (amountLines.filter((other) => otherValue(other).some((p) => p.id === target.id)).length !== 1) continue;
    amountTargets.set(line.id, target);
  }
  for (const [lineId, target] of amountTargets) {
    used.add(target.id);
    if (adjusted.has(target.id)) continue;
    const line = amountLines.find((l) => l.id === lineId)!;
    plan.adjusts.push(
      adjustCapture(line, {
        transactionId: target.id,
        kind: 'AMOUNT',
        bankAmountCents: line.cents,
        ...(target.block ? { blocked: target.block } : {}),
        prumo: prumoOf(target),
      }),
    );
  }
  for (const { line, series } of open) {
    if (merged.has(line.id) || replaced.has(line.id)) continue;
    // P50 06: the line is about a purchase Prumo has (the item, or the purchase already had one): no new purchase.
    if (amountTargets.has(line.id)) continue;
    if (line.day < startOf.get(line.accountId)!) continue;
    if (series) {
      if (input.waitingInBox('EXPENSE', series.total, line.day) || input.waitingInBox('EXPENSE', line.cents, line.day)) continue;
      plan.captures.push(capture(line, series));
      continue;
    }
    if (input.waitingInBox('EXPENSE', line.cents, line.day)) continue;
    plan.captures.push(capture(line));
  }
  return plan;

  /**
   * P50 07: the refunds Prumo already has get the reference; the others stay open, each with its probable purchase. The
   * purchases are the expenses of the cards up to REFUND_LOOKBACK_DAYS before the first refund; a series of installments
   * counts once, as its installment 1, with the total of the series (P48 03); what is already refunded comes off.
   */
  async function refundsPlan(): Promise<{ open: CardLine[]; originOf: (line: CardLine) => RefundReading }> {
    const days = refunds.map((r) => r.day).sort();
    const first = days[0]!;
    const last = days[days.length - 1]!;
    const select = { id: true, accountId: true, amount: true, date: true, description: true, categoryName: true, installmentId: true, installmentNumber: true, totalInstallments: true, refundOfTransactionId: true, ...PURCHASE_FACTS_SELECT };
    const inWindow = (r: { date: Date }, from: string, to: string) => ymd(r.date) >= from && ymd(r.date) <= to;
    const rows = (
      await db.transaction.findMany({
        where: {
          householdId,
          accountId: { in: cards },
          OR: [
            { type: 'EXPENSE', date: { gte: new Date(`${shiftDay(first, -REFUND_LOOKBACK_DAYS)}T00:00:00Z`), lte: new Date(`${last}T00:00:00Z`) } },
            { type: 'INCOME', isRefund: true, date: { gte: new Date(`${shiftDay(first, -CARD_MATCH_DAYS)}T00:00:00Z`), lte: new Date(`${shiftDay(last, CARD_MATCH_DAYS)}T00:00:00Z`) } },
          ],
        },
        select,
      })
    ).filter((r) => !!r.accountId && cards.includes(r.accountId));
    const toCents = (amount: unknown) => Math.abs(Math.round(Number(amount) * 100));

    // A refund Prumo already has: the reference only (the same rule as a purchase, as an income marked isRefund).
    const typed = rows.filter((r) => r.type === 'INCOME' && r.isRefund && free(r) && inWindow(r, shiftDay(first, -CARD_MATCH_DAYS), shiftDay(last, CARD_MATCH_DAYS)));
    const open: CardLine[] = [];
    for (const line of [...refunds].sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id))) {
      const pair = typed
        .filter((r) => !used.has(r.id) && r.accountId === line.accountId && toCents(r.amount) === line.cents && daysApart(ymd(r.date), line.day) <= CARD_MATCH_DAYS)
        .sort((a, b) => daysApart(ymd(a.date), line.day) - daysApart(ymd(b.date), line.day) || a.id.localeCompare(b.id))[0];
      if (pair) {
        used.add(pair.id);
        plan.refRows.push({ householdId, transactionId: pair.id, ref: `${REF_PREFIX}${line.id}` });
        continue;
      }
      open.push(line);
    }
    if (open.length === 0) return { open, originOf: noOrigin };

    const expenses = rows.filter((r) => r.type === 'EXPENSE' && inWindow(r, shiftDay(first, -REFUND_LOOKBACK_DAYS), last));
    const purchases: RefundPurchase[] = await refundPurchasesOf(db, householdId, expenses);
    const originOf = (line: CardLine): RefundReading => ({
      refundOf: refundOrigin(line, purchases),
      refundCandidates: refundCandidates(line, purchases).slice(0, MAX_REFUND_CANDIDATES).map(originRef),
    });
    // P50 15: the new line of a refund whose old line is gone.
    return { open: open.filter((line) => !followGone('INCOME', line, line.cents, 1, () => refundCapture(line, originOf(line)))), originOf };
  }

  function prumoOf(row: { cents: number; day: string; description: string }): CaptureAdjust['prumo'] {
    return { amountCents: row.cents, date: row.day, description: row.description };
  }

  /** P50 06: the item "O banco mostra diferente": the capture of the line (what the bank says), with the fix offered. */
  function adjustCapture(line: CardLine, adjust: CaptureAdjust, series?: { total: number; installments: number; billMonth: string | null }): CardImportPlan['adjusts'][number] {
    const base = capture(line, series);
    return { ...base, parsed: { ...base.parsed, adjust } };
  }

  /** P50 07: the capture of a refund line, with its probable purchase. */
  function refundCapture(line: CardLine, reading: RefundReading): CardImportPlan['captures'][number] {
    return {
      dedupKey: input.draftKey(line.id),
      text: line.description,
      postedAt: input.postedAt(line.day),
      parsed: {
        kind: 'REFUND',
        type: 'INCOME',
        method: 'CREDIT',
        amountCents: line.cents,
        amount: line.cents / 100,
        description: line.description,
        ...(line.description ? { merchant: line.description } : {}),
        accountId: line.accountId,
        source: 'open-finance',
        pluggyTransactionId: line.id,
        ...(line.cardLast4 ? { cardLast4: line.cardLast4 } : {}),
        refundOf: reading.refundOf,
        refundCandidates: reading.refundCandidates,
      },
    };
  }

  /** The capture of a line: a purchase paid at once, or (P50 03) installment 1 with the total, N and the bank's bill. */
  function capture(line: CardLine, series?: { total: number; installments: number; billMonth: string | null }): CardImportPlan['captures'][number] {
    const cents = series ? series.total : line.cents;
    return {
      dedupKey: input.draftKey(line.id),
      text: line.description,
      postedAt: input.postedAt(line.day),
      parsed: {
        kind: 'CARD_PURCHASE',
        type: 'EXPENSE',
        method: 'CREDIT',
        amountCents: cents,
        amount: cents / 100,
        ...(series
          ? { installments: series.installments, installmentAmountCents: line.cents, ...(series.billMonth ? { billMonth: series.billMonth } : {}) }
          : {}),
        description: line.description,
        ...(line.description ? { merchant: line.description } : {}),
        accountId: line.accountId,
        source: 'open-finance',
        pluggyTransactionId: line.id,
        ...(line.cardLast4 ? { cardLast4: line.cardLast4 } : {}),
      },
    };
  }
}
