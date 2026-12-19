/**
 * P50 04 (decision 2 of the user, 19/12/2026): the same card purchase seen by the phone notification and by the bank
 * (Pluggy) is ONE capture in the box, whichever arrives first. The notification's capture stays (the phone knows it by its
 * dedupKey, and it has the place and the time); the bank data goes into its reading as `bank`, and the bank line is kept
 * only as a hidden mark (`of:<id>`, DISMISSED, `mergedInto`) so the next import knows the line was handled.
 *
 * Who wins: value and installments from the bank; place, time and card ending from the notification; what the user
 * already wrote stays (the server keeps no edit of a pending capture: the form only sends it on confirm). A value that
 * differs is shown with a warning, and the two values on the tap.
 *
 * The pair: the same card (an unknown card is never a pair), the same type and
 * - exact: the notification's value is the line's (or the total of the purchase in installments), at most one day apart,
 *   one to one, the closest day first;
 * - another value: a similar place (normalized name) on the same day, only when each side has exactly one candidate
 *   among what the exact pairs left. Otherwise there stay two captures, and the "looks like" of P38 L1 still works.
 *
 * Pure: the import (Pluggy arrives later) and the intake of notifications (the notification arrives later) read and write.
 */
import type { PairCandidate } from './capture-pairing.js';
import { ownTransferPairs } from './capture-transfer.js';
import { XP_PACKAGE } from './capture-xp.js';
import { OPEN_FINANCE_PACKAGE } from './open-finance-package.js';

export interface BankFacts {
  pluggyTransactionId: string;
  /** Cents of the purchase as the bank has it: the TOTAL of a purchase in installments. */
  amountCents: number;
  /** The bank's day of the purchase, 'YYYY-MM-DD'. */
  date: string;
  installments?: number;
  installmentAmountCents?: number;
  /** 'YYYY-MM' of the bill the bank puts installment 1 in. */
  billMonth?: string;
  /** The bank line was not posted yet: its id may change, so it gives no reference on confirm (P50 02). */
  pending?: true;
}

export interface MergeNotification {
  id: string;
  /** The Prumo card the notification's suggestion takes; null when no rule tells it (then it never pairs). */
  accountId: string | null;
  type: 'EXPENSE' | 'INCOME';
  cents: number;
  /** Sao Paulo day of the notification. */
  day: string;
  place: string | null;
}

export interface MergeBankLine {
  id: string;
  accountId: string;
  type: 'EXPENSE' | 'INCOME';
  /** Cents of the line: one installment, for a purchase in installments. */
  cents: number;
  /** Cents of the whole purchase, for installment 1 of N. */
  totalCents?: number;
  day: string;
  place: string | null;
}

export interface BankMergePair {
  notificationId: string;
  lineId: string;
  /** false: paired by place and day, with another value (the capture warns). */
  sameValue: boolean;
}

export const BANK_VALUE_DIFFERS = 'BANK_VALUE_DIFFERS';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Shorter names say too little to tell two places apart. */
const MIN_PLACE_LENGTH = 4;

const daysApart = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;

const foldPlace = (text: string): string =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** The same place: equal names, or one inside the other, ignoring case, accents, punctuation and spaces. */
export function samePlace(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const [x, y] = [foldPlace(a), foldPlace(b)];
  if (x.length < MIN_PLACE_LENGTH || y.length < MIN_PLACE_LENGTH) return false;
  return x === y || x.includes(y) || y.includes(x);
}

const sameSide = (n: MergeNotification, l: MergeBankLine) => !!n.accountId && n.accountId === l.accountId && n.type === l.type;

export function bankMergePairs(notifications: readonly MergeNotification[], lines: readonly MergeBankLine[]): BankMergePair[] {
  const pairs: BankMergePair[] = [];
  const usedN = new Set<string>();
  const usedL = new Set<string>();

  const exact: Array<{ n: MergeNotification; l: MergeBankLine; gap: number }> = [];
  for (const n of notifications) {
    for (const l of lines) {
      if (!sameSide(n, l) || (n.cents !== l.cents && n.cents !== l.totalCents)) continue;
      const gap = daysApart(n.day, l.day);
      if (gap <= 1) exact.push({ n, l, gap });
    }
  }
  exact.sort((a, b) => a.gap - b.gap || a.n.id.localeCompare(b.n.id) || a.l.id.localeCompare(b.l.id));
  for (const { n, l } of exact) {
    if (usedN.has(n.id) || usedL.has(l.id)) continue;
    usedN.add(n.id);
    usedL.add(l.id);
    pairs.push({ notificationId: n.id, lineId: l.id, sameValue: true });
  }

  const restN = notifications.filter((n) => !usedN.has(n.id));
  const restL = lines.filter((l) => !usedL.has(l.id));
  const similar = (n: MergeNotification, l: MergeBankLine) => sameSide(n, l) && n.day === l.day && samePlace(n.place, l.place);
  for (const n of restN) {
    const mine = restL.filter((l) => similar(n, l));
    if (mine.length !== 1) continue;
    const l = mine[0]!;
    if (restN.filter((other) => similar(other, l)).length !== 1) continue;
    pairs.push({ notificationId: n.id, lineId: l.id, sameValue: false });
  }
  return pairs;
}

/** The notification's reading with the bank data; the warning BANK_VALUE_DIFFERS when the bank has another value. */
export function mergedReading(parsed: Record<string, unknown>, bank: BankFacts): Record<string, unknown> {
  const cents = parsed.amountCents;
  const differs = cents !== bank.amountCents && cents !== bank.installmentAmountCents;
  const out: Record<string, unknown> = { ...parsed, bank };
  if (differs && typeof parsed.warning !== 'string') out.warning = BANK_VALUE_DIFFERS;
  if (!differs && parsed.warning === BANK_VALUE_DIFFERS) delete out.warning;
  return out;
}

/** The bank data a reading carries (`parsed.bank`), or null when it has none of a valid shape. */
export function bankOf(parsed: unknown): BankFacts | null {
  const bank = parsed && typeof parsed === 'object' ? (parsed as { bank?: unknown }).bank : undefined;
  if (!bank || typeof bank !== 'object') return null;
  const b = bank as Record<string, unknown>;
  if (typeof b.pluggyTransactionId !== 'string' || !b.pluggyTransactionId || b.pluggyTransactionId.length > 112) return null;
  if (typeof b.amountCents !== 'number' || !Number.isSafeInteger(b.amountCents) || b.amountCents <= 0) return null;
  return b as unknown as BankFacts;
}

/** The capture a bank line was merged into (the hidden mark), or null. */
export function mergedIntoOf(parsed: unknown): string | null {
  const id = parsed && typeof parsed === 'object' ? (parsed as { mergedInto?: unknown }).mergedInto : undefined;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * The bank line whose reference (`pluggy:<id>`) the transaction of a confirmed capture gets: the line of a bank draft
 * (P50 02), or the posted line whose data a notification took (P50 04). A pending line gives none (its id may change).
 */
export function bankLineToReference(capture: { package: string; parsed: unknown }): string | null {
  if (capture.package === OPEN_FINANCE_PACKAGE) {
    const id = (capture.parsed as { pluggyTransactionId?: unknown } | null)?.pluggyTransactionId;
    return typeof id === 'string' && id.length > 0 && id.length <= 112 ? id : null;
  }
  const bank = bankOf(capture.parsed);
  return bank && !bank.pending ? bank.pluggyTransactionId : null;
}

const ACCOUNT_KINDS: ReadonlySet<string> = new Set(['PIX_OUT', 'PIX_IN']);

/**
 * P50 05 (decision 7): a bank-account draft the notification of the same Pix may absorb: a Pix sent or received of a
 * linked account. Never one side of a move between own accounts (`pairKey`), the savings' yield (`yieldDate`), a move of
 * a savings (`savingsName`) or a draft already merged.
 */
export function isAccountDraft(capture: { package: string; parsed: unknown }): boolean {
  if (capture.package !== OPEN_FINANCE_PACKAGE || !capture.parsed || typeof capture.parsed !== 'object') return false;
  const p = capture.parsed as Record<string, unknown>;
  return typeof p.kind === 'string' && ACCOUNT_KINDS.has(p.kind) && !p.pairKey && !p.yieldDate && !p.savingsName && !mergedIntoOf(p);
}

/**
 * P50 05: the pending notifications that never take the data of a bank-account line: both sides of a move between own
 * accounts (they are offered together as one transfer, capture-transfer.ts) and the XP captures.
 */
export function outsideAccountMerge(candidates: readonly PairCandidate[]): Set<string> {
  const out = new Set(candidates.filter((c) => c.package === XP_PACKAGE).map((c) => c.id));
  for (const pair of ownTransferPairs(candidates)) {
    out.add(pair.outId);
    out.add(pair.inId);
  }
  return out;
}
