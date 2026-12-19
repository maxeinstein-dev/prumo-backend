/**
 * Card purchases from Open Finance (P50 02; replaces decision 3 of the P25, where the card was only checked). For each
 * Pluggy card account linked to a Prumo card, the purchases paid at once (DEBIT, no installment) are handled like the
 * lines of a bank account:
 *
 * - a line already referenced (`pluggy:<id>`) or already drafted (`of:<id>`) is left alone;
 * - a POSTED line whose purchase Prumo already has on the card (an expense of the same value up to 3 days away, not in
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
 * Installment 1 of a purchase Prumo has as one expense of the whole total is left alone (P50 06 will offer the fix).
 *
 * The same purchase seen by the phone notification (P50 04, capture-bank-merge.ts): a line whose notification still waits
 * in the box (same card, same value or similar place) does not become a capture; the notification takes the bank data
 * (`parsed.bank`) and the line is kept as a hidden mark (`of:<id>`, DISMISSED, `mergedInto`). A PENDING line may complete a
 * notification too (marked `pending`, and taken over by its posted line later), but never becomes a capture.
 *
 * PENDING lines are left for a later run (Pluggy may change their id or value when it posts them); credits (refunds,
 * "Pagamento recebido") are another ticket (P50 07). A card that cannot be read is reported and does not stop the import
 * of the bank accounts. Plans only: the caller writes the rows.
 */
import type { AnalyzeLink } from './open-finance.analyze.js';
import { PluggyError, type PluggyClient } from './pluggy.client.js';
import { bankMergePairs, mergedReading, type BankFacts, type MergeBankLine, type MergeNotification } from '../captures/capture-bank-merge.js';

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
      }>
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

export interface CardImportPlan {
  refRows: Array<{ householdId: string; transactionId: string; ref: string }>;
  captures: Array<{ dedupKey: string; text: string; postedAt: Date; parsed: Record<string, unknown> }>;
  /**
   * P50 04: notifications that take the bank data of a line (their new reading), and the hidden mark of the line. The caller
   * writes the reading only while the notification is still PENDING, and the mark only when it did.
   */
  merges: Array<{ notificationId: string; parsed: Record<string, unknown>; mark: { dedupKey: string; text: string; postedAt: Date; parsed: Record<string, unknown>; status: 'DISMISSED' } }>;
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
  const plan: CardImportPlan = { refRows: [], captures: [], merges: [], failed: [] };
  const lines: CardLine[] = [];
  const startOf = new Map<string, string>();

  for (const link of input.cardLinks) {
    let rows;
    try {
      rows = await input.client.listTransactions(link.pluggyAccountId, { from: input.from, to: today });
    } catch (error) {
      if (isFatal(error) || !(error instanceof PluggyError)) throw error;
      plan.failed.push({ linkId: link.id, itemId: link.pluggyItemId, reason: error.message });
      continue;
    }
    let start = link.importFrom ? ymd(link.importFrom) : null;
    if (!start) {
      start = today;
      await db.openFinanceLink.update({ where: { id: link.id }, data: { importFrom: new Date(`${today}T00:00:00Z`) } });
    }
    startOf.set(link.accountId, start);
    for (const t of rows) {
      const cents = Math.abs(Math.round(t.amount * 100));
      if (t.type !== 'DEBIT' || cents === 0 || input.handled(t.id)) continue;
      const totalCents = t.card?.totalAmount ? Math.abs(Math.round(t.card.totalAmount * 100)) : undefined;
      lines.push({
        id: t.id,
        accountId: link.accountId,
        cents,
        day: t.at ? SAO_PAULO_DAY.format(new Date(t.at)) : t.date,
        description: t.description.trim(),
        posted: t.status === 'POSTED',
        cardLast4: t.card?.cardLast4 ?? null,
        ...(t.installment ? { installment: t.installment } : {}),
        ...(totalCents ? { totalCents } : {}),
      });
    }
  }
  if (lines.length === 0) return plan;

  const cards = [...startOf.keys()];
  const prumo = (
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
      select: { id: true, type: true, accountId: true, amount: true, date: true, totalInstallments: true, installmentNumber: true },
    })
  )
    .filter((r) => r.type === 'EXPENSE' && !!r.accountId && cards.includes(r.accountId))
    .filter((r) => !input.takenTransactionIds.has(r.id))
    .map((r) => ({
      id: r.id,
      accountId: r.accountId!,
      cents: Math.abs(Math.round(Number(r.amount) * 100)),
      day: ymd(r.date),
      total: r.totalInstallments ?? 1,
      number: r.installmentNumber ?? 1,
    }));
  const cash = prumo.filter((p) => p.total <= 1);
  const parts = prumo.filter((p) => p.total > 1);
  const used = new Set<string>();
  const nearest = <T extends { id: string; day: string }>(pool: T[], day: string): T | undefined =>
    pool.sort((a, b) => daysApart(a.day, day) - daysApart(b.day, day) || a.day.localeCompare(b.day) || a.id.localeCompare(b.id))[0];

  // Lines that may still become a capture, or complete a notification (P50 04), once Prumo's own purchases are paired.
  const open: Array<{ line: CardLine; series?: { total: number; installments: number; billMonth: string | null } }> = [];
  const ordered = lines.sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  for (const line of ordered) {
    const inst = line.installment;
    // A PENDING line gets no reference (its id may change): it may only complete a notification.
    const pair = !line.posted
      ? undefined
      : inst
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
    if (inst) {
      const total = line.totalCents && line.totalCents >= line.cents ? line.totalCents : line.cents * inst.total;
      // Prumo has the purchase as one expense of the whole total: another ticket offers the fix (P50 06), no capture here.
      const asOne = cash.some((p) => !used.has(p.id) && p.accountId === line.accountId && p.cents === total && daysApart(p.day, line.day) <= CARD_MATCH_DAYS);
      if (asOne) continue;
      open.push({ line, series: { total, installments: inst.total, billMonth: inst.billMonth } });
      continue;
    }
    open.push({ line });
  }

  // P50 04: the notification waiting in the box takes the bank data, the line becomes a hidden mark.
  const notifications = input.notifications ?? [];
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
  const merged = new Map(bankMergePairs(notifications, open.map(asMergeLine)).map((p) => [p.lineId, p.notificationId]));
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
  for (const { line, series } of open) {
    if (merged.has(line.id) || !line.posted) continue;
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
