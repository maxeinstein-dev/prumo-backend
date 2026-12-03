import { isXpKind } from './capture-xp.js';
import { readingOf } from './capture-pairing.js';
import { QUICK_TIME_ZONE } from './capture-quick.js';

/**
 * A bank notification of the debit that pays a card invoice. "Pagar fatura" already writes that payment (an EXPENSE of the
 * checking account carrying the invoice payment link, see invoice-payment-link.ts); confirmed as a plain expense, the
 * notification would count the same money twice. So the capture can be confirmed as the payment itself, or matched to
 * the payment already written (no new row). Pure helpers; the queries are in captures.invoice-payment.ts.
 */

/** How far, in days, the date of a written payment may be from the capture's day to be offered as the same one. */
export const INVOICE_PAYMENT_MATCH_DAYS = 5;

const DAY_MS = 24 * 60 * 60 * 1000;

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: QUICK_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** `YYYY-MM-DD` of the capture in the household's zone: the day the payment is dated and compared on. */
export function captureDay(postedAt: Date): string {
  return dayFormat.format(postedAt);
}

/** First and last instant (UTC midnights) of the match window around `day`, for the database query. */
export function matchWindow(day: string): { gte: Date; lte: Date } {
  const base = new Date(`${day}T00:00:00.000Z`).getTime();
  return { gte: new Date(base - INVOICE_PAYMENT_MATCH_DAYS * DAY_MS), lte: new Date(base + (INVOICE_PAYMENT_MATCH_DAYS + 1) * DAY_MS - 1) };
}

/** An outflow with a value that is not a card purchase (a card does not pay an invoice) nor an investment draft. */
export function canBeInvoicePayment(parsed: unknown): boolean {
  const r = readingOf(parsed);
  if (!r || r.kind === 'CARD_PURCHASE' || isXpKind(r.kind)) return false;
  return (parsed as { type?: unknown }).type === 'EXPENSE';
}

/** The invoice months (`YYYY-MM`, the due month) a payment on `day` (`YYYY-MM-DD`) may settle. */
export function invoiceMonthsAround(day: string): string[] {
  const [y, m] = day.split('-').map(Number);
  const ordinal = y! * 12 + (m! - 1);
  return [ordinal - 1, ordinal, ordinal + 1].map((o) => `${String(Math.floor(o / 12)).padStart(4, '0')}-${String((o % 12) + 1).padStart(2, '0')}`);
}

export interface PaymentCandidate {
  id: string;
  amountCents: number;
  date: Date;
}

/** The written payments of the same value whose date is within the window of `day`, the closest first. */
export function matchingPayments<P extends PaymentCandidate>(cents: number, day: string, payments: readonly P[]): P[] {
  const base = new Date(`${day}T00:00:00.000Z`).getTime();
  const gap = (p: P) => Math.abs(Date.UTC(p.date.getUTCFullYear(), p.date.getUTCMonth(), p.date.getUTCDate()) - base);
  return payments
    .filter((p) => p.amountCents === cents && gap(p) <= INVOICE_PAYMENT_MATCH_DAYS * DAY_MS)
    .sort((a, b) => gap(a) - gap(b) || a.id.localeCompare(b.id));
}

export type InvoicePaymentSuggestion =
  | { kind: 'existing'; transactionId: string; cardAccountId: string; month: string }
  | { kind: 'open'; cardAccountId: string; month: string };

/** A payment already written wins (match, nothing new); else an open invoice whose remaining value is the capture's. */
export function pickInvoicePaymentSuggestion(
  existing: readonly { transactionId: string; cardAccountId: string; month: string }[],
  invoices: readonly { cardAccountId: string; month: string; matchesAmount: boolean }[],
): InvoicePaymentSuggestion | null {
  const written = existing[0];
  if (written) return { kind: 'existing', transactionId: written.transactionId, cardAccountId: written.cardAccountId, month: written.month };
  const open = invoices.find((i) => i.matchesAmount);
  return open ? { kind: 'open', cardAccountId: open.cardAccountId, month: open.month } : null;
}
