import { CARD_LAST4_PATTERN, type CaptureKind } from './captures.schema.js';
import type { CaptureWarning } from './parsers/types.js';
import { OPEN_FINANCE_PACKAGE } from './open-finance-package.js';
import { bankOf, type BankFacts } from './capture-bank-merge.js';
import type { CategoryHints, CategorySource } from './capture-category.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { dueMonthOf, invoiceMonthOf } from '../open-finance/open-finance.installments.js';

/**
 * What the web app pre-fills when a capture is opened as a draft. Type, amount and description come from the parser
 * (null when it did not understand the text); the category comes from the household's history of the same place
 * (capture-category.ts), or null when there is none.
 */
export interface CaptureSuggestion {
  type: 'INCOME' | 'EXPENSE' | null;
  accountId: string | null;
  categoryName: string | null;
  /** Where the category came from: a recurrence of the place, the latest transaction of the place, or nowhere. */
  categorySource: CategorySource | null;
  /** Reais (the confirm body takes reais), from the integer cents of the reading. */
  amount: number | null;
  description: string | null;
  /** The instant the notification was posted (ISO 8601); the client turns it into the transaction day. */
  date: string;
  /** Last four digits of the card the notification named, to show next to the suggested account. */
  cardLast4: string | null;
  /** Something the user should look at before confirming (e.g. money that may come from another own account). */
  warning: CaptureWarning | null;
  /**
   * P50 03: the number of installments the reading knows (2..24; a purchase in installments the bank listed), else null.
   * `amount` is then the TOTAL of the purchase, as the confirm body takes it.
   */
  installments: number | null;
  /** Reais of one installment, as the bank charged it; null when unknown. Informative: the confirm splits by P31. */
  installmentAmount: number | null;
  /**
   * P50 03: the month ('YYYY-MM') of the bill the bank puts installment 1 in, ONLY when Prumo would put it in another one
   * (the card's closing and due days, on the day of the capture). The screen warns; nothing changes by itself.
   */
  bankInvoiceMonth: string | null;
}

/** The closing and due days of a card, to tell the bill a capture's purchase falls in. */
export interface SuggestionCard {
  closingDay: number | null;
  dueDay: number | null;
}

export interface SuggestionRule {
  package: string;
  kind: string;
  accountId: string;
}

export interface SuggestionCardRule {
  package: string;
  cardLast4: string;
  accountId: string;
}

export interface SuggestionInput {
  package: string;
  postedAt: Date;
  /** Output of a parser (null when the text was not understood). */
  parsed: unknown;
}

const WARNINGS: readonly CaptureWarning[] = ['POSSIBLE_OWN_TRANSFER', 'BANK_VALUE_DIFFERS'];

/** `parsed.kind` when the parser recognized the notification, else null. */
export function parsedKind(parsed: unknown): CaptureKind | string | null {
  if (parsed && typeof parsed === 'object' && 'kind' in parsed) {
    const kind = (parsed as { kind?: unknown }).kind;
    if (typeof kind === 'string' && kind.length > 0) return kind;
  }
  return null;
}

function parsedField(parsed: unknown, key: string): unknown {
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[key] : undefined;
}

/** Reais of a reading: from the integer cents (parser v4+), else the reais of an older reading; null if not positive. */
function suggestedAmount(parsed: unknown): number | null {
  const cents = parsedField(parsed, 'amountCents');
  if (cents !== undefined && cents !== null) {
    return typeof cents === 'number' && Number.isSafeInteger(cents) && cents > 0 ? cents / 100 : null;
  }
  const amount = parsedField(parsed, 'amount');
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** The place the parser read (`merchant`), when it read one; the category hint is keyed by it. */
export function suggestedPlace(parsed: unknown): string | null {
  const merchant = parsedField(parsed, 'merchant');
  return typeof merchant === 'string' && merchant.trim().length > 0 ? merchant : null;
}

/**
 * Pure: builds the draft suggestion of one capture from its stored fields and the household's rules.
 * Account: a card-ending rule of the same app wins (one account per card, virtual cards included); else the
 * (package, kind) rule; else none. Category: the hint of the place the parser read (`merchant`), for the type it
 * read; none without both. Fields of the wrong shape are dropped to null, never guessed.
 */
/** An Open Finance draft knows its account (the link of its bank account); no other reading is trusted with one. */
function ownAccount(capture: SuggestionInput): string | null {
  if (capture.package !== OPEN_FINANCE_PACKAGE) return null;
  const accountId = parsedField(capture.parsed, 'accountId');
  return typeof accountId === 'string' && accountId.length > 0 ? accountId : null;
}

const SAO_PAULO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** 2..24 installments the reading carries (the bank's, when the notification took them, P50 04), else null. */
function suggestedInstallments(parsed: unknown, bank: BankFacts | null): number | null {
  const n = bank ? bank.installments : parsedField(parsed, 'installments');
  return typeof n === 'number' && Number.isInteger(n) && n >= 2 && n <= 24 ? n : null;
}

/** The bank's bill of installment 1 when it is not the one Prumo computes for the capture's day (P50 03). */
function bankInvoiceMonth(capture: SuggestionInput, accountId: string | null, cards: ReadonlyMap<string, SuggestionCard> | undefined, bank: BankFacts | null): string | null {
  const billMonth = bank ? bank.billMonth : capture.package === OPEN_FINANCE_PACKAGE ? parsedField(capture.parsed, 'billMonth') : undefined;
  if (typeof billMonth !== 'string' || !/^\d{4}-\d{2}$/.test(billMonth)) return null;
  const card = accountId ? cards?.get(accountId) : undefined;
  if (!card || (!card.closingDay && !card.dueDay)) return null;
  const day = SAO_PAULO_DAY.format(capture.postedAt);
  const prumo = dueMonthOf(invoiceMonthOf(day, effectiveClosingDay(card)), card);
  return prumo === billMonth ? null : billMonth;
}

export function buildSuggestion(
  capture: SuggestionInput,
  rules: readonly SuggestionRule[],
  cardRules: readonly SuggestionCardRule[] = [],
  hints?: CategoryHints,
  /** P50 03: closing and due days of the cards, by account id (only to tell the bank's bill apart). */
  cards?: ReadonlyMap<string, SuggestionCard>,
): CaptureSuggestion {
  const kind = parsedKind(capture.parsed);
  const rawLast4 = parsedField(capture.parsed, 'cardLast4');
  const cardLast4 = typeof rawLast4 === 'string' && CARD_LAST4_PATTERN.test(rawLast4) ? rawLast4 : null;
  const cardRule = kind && cardLast4 ? cardRules.find((r) => r.package === capture.package && r.cardLast4 === cardLast4) : undefined;
  const rule = kind ? rules.find((r) => r.package === capture.package && r.kind === kind) : undefined;
  const type = parsedField(capture.parsed, 'type');
  const description = parsedField(capture.parsed, 'description');
  const warning = parsedField(capture.parsed, 'warning');
  const place = suggestedPlace(capture.parsed);
  const knownType = type === 'INCOME' || type === 'EXPENSE' ? type : null;
  const hint = hints && knownType && place ? hints.lookup(knownType, place) : null;
  const accountId = ownAccount(capture) ?? cardRule?.accountId ?? rule?.accountId ?? null;
  // P50 04: a notification that took the bank data suggests the bank's value and installments (capture-bank-merge.ts).
  const bank = bankOf(capture.parsed);
  const installments = suggestedInstallments(capture.parsed, bank);
  const partCents = bank ? bank.installmentAmountCents : parsedField(capture.parsed, 'installmentAmountCents');
  return {
    type: knownType,
    accountId,
    categoryName: hint?.categoryName ?? null,
    categorySource: hint?.source ?? null,
    amount: bank ? bank.amountCents / 100 : suggestedAmount(capture.parsed),
    description: typeof description === 'string' && description.length > 0 ? description : null,
    date: capture.postedAt.toISOString(),
    cardLast4,
    warning: WARNINGS.find((w) => w === warning) ?? null,
    installments,
    installmentAmount: installments && typeof partCents === 'number' && Number.isSafeInteger(partCents) && partCents > 0 ? partCents / 100 : null,
    bankInvoiceMonth: installments ? bankInvoiceMonth(capture, accountId, cards, bank) : null,
  };
}
