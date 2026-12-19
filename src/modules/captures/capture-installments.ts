/**
 * Installments of a purchase confirmed from a capture (P22 L2). Pure helpers: no database, no service imports, so the
 * card OFX import can use the reference format without a cycle.
 *
 * Reference format: installment 1 keeps the capture's own `notif:<dedupKey>` (so the OFX line of the purchase pairs with
 * it like with any notified purchase); installment n (n >= 2) is `notif:<dedupKey>:f<n-1>`, a future installment the
 * statement of its month adopts (the same `:f<offset>` shape the OFX import gives the futures it generates).
 * All installments share `installmentId = notif:<dedupKey>`.
 */

export const CAPTURE_REF_PREFIX = 'notif:';

/** sourceRef of installment `number` (1-based) of the purchase a capture became. */
export function captureInstallmentRef(dedupKey: string, number: number): string {
  return number <= 1 ? `${CAPTURE_REF_PREFIX}${dedupKey}` : `${CAPTURE_REF_PREFIX}${dedupKey}:f${number - 1}`;
}

/** installmentId shared by all installments of one captured purchase. */
export function captureInstallmentPlanId(dedupKey: string): string {
  return `${CAPTURE_REF_PREFIX}${dedupKey}`;
}

/**
 * True for the sourceRef of a future installment of a captured purchase (`notif:<dedupKey>:f<i>`). The dedupKey of a
 * notification has no ':'; the one of an Open Finance capture is `of:<line id>` (P50 03), so `notif:of:<id>:f<i>` too.
 */
export function isCaptureFutureRef(sourceRef: string | null | undefined): boolean {
  return !!sourceRef && /^notif:(?:of:)?[^:]+:f\d+$/.test(sourceRef);
}

export { installmentAmountsCents, installmentDates } from '../transactions/installment-rule.js';
