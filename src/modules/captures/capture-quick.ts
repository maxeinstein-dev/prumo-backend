import { isXpKind } from './capture-xp.js';
import type { CaptureSuggestion } from './capture-suggestion.js';

/**
 * P27 L3: confirming a capture from the buttons of the phone notice, without opening the app.
 *
 * The phone sends only which capture (its dedup key); the body of the transaction is the server's own suggestion, the
 * same one the capture box opens with: the device never chooses an account or a category. The amount, though, is read
 * from the text the device itself sent, so a stolen token could send a fake notification and confirm it; that is why a
 * capture above [QUICK_MAX_CENTS] needs the screen (decision of 02/12/2026, security review of P27 L3; limit raised on 03/12/2026). A suggestion missing any field is refused
 * ("incomplete") and the phone offers "Completar" instead: there is no default category here (it would pile up in
 * "Outras despesas" and spoil the budgets). An investment draft (XP) and money that may move between own accounts are
 * refused too: both need the screen.
 */

/** The household's zone (production runs in it): the transaction day of a capture is its local day there. */
export const QUICK_TIME_ZONE = 'America/Sao_Paulo';

/** The longest description a transaction takes (confirmCaptureSchema). */
const DESCRIPTION_MAX = 255;

/**
 * The largest capture one tap on the notice may confirm: R$ 5.000,00. Raised from R$ 300 by the user on 03/12/2026, to
 * cover the largest purchase or invoice payment they make.
 */
export const QUICK_MAX_CENTS = 500000;

export type QuickRefusal = 'incomplete' | 'own-transfer' | 'investment' | 'over-limit' | 'bill-payment';

export interface QuickConfirmBody {
  type: 'INCOME' | 'EXPENSE';
  accountId: string;
  categoryName: string;
  amount: number;
  date: string;
  paid: true;
  description?: string;
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: QUICK_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

/** 'YYYY-MM-DD' of an instant in the household's zone; null when it does not parse. */
export function localDay(iso: string): string | null {
  const instant = new Date(iso);
  return Number.isNaN(instant.getTime()) ? null : dayFormat.format(instant);
}

export function quickConfirmBody(
  suggestion: CaptureSuggestion,
  /** billPayment: bills of the month add up to the captured value (the capture may be their payment). */
  context: { kind: string | null; transferPair: boolean; billPayment?: boolean },
): { ok: true; body: QuickConfirmBody } | { ok: false; reason: QuickRefusal } {
  if (isXpKind(context.kind)) return { ok: false, reason: 'investment' };
  if (suggestion.warning === 'POSSIBLE_OWN_TRANSFER' || context.transferPair) return { ok: false, reason: 'own-transfer' };
  if (context.billPayment) return { ok: false, reason: 'bill-payment' };

  const cents = typeof suggestion.amount === 'number' && Number.isFinite(suggestion.amount) ? Math.round(suggestion.amount * 100) : 0;
  const date = localDay(suggestion.date);
  const { type, accountId, categoryName } = suggestion;
  if ((type !== 'INCOME' && type !== 'EXPENSE') || !accountId || !categoryName || cents <= 0 || !date) {
    return { ok: false, reason: 'incomplete' };
  }
  if (cents > QUICK_MAX_CENTS) return { ok: false, reason: 'over-limit' };
  // P50 04: a purchase in installments (the bank's, taken by the notification) needs the screen: one tap would write the
  // total at once.
  if (suggestion.installments) return { ok: false, reason: 'incomplete' };
  // P50 13: the bank shows another value than the notification: the screen shows both before the user confirms.
  if (suggestion.warning === 'BANK_VALUE_DIFFERS') return { ok: false, reason: 'incomplete' };

  const body: QuickConfirmBody = { type, accountId, categoryName, amount: cents / 100, date, paid: true };
  const description = suggestion.description?.trim();
  if (description) body.description = description.slice(0, DESCRIPTION_MAX);
  return { ok: true, body };
}
