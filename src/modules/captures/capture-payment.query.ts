import { prisma } from '../../shared/db/prisma.js';
import { recurrenceEvents } from '../dashboard/cash-flow.loader.js';
import { calculateCreditCardInvoice } from '../transactions/transactions.service.js';
import { readingOf } from './capture-pairing.js';
import { canBeInvoicePayment, captureDay, invoiceMonthsAround, matchWindow } from './capture-invoice-payment.js';
import { findWrittenInvoicePayments } from './capture-invoice-payment.query.js';
import { suggestBills } from './capture-payment.js';
import type { CapturePaymentItem } from './captures.schema.js';

/**
 * The bills a capture may be the payment of (see capture-payment.ts), read from the household's data. Every query is
 * scoped to the household. Shared by the confirmation screen (with the card invoices) and by the list and the phone
 * notice (without them: computing invoices is the expensive part).
 */

export interface PaymentCandidate {
  /** Stable key of the bill (the suggestion names candidates by it). */
  key: string;
  kind: CapturePaymentItem['kind'];
  description: string;
  /** YYYY-MM-DD: due date of the bill, or date of the row already written. */
  date: string | null;
  /** What the bill costs (an item of kind existing: what was paid). */
  amount: number;
  accountId?: string | null;
  transactionId?: string;
  recurringId?: string;
  cardAccountId?: string;
  cardName?: string;
  /** Invoice month (due month), YYYY-MM. */
  month?: string;
}

export interface CapturePaymentOptions {
  eligible: boolean;
  /** The capture's day in the household's zone (the date a new payment takes). */
  day: string;
  amount: number | null;
  candidates: PaymentCandidate[];
  /** Keys of the candidates whose values add up to the debit, or null. Never applied by itself: the user picks it. */
  suggestion: string[] | null;
}

export const toCents = (value: number) => Math.round(value * 100);
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

function monthBounds(day: string): { previousStart: Date; end: Date; lastDay: string } {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7)) - 1;
  const end = new Date(Date.UTC(y, m + 1, 1) - 1);
  return { previousStart: new Date(Date.UTC(y, m - 1, 1)), end, lastDay: dayOf(end) };
}

export const notTaken = { capturedNotifications: { none: {} }, capturePayments: { none: {} } } as const;

/** Invoices computed in one request, by `${cardId}:${month}`: several captures of a page share them. */
export type InvoiceCache = Map<string, Promise<{ remainingToPay: unknown; statementTotal: unknown; dueDate: unknown }>>;

/** The capture fields the candidates are read from. */
export interface CaptureForBills {
  postedAt: Date;
  parsed: unknown;
}

export async function loadBillCandidates(
  householdId: string,
  capture: CaptureForBills,
  options: { invoices: boolean; invoiceCache?: InvoiceCache } = { invoices: true },
): Promise<CapturePaymentOptions> {
  const cache: InvoiceCache = options.invoiceCache ?? new Map();
  const invoiceOf = (cardId: string, month: string) => {
    const key = `${cardId}:${month}`;
    if (!cache.has(key)) cache.set(key, calculateCreditCardInvoice(cardId, month, householdId, { limit: 1 }).then((r) => r.data));
    return cache.get(key)!;
  };
  const day = captureDay(capture.postedAt);
  const reading = readingOf(capture.parsed);
  const empty = { day, amount: reading ? reading.cents / 100 : null, candidates: [], suggestion: null };
  if (!canBeInvoicePayment(capture.parsed) || !reading) return { eligible: false, ...empty };

  const accounts = await prisma.account.findMany({ where: { householdId, isActive: true }, select: { id: true, name: true, type: true } });
  const cards = accounts.filter((a) => a.type === 'CREDIT');
  const cashIds = accounts.filter((a) => a.type !== 'CREDIT').map((a) => a.id);
  const cardName = new Map(cards.map((c) => [c.id, c.name]));
  const { previousStart, end, lastDay } = monthBounds(day);
  const candidates: PaymentCandidate[] = [];

  // Invoice payments already written with the same value near the day
  for (const w of await findWrittenInvoicePayments(householdId, reading.cents, capture.postedAt)) {
    candidates.push({
      key: `tx:${w.transactionId}`, kind: 'existing', description: w.description ?? 'Pagamento de fatura', date: dayOf(w.date), amount: w.amount,
      transactionId: w.transactionId, cardAccountId: w.cardAccountId, cardName: cardName.get(w.cardAccountId) ?? '', month: w.month,
    });
  }

  // Open invoices of the cards around the day
  for (const card of options.invoices ? cards : []) {
    for (const month of invoiceMonthsAround(day)) {
      try {
        const data = await invoiceOf(card.id, month);
        // What is left of THIS invoice (P30): the running debt of the card would also ask for the earlier invoices
        const remaining = Number(data.remainingToPay) || 0;
        if (remaining <= 0) continue;
        candidates.push({
          key: `invoice:${card.id}:${month}`, kind: 'invoice', description: `Fatura ${card.name}`, date: data.dueDate ? String(data.dueDate).slice(0, 10) : null,
          amount: remaining, cardAccountId: card.id, cardName: card.name, month,
        });
      } catch {
        // One invoice that cannot be computed must not hide the others.
      }
    }
  }

  if (cashIds.length > 0) {
    // Occurrences of recurrences already generated: pending ones of last month and this one, paid ones near the day
    const window = matchWindow(day);
    const occurrences = await prisma.transaction.findMany({
      where: { householdId, type: 'EXPENSE', recurringTransactionId: { not: null }, accountId: { in: cashIds }, date: { gte: previousStart, lte: end }, ...notTaken },
      select: { id: true, description: true, amount: true, date: true, paid: true, accountId: true, recurringTransactionId: true },
      orderBy: [{ date: 'asc' }, { id: 'asc' }],
    });
    for (const o of occurrences) {
      const near = o.date.getTime() >= window.gte.getTime() && o.date.getTime() <= window.lte.getTime();
      if (o.paid && !near) continue;
      candidates.push({
        key: `tx:${o.id}`, kind: o.paid ? 'existing' : 'occurrence', description: o.description ?? '', date: dayOf(o.date), amount: o.amount.toNumber(),
        accountId: o.accountId, transactionId: o.id, recurringId: o.recurringTransactionId ?? undefined,
      });
    }

    // Occurrences not generated yet: only the next one of each recurrence can be paid now
    const events = await recurrenceEvents(householdId, cashIds, day, lastDay);
    const seen = new Set<string>();
    for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
      if (e.source !== 'recurrence' || !e.sourceId || e.amountCents >= 0 || seen.has(e.sourceId)) continue;
      seen.add(e.sourceId);
      if (e.date > lastDay) continue;
      candidates.push({
        key: `recurrence:${e.sourceId}`, kind: 'recurrence', description: e.description, date: e.date, amount: -e.amountCents / 100,
        accountId: e.accountId ?? null, recurringId: e.sourceId,
      });
    }
  }

  const suggestion = suggestBills(reading.cents, candidates.map((c) => ({ key: c.key, cents: toCents(c.amount) })));
  return { eligible: true, ...empty, candidates, suggestion };
}

/**
 * The captures, among `rows`, whose value is a combination of bills (open card invoices included), or whose bills could
 * not be read: one tap must not add them as an expense. Each invoice is computed once for all the rows.
 */
export async function capturesThatMayPayBills(householdId: string, rows: readonly ({ id: string } & CaptureForBills)[]): Promise<Set<string>> {
  const found = new Set<string>();
  const invoiceCache: InvoiceCache = new Map();
  for (const row of rows) {
    if (!canBeInvoicePayment(row.parsed)) continue;
    try {
      const options = await loadBillCandidates(householdId, row, { invoices: true, invoiceCache });
      if (options.suggestion) found.add(row.id);
    } catch {
      // Unknown is treated as "may be": the screen asks, one tap must not risk a second expense
      found.add(row.id);
    }
  }
  return found;
}
