/**
 * The account of a capture with little or no setup (decided by the user on 03/12/2026). A bank app always means the same
 * two accounts: every card purchase from the Nubank app is the Nubank card, whatever the card ending (they all go to
 * the same invoice); a Pix from the Nubank or Mercado Pago app, sent or received, is that bank's account. Refunds
 * follow what they undo: the Nubank ones are card refunds ("A compra ... foi estornada"); a Mercado Pago one goes back
 * to the account. The Mercado Pago e-mails (Gmail) are the same bank as its app; a Pix through Google Pay (Gmail) is paid with the Nubank card.
 *
 * Pure: from the rules the user set and the household's accounts, the (package, kind) rules the suggestion uses. In
 * order: the user's own rule for that (package, kind); a rule the user set for another kind of the same bank and side;
 * a guess by name, only when exactly one active account of the right type is named after the bank. A rule the user set
 * is never overridden.
 */
import type { SuggestionRule } from './capture-suggestion.js';

type Bank = 'nubank' | 'mercadopago';
type Side = 'card' | 'account';

export interface BankAccount {
  id: string;
  name: string;
  type: string;
}

/** Every (package, kind) a bank answers for, and which of its two accounts it means. */
const ENTRIES: ReadonlyArray<{ package: string; kind: string; bank: Bank; side: Side }> = [
  { package: 'com.nu.production', kind: 'CARD_PURCHASE', bank: 'nubank', side: 'card' },
  { package: 'com.nu.production', kind: 'REFUND', bank: 'nubank', side: 'card' },
  { package: 'com.nu.production', kind: 'PIX_OUT', bank: 'nubank', side: 'account' },
  { package: 'com.nu.production', kind: 'PIX_IN', bank: 'nubank', side: 'account' },
  { package: 'com.mercadopago.wallet', kind: 'PIX_OUT', bank: 'mercadopago', side: 'account' },
  { package: 'com.mercadopago.wallet', kind: 'PIX_IN', bank: 'mercadopago', side: 'account' },
  { package: 'com.mercadopago.wallet', kind: 'REFUND', bank: 'mercadopago', side: 'account' },
  // The Mercado Pago e-mail of a Pix sent
  { package: 'com.google.android.gm', kind: 'PIX_OUT', bank: 'mercadopago', side: 'account' },
  // A Pix through Google Pay names no bank; the user pays it with the Nubank card (decided 03/12/2026, editable when confirming)
  { package: 'com.google.android.gm', kind: 'WALLET_PIX_OUT', bank: 'nubank', side: 'card' },
];

const BANK_NAME: Record<Bank, RegExp> = {
  nubank: /\bnu ?bank\b/i,
  mercadopago: /\bmercado ?pago\b/i,
};

/** Account types each side may be: a card is a CREDIT account; an account is any cash account, never a card or an investment. */
const SIDE_TYPES: Record<Side, readonly string[]> = {
  card: ['CREDIT'],
  account: ['CHECKING', 'SAVINGS', 'CASH'],
};

function guessByName(bank: Bank, side: Side, accounts: readonly BankAccount[]): string | null {
  const found = accounts.filter((a) => SIDE_TYPES[side].includes(a.type) && BANK_NAME[bank].test(a.name));
  return found.length === 1 ? found[0]!.id : null;
}

export function effectiveAccountRules(rules: readonly SuggestionRule[], accounts: readonly BankAccount[]): SuggestionRule[] {
  const own = (pkg: string, kind: string) => rules.find((r) => r.package === pkg && r.kind === kind);
  const out: SuggestionRule[] = [...rules];
  for (const entry of ENTRIES) {
    if (own(entry.package, entry.kind)) continue;
    const sibling = ENTRIES.filter((e) => e.bank === entry.bank && e.side === entry.side)
      .map((e) => own(e.package, e.kind))
      .find((r) => r !== undefined);
    const accountId = sibling?.accountId ?? guessByName(entry.bank, entry.side, accounts);
    if (accountId) out.push({ package: entry.package, kind: entry.kind, accountId });
  }
  return out;
}
