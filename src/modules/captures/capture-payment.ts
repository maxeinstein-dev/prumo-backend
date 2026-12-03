import { CAPTURE_REF_PREFIX } from './capture-installments.js';

/**
 * One bank debit (a Pix, a boleto) that pays one or more bills: the invoice of a card, occurrences of recurrences, rows
 * already paid in the app. Confirmed as their payment, the capture writes no expense of its own; it is linked to every
 * row it paid (capture_payments). Pure helpers; the queries are in captures.payment.ts.
 */

/** The most bills one suggestion combines. */
export const MAX_SUGGESTED_ITEMS = 4;
/** Candidates beyond this many are not combined (the search grows fast); the user can still pick any of them. */
const MAX_COMBINED_CANDIDATES = 16;

/** Source reference of the `index`-th row a capture writes as a payment: unique per household (the dedup of a retry). */
export function capturePaymentRef(dedupKey: string, index: number): string {
  return `${CAPTURE_REF_PREFIX}${dedupKey}:p${index}`;
}

/** Items total minus the captured value, in cents: zero when they add up. */
export function planMismatchCents(captureCents: number, itemCents: readonly number[]): number {
  return itemCents.reduce((sum, c) => sum + c, 0) - captureCents;
}

/**
 * The bills whose values add up exactly to the debit: the smallest combination (at most MAX_SUGGESTED_ITEMS bills), or
 * null when there is none or two combinations of that size fit (a guess would be a coin toss). Keys in input order.
 */
export function suggestBills(captureCents: number, bills: readonly { key: string; cents: number }[]): string[] | null {
  const pool = bills.filter((b) => b.cents > 0 && b.cents <= captureCents).slice(0, MAX_COMBINED_CANDIDATES);
  for (let size = 1; size <= MAX_SUGGESTED_ITEMS; size++) {
    const found: number[][] = [];
    const walk = (start: number, chosen: number[], sum: number) => {
      if (found.length > 1) return;
      if (chosen.length === size) {
        if (sum === captureCents) found.push([...chosen]);
        return;
      }
      for (let i = start; i < pool.length; i++) {
        if (sum + pool[i]!.cents > captureCents) continue;
        chosen.push(i);
        walk(i + 1, chosen, sum + pool[i]!.cents);
        chosen.pop();
      }
    };
    walk(0, [], 0);
    if (found.length === 1) return found[0]!.map((i) => pool[i]!.key);
    if (found.length > 1) return null;
  }
  return null;
}
