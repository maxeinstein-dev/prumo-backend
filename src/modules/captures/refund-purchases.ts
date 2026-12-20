/**
 * P50 07 and P50 12: the purchases a refund may give back, as `capture-refund-origin.ts` reads them. Shared by the card
 * import of Open Finance (a refund the bank lists becomes a capture) and the card OFX check (the "Falta no Prumo" item of a
 * refund): the same rule in both, so the same credit points to the same purchase wherever it comes from.
 *
 * A series of installments counts once, as its installment 1, with the total of the series (P48 03); what is already
 * refunded comes off.
 */
import { PURCHASE_FACTS_SELECT, isPlainPurchase, type PurchaseFacts } from '../transactions/refund-link.js';
import type { RefundPurchase } from './capture-refund-origin.js';

/** What each expense row must carry (the card import's query selects at least this). */
export const REFUND_PURCHASE_SELECT = {
  id: true,
  accountId: true,
  amount: true,
  date: true,
  description: true,
  categoryName: true,
  installmentId: true,
  installmentNumber: true,
  totalInstallments: true,
  refundOfTransactionId: true,
  ...PURCHASE_FACTS_SELECT,
} as const;

export type RefundPurchaseRow = {
  id: string;
  type: string;
  accountId: string | null;
  amount: unknown;
  date: Date;
  description?: string | null;
  categoryName?: string | null;
  installmentId?: string | null;
  installmentNumber?: number | null;
  isRefund?: boolean;
  refundOfTransactionId?: string | null;
  settlement?: { id: string } | null;
} & Partial<Omit<PurchaseFacts, 'type' | 'isRefund' | 'settlement'>>;

export interface RefundPurchaseDb {
  transaction: { findMany(args: unknown): Promise<RefundPurchaseRow[]> };
}

const ymd = (date: Date): string => date.toISOString().slice(0, 10);
const toCents = (amount: unknown) => Math.abs(Math.round(Number(amount) * 100));

/**
 * The purchases of `expenses` (card expenses of the lookback window, read with REFUND_PURCHASE_SELECT): each row, or its
 * whole series (the installments outside the window are read too), with what the refunds linked to it add up to.
 */
export async function refundPurchasesOf(db: RefundPurchaseDb, householdId: string, expenses: readonly RefundPurchaseRow[]): Promise<RefundPurchase[]> {
  const seriesIds = [...new Set(expenses.map((r) => r.installmentId).filter((id): id is string => !!id))];
  const seriesRows =
    seriesIds.length === 0
      ? []
      : (await db.transaction.findMany({ where: { householdId, installmentId: { in: seriesIds }, type: 'EXPENSE' }, select: REFUND_PURCHASE_SELECT })).filter(
          (r) => r.type === 'EXPENSE' && !!r.installmentId && seriesIds.includes(r.installmentId),
        );
  // A purchase: one row, or a series (every installment Prumo has of it).
  const groups = new Map<string, RefundPurchaseRow[]>();
  for (const r of [...expenses, ...seriesRows]) {
    const key = r.installmentId ? `s:${r.installmentId}` : r.id;
    const group = groups.get(key) ?? [];
    if (!group.some((g) => g.id === r.id)) group.push(r);
    groups.set(key, group);
  }
  const allIds = [...groups.values()].flat().map((r) => r.id);
  const refunded = new Map<string, number>();
  const linked = (await db.transaction.findMany({ where: { householdId, refundOfTransactionId: { in: allIds } }, select: { refundOfTransactionId: true, amount: true } })).filter(
    (r) => !!r.refundOfTransactionId && allIds.includes(r.refundOfTransactionId),
  );
  for (const r of linked) refunded.set(r.refundOfTransactionId!, (refunded.get(r.refundOfTransactionId!) ?? 0) + toCents(r.amount));
  return [...groups.values()].map((group) => {
    const head = [...group].sort((a, b) => (a.installmentNumber ?? 1) - (b.installmentNumber ?? 1) || a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id))[0]!;
    const facts = group.find((r) => expenses.includes(r)) ?? head;
    return {
      transactionId: head.id,
      accountId: head.accountId!,
      description: head.description ?? '',
      date: ymd(head.date),
      totalCents: group.reduce((sum, r) => sum + toCents(r.amount), 0),
      refundedCents: group.reduce((sum, r) => sum + (refunded.get(r.id) ?? 0), 0),
      plain: isPlainPurchase({
        type: facts.type,
        isRefund: facts.isRefund ?? false,
        paidByPersonId: facts.paidByPersonId ?? null,
        isBalanceAdjustment: facts.isBalanceAdjustment ?? false,
        invoicePaymentAccountId: facts.invoicePaymentAccountId ?? null,
        attachmentUrl: facts.attachmentUrl ?? null,
        settlement: facts.settlement ?? null,
      }),
      categoryName: head.categoryName ?? null,
    };
  });
}
