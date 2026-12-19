/**
 * P50 07 (decision 5 of the user, 19/12/2026): the purchase a refund the bank lists on the card ("Estorno de <loja>")
 * probably gives back. A wrong origin is worse than none (risk 6 of the plan), so the capture only comes linked when there
 * is exactly one candidate:
 *
 * - a candidate is a plain purchase (not a transfer, the payment of an invoice, another refund nor paid by another
 *   person; the caller tells it in `plain`) of the same card, of the same store (normalized name), from
 *   REFUND_LOOKBACK_DAYS before the credit up to its day, with room left for the credit (a purchase refunded in full is
 *   out). A purchase in installments counts as one purchase, with the total of its series (P48 03);
 * - one candidate of the same value is the origin; with none, the one candidate larger than the credit (a partial
 *   refund); anything else gives no origin, and the user picks one of the candidates or confirms without it.
 *
 * Pure: the card import (open-finance.card-import.ts) reads the purchases and writes the reading.
 */
import { REFUND_LOOKBACK_DAYS, wordsOf } from '../transactions/ofx-reconcile.js';
import { merchantFromMemo } from '../transactions/parsers/ofx-card.parser.js';

export { REFUND_LOOKBACK_DAYS };

const DAY_MS = 24 * 60 * 60 * 1000;
/** Words of a refund's text that say "this is a refund", never a store. */
const REFUND_NOISE = new Set(['estorno', 'credito', 'devolucao', 'reembolso', 'compra']);
/** How many candidates the capture keeps for the user to pick another one. */
export const MAX_REFUND_CANDIDATES = 5;

export interface RefundLine {
  /** The Prumo card. */
  accountId: string;
  cents: number;
  /** 'YYYY-MM-DD' */
  day: string;
  description: string;
}

export interface RefundPurchase {
  /** The purchase (installment 1, for a series). */
  transactionId: string;
  accountId: string;
  description: string;
  /** 'YYYY-MM-DD' of the purchase. */
  date: string;
  /** The purchase, or the whole series of installments. */
  totalCents: number;
  /** What the refunds already linked to it add up to. */
  refundedCents: number;
  /** A plain purchase (refund-link.ts, isPlainPurchase). */
  plain: boolean;
  categoryName: string | null;
}

/** The origin as the capture's reading keeps it (`parsed.refundOf`, and each of `parsed.refundCandidates`). */
export interface RefundOriginRef {
  transactionId: string;
  description: string;
  date: string;
  amountCents: number;
  categoryName: string | null;
}

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;

/** The refund's text and the purchase's name are the same store: all of the purchase's words are in the refund's text, or the other way round. */
export function namesTheSameStore(refundText: string, purchaseText: string): boolean {
  const purchase = wordsOf(merchantFromMemo(purchaseText));
  if (purchase.size === 0) return false;
  const refund = wordsOf(refundText);
  if ([...purchase].every((w) => refund.has(w))) return true;
  const rest = [...refund].filter((w) => !REFUND_NOISE.has(w));
  return rest.length > 0 && rest.every((w) => purchase.has(w));
}

/** The purchases the credit may give back, closest first. */
export function refundCandidates(line: RefundLine, purchases: readonly RefundPurchase[]): RefundPurchase[] {
  const day = dayNumber(line.day);
  return purchases
    .filter(
      (p) =>
        p.plain &&
        p.accountId === line.accountId &&
        dayNumber(p.date) <= day &&
        day - dayNumber(p.date) <= REFUND_LOOKBACK_DAYS &&
        p.totalCents - p.refundedCents >= line.cents &&
        namesTheSameStore(line.description, p.description),
    )
    .sort((a, b) => b.date.localeCompare(a.date) || a.transactionId.localeCompare(b.transactionId));
}

export const originRef = (p: RefundPurchase): RefundOriginRef => ({
  transactionId: p.transactionId,
  description: p.description,
  date: p.date,
  amountCents: p.totalCents,
  categoryName: p.categoryName,
});

/** The one probable origin, or null (none, or more than one). */
export function refundOrigin(line: RefundLine, purchases: readonly RefundPurchase[]): RefundOriginRef | null {
  const candidates = refundCandidates(line, purchases);
  const same = candidates.filter((p) => p.totalCents === line.cents);
  if (same.length > 0) return same.length === 1 ? originRef(same[0]!) : null;
  return candidates.length === 1 ? originRef(candidates[0]!) : null;
}
