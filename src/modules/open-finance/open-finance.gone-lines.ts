/**
 * Card lines the bank no longer lists (P50 15). A purchase of the open bill comes PENDING and keeps its id when it is
 * posted, except when its data change so much that Pluggy deletes the line and creates another one. What Prumo tied to
 * the deleted line (a transaction with its reference, or its capture in the box, dismissed or confirmed) then has to meet
 * the new line, or the purchase would come twice.
 *
 * "Gone" = every line it is tied to is out of the listing of a card that was read in full, on a day the listing surely
 * covers (`firstDay`). While its line is listed, nothing here offers it to another line.
 *
 * Pure: the import reads and writes.
 */
import { adjustOf } from '../captures/capture-adjust.js';
import { mergedIntoOf } from '../captures/capture-bank-merge.js';

/** A capture of the 'open-finance' package, as stored. */
export interface StoredDraft {
  id?: string;
  status?: string;
  postedAt?: Date;
  transactionId?: string | null;
  parsed?: unknown;
}

/** The capture of a line that is gone. */
export interface GoneDraft {
  id: string;
  status: string;
  type: 'EXPENSE' | 'INCOME';
  accountId: string;
  /** Cents of the whole purchase. */
  cents: number;
  /** N of a purchase in installments; 1 when paid at once. */
  installments: number;
  day: string;
  place: string;
  /** The transaction it became, when it was confirmed and the transaction still exists. */
  transactionId: string | null;
}

const CARD_KINDS: ReadonlySet<unknown> = new Set(['CARD_PURCHASE', 'REFUND']);

export function goneLines(input: {
  /** Lines each transaction is referenced to. */
  bankLines: ReadonlyMap<string, readonly string[]>;
  drafts: readonly StoredDraft[];
  /** Every line the bank listed in this run, whatever its kind. */
  listed: ReadonlySet<string>;
  /** Cards read in full in this run. */
  cards: ReadonlySet<string>;
  firstDay: string;
  /** Notifications still waiting in the box: the merge (P50 04) decides about their line. */
  waitingNotificationIds: ReadonlySet<string>;
}): { transactionGone(transactionId: string, accountId: string, day: string): boolean; drafts: GoneDraft[] } {
  const { bankLines, listed, cards, firstDay } = input;
  const transactionGone = (transactionId: string, accountId: string, day: string): boolean => {
    const lines = bankLines.get(transactionId) ?? [];
    return lines.length > 0 && cards.has(accountId) && day >= firstDay && lines.every((id) => !listed.has(id));
  };

  const holderOf = new Map<string, string>();
  for (const [transactionId, lines] of bankLines) for (const line of lines) holderOf.set(line, transactionId);
  const lineOf = (parsed: unknown) => (parsed as { pluggyTransactionId?: unknown } | null | undefined)?.pluggyTransactionId;
  // A notification that took another line since then: the purchase is already met.
  const metNotifications = new Set(
    input.drafts.filter((d) => listed.has(String(lineOf(d.parsed)))).map((d) => mergedIntoOf(d.parsed)).filter((id): id is string => !!id),
  );

  const drafts: GoneDraft[] = [];
  for (const draft of input.drafts) {
    const p = (draft.parsed ?? {}) as Record<string, unknown>;
    const line = lineOf(p);
    if (!draft.id || !draft.postedAt || typeof line !== 'string' || listed.has(line)) continue;
    if (!CARD_KINDS.has(p.kind) || p.source !== 'open-finance' || adjustOf(p)) continue;
    if (typeof p.accountId !== 'string' || !cards.has(p.accountId) || typeof p.amountCents !== 'number') continue;
    const day = draft.postedAt.toISOString().slice(0, 10);
    if (day < firstDay) continue;
    const notification = mergedIntoOf(p);
    if (notification && (input.waitingNotificationIds.has(notification) || metNotifications.has(notification))) continue;
    const transactionId = draft.transactionId ?? holderOf.get(line) ?? null;
    if (transactionId && (bankLines.get(transactionId) ?? []).some((id) => listed.has(id))) continue;
    drafts.push({
      id: draft.id,
      status: draft.status ?? '',
      type: p.type === 'INCOME' ? 'INCOME' : 'EXPENSE',
      accountId: p.accountId,
      cents: p.amountCents,
      installments: typeof p.installments === 'number' ? p.installments : 1,
      day,
      place: typeof p.description === 'string' ? p.description : '',
      transactionId,
    });
  }
  return { transactionGone, drafts };
}
