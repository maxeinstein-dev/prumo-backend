import { XP_KINDS, type XpKind } from './parsers/types.js';

/** The package of the XP app: the only one whose readings become investment movements (P21 L6). */
export const XP_PACKAGE = 'br.com.xp.carteira';

/** Decision 3 of P21: a notification no reader understands is kept this long and then deleted. */
export const STUDY_RETENTION_DAYS = 60;
const DAY_MS = 86_400_000;

export function isXpKind(kind: unknown): kind is XpKind {
  return typeof kind === 'string' && (XP_KINDS as readonly string[]).includes(kind);
}

/** Which movement a draft of this kind becomes; null for a kind that makes no draft (the notice, the study text). */
export function isInvestmentDraftKind(kind: unknown): 'INCOME' | 'BUY' | null {
  if (kind === 'XP_INCOME') return 'INCOME';
  if (kind === 'XP_REINVEST_DONE') return 'BUY';
  return null;
}

/** Same reference rule as a transaction made from a capture; unique per household in investment_movements. */
export function investmentSourceRef(dedupKey: string): string {
  return `notif:${dedupKey}`;
}

/**
 * Decision 4 of P21: executed amount / quote of the day, nearest integer (half up), at least 1. null without a usable
 * quote: the screen then leaves the field empty. Only a suggestion; the user confirms or corrects.
 */
export function suggestedQuantity(amountCents: number, price: number | null): number | null {
  if (price === null || !Number.isFinite(price) || !(price > 0)) return null;
  return Math.max(1, Math.round(amountCents / 100 / price));
}

/** The executed reinvestment may differ from quotas x close of the day by this much (the broker's price is not the close). */
export const REINVEST_PRICE_TOLERANCE = 0.03;

/**
 * Quantity of an automatic reinvestment (decision of 14/12/2026): the one the capture brings (a positive number), else
 * amount / quote of the day, but only when it is a whole number of quotas (at least 1) whose value is within 3% of the
 * amount. Otherwise null: the draft stays for the screen, never a guessed quantity (suggestedQuantity rounds up to 1).
 */
export function reinvestQuantity(input: { amountCents: number; capturedQuantity: unknown; price: number | null }): number | null {
  if (input.capturedQuantity !== undefined && input.capturedQuantity !== null) {
    const q = input.capturedQuantity;
    return typeof q === 'number' && Number.isFinite(q) && q > 0 ? q : null;
  }
  const { price, amountCents } = input;
  if (price === null || !Number.isFinite(price) || !(price > 0) || amountCents <= 0) return null;
  const quantity = Math.round(amountCents / 100 / price);
  if (quantity < 1) return null;
  return Math.abs(quantity * price * 100 - amountCents) <= amountCents * REINVEST_PRICE_TOLERANCE ? quantity : null;
}

const SAO_PAULO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** YYYY-MM-DD of an instant on the clock of Brasilia (the day the user saw the notification). */
export function saoPauloDay(at: Date): string {
  return SAO_PAULO_DAY.format(at);
}

/** Study captures created before this instant are deleted. */
export function studyCutoff(now: Date): Date {
  return new Date(now.getTime() - STUDY_RETENTION_DAYS * DAY_MS);
}

export function studyExpiry(createdAt: Date): Date {
  return new Date(createdAt.getTime() + STUDY_RETENTION_DAYS * DAY_MS);
}
