/**
 * P50 06: "O banco mostra diferente". A purchase Prumo already has on the card (confirmed from a notification, or typed
 * by hand) that the bank lists in installments (Prumo has it in cash, with the total) or with another value becomes a
 * capture of the bank line (`of:<id>`) whose reading carries `adjust`: the transaction it is about and the fix offered.
 * Nothing is fixed by itself: the user applies the fix or keeps the purchase as it is (POST /captures/:id/apply-adjust).
 * The capture is never confirmed as a new purchase nor linked ("É a mesma"): the purchase is already in the books.
 */
export type AdjustBlock = 'split' | 'recurrence';

/** What Prumo has, as the item was made (the screen shows it next to what the bank says). */
export interface AdjustPrumo {
  amountCents: number;
  /** 'YYYY-MM-DD' */
  date: string;
  description: string;
}

export type CaptureAdjust =
  | {
      transactionId: string;
      kind: 'INSTALLMENTS';
      installments: number;
      /** P50 14: each installment as the bank charges it, when N x installment is not Prumo's total (a few cents off). */
      installmentAmountCents?: number;
      prumo: AdjustPrumo;
    }
  | {
      transactionId: string;
      kind: 'AMOUNT';
      bankAmountCents: number;
      /** Why the bank value is not offered (split with people, occurrence of a recurrence): only "keep". */
      blocked?: AdjustBlock;
      prumo: AdjustPrumo;
    };

/** The fix a capture reading offers; null for every other capture. */
export function adjustOf(parsed: unknown): CaptureAdjust | null {
  const adjust = (parsed as { adjust?: unknown } | null)?.adjust as Partial<CaptureAdjust> | undefined;
  if (!adjust || typeof adjust !== 'object' || typeof adjust.transactionId !== 'string') return null;
  if (adjust.kind === 'INSTALLMENTS' && Number.isInteger(adjust.installments) && (adjust.installments as number) > 1) return adjust as CaptureAdjust;
  if (adjust.kind === 'AMOUNT' && Number.isInteger((adjust as { bankAmountCents?: unknown }).bankAmountCents)) return adjust as CaptureAdjust;
  return null;
}

/**
 * Which Prumo purchases may get the item: the ones that came from a capture (`notif:`) or were typed by hand (no
 * reference). A row imported from a file (OFX, the spreadsheet) has its own reconciliation.
 */
export function adjustableSource(sourceRef: string | null | undefined): boolean {
  return !sourceRef || sourceRef.startsWith('notif:');
}

/** Why a purchase may not take another value from the bank (the same rule the card OFX has, `updateBlocked`). */
export function amountBlock(row: {
  isSplit?: boolean | null;
  recurringTransactionId?: string | null;
  shares?: number;
  settlement?: boolean;
}): AdjustBlock | null {
  if (row.isSplit || (row.shares ?? 0) > 0 || row.settlement) return 'split';
  if (row.recurringTransactionId) return 'recurrence';
  return null;
}
