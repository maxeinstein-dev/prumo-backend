import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError } from '../../shared/errors/index.js';
import { TransactionType } from '../../shared/enums/index.js';
import { isInvoicePayment } from './invoice-payment-link.js';
import { isBalanceAdjustment } from './balance-adjustment.js';

/**
 * P48 #01: the ONE rule of "this refund gives back that purchase" (`Transaction.refundOfTransactionId`).
 *
 * - Only a refund carries the link: an INCOME row marked `isRefund` (TRANSACTION_REFUND_LINK_NOT_REFUND otherwise).
 * - The target is a plain purchase of the same household: an EXPENSE that is not a refund, not the payment of an invoice,
 *   not paid by another person, not a balance adjustment and not the Pix that settles a debt with a person
 *   (TRANSACTION_REFUND_TARGET_NOT_PURCHASE); unknown or of another household is TRANSACTION_REFUND_TARGET_NOT_FOUND.
 * - The refunds linked to a purchase add up, in cents, to at most its amount (TRANSACTION_REFUND_OVER_PURCHASE, with
 *   `params.remaining` in reais: how much can still be refunded).
 *
 * The check runs inside the caller's database transaction and locks the purchase first, so two refunds saved at the same
 * time cannot both pass the ceiling. Nothing here changes a balance: the refund moves money like any income, and the
 * spending of the category already takes it off (budget-spending.ts), linked or not.
 */

const toCents = (value: Prisma.Decimal | number) => Math.round(Math.abs(Number(value)) * 100);

/** The fields of a row that say whether it is a plain purchase (what can be refunded). */
export interface PurchaseFacts {
  type: string;
  isRefund: boolean;
  paidByPersonId: string | null;
  isBalanceAdjustment: boolean;
  invoicePaymentAccountId: string | null;
  attachmentUrl: string | null;
  settlement: { id: string } | null;
}

/** What `PurchaseFacts` reads, for a Prisma select. */
export const PURCHASE_FACTS_SELECT = {
  type: true,
  isRefund: true,
  paidByPersonId: true,
  isBalanceAdjustment: true,
  invoicePaymentAccountId: true,
  attachmentUrl: true,
  settlement: { select: { id: true } },
} as const;

/**
 * A plain purchase: an expense that is not a refund, not the payment of an invoice, not paid by another person, not a
 * balance adjustment and not the Pix that settles a debt with a person.
 */
export function isPlainPurchase(row: PurchaseFacts): boolean {
  return (
    row.type === TransactionType.EXPENSE &&
    !row.isRefund &&
    !row.paidByPersonId &&
    !isBalanceAdjustment(row) &&
    !isInvoicePayment(row) &&
    !row.settlement
  );
}

/**
 * What can still be refunded of a row: the rest of a plain purchase, 0 on anything else. In reais. `total` is the ceiling
 * when it is not the row's own amount (P48 03: the sum of its series of installments).
 */
export function refundableOf(row: PurchaseFacts & { amount: Prisma.Decimal | number }, refundedAmount: number, total?: number): number {
  if (!isPlainPurchase(row)) return 0;
  const totalCents = total === undefined ? toCents(row.amount) : Math.round(total * 100);
  return Math.max(0, totalCents - Math.round(refundedAmount * 100)) / 100;
}

/** The link only belongs on a refund. `refundOfTransactionId` null/undefined means "no link" and always passes. */
export function assertRefundLinkShape(refundOfTransactionId: string | null | undefined, type: string, isRefund: boolean): void {
  if (!refundOfTransactionId) return;
  if (type !== TransactionType.INCOME || !isRefund) {
    throw new CodedError('TRANSACTION_REFUND_LINK_NOT_REFUND', 'Only a refund (an income marked isRefund) can be linked to a purchase');
  }
}

/**
 * P48 03: the rows the refunds of a purchase are counted against. A row of a series of installments (`installmentId`)
 * stands for the WHOLE purchase: every expense of that series in the household (only the installments that exist, for a
 * history imported from the middle). Any other row stands for itself. `totalCents` is the ceiling of the refunds.
 */
export interface PurchaseScope {
  ids: string[];
  totalCents: number;
}

type Db = Prisma.TransactionClient | typeof prisma;

export async function purchaseScopeOf(
  db: Db,
  householdId: string,
  row: { id: string; installmentId: string | null; amount: Prisma.Decimal | number },
): Promise<PurchaseScope> {
  if (!row.installmentId) return { ids: [row.id], totalCents: toCents(row.amount) };
  const series = await db.transaction.findMany({
    where: { householdId, installmentId: row.installmentId, type: TransactionType.EXPENSE },
    select: { id: true, amount: true },
  });
  if (!series.some((r) => r.id === row.id)) series.push({ id: row.id, amount: new Prisma.Decimal(row.amount) });
  return { ids: series.map((r) => r.id), totalCents: series.reduce((sum, r) => sum + toCents(r.amount), 0) };
}

/** Locks rows in id order (the order every writer of a series uses, so two writers never wait on each other in a circle). */
async function lockRowsInOrder(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) return;
  await tx.$queryRaw`SELECT id FROM transactions WHERE id IN (${Prisma.join(sorted.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
}

/**
 * Locks the purchase and checks that a refund of `amount` linked to it fits. `refundId` is the refund being edited (its
 * own current amount is not counted twice); absent on create. P48 03: on an installment the ceiling is the whole series
 * (every installment is locked, in id order, so two refunds made from different installments at once cannot both pass).
 */
export async function assertRefundFitsInTx(
  tx: Prisma.TransactionClient,
  params: { householdId: string; purchaseId: string; amount: number; refundId?: string },
): Promise<void> {
  const { householdId, purchaseId, amount, refundId } = params;
  const head = await tx.transaction.findFirst({ where: { id: purchaseId, householdId }, select: { installmentId: true } });
  if (!head) {
    throw new CodedError('TRANSACTION_REFUND_TARGET_NOT_FOUND', 'The purchase of this refund was not found in this household');
  }
  const series = head.installmentId
    ? await tx.transaction.findMany({ where: { householdId, installmentId: head.installmentId }, select: { id: true } })
    : [];
  await lockRowsInOrder(tx, [purchaseId, ...series.map((r) => r.id)]);
  const purchase = await tx.transaction.findFirst({
    where: { id: purchaseId, householdId },
    select: { id: true, amount: true, installmentId: true, ...PURCHASE_FACTS_SELECT },
  });
  if (!purchase) {
    throw new CodedError('TRANSACTION_REFUND_TARGET_NOT_FOUND', 'The purchase of this refund was not found in this household');
  }
  if (!isPlainPurchase(purchase)) {
    throw new CodedError('TRANSACTION_REFUND_TARGET_NOT_PURCHASE', 'Only a plain purchase can be refunded');
  }
  const scope = await purchaseScopeOf(tx, householdId, purchase);
  const others = await tx.transaction.aggregate({
    where: { refundOfTransactionId: { in: scope.ids }, ...(refundId && { id: { not: refundId } }) },
    _sum: { amount: true },
  });
  const remainingCents = scope.totalCents - toCents(others._sum.amount ?? 0);
  if (toCents(amount) > remainingCents) {
    throw new CodedError('TRANSACTION_REFUND_OVER_PURCHASE', 'The refunds of this purchase would add up to more than its amount', {
      remaining: Math.max(0, remainingCents) / 100,
    });
  }
}

/** One refund linked to a purchase, as the detail of the purchase lists it. */
export interface LinkedRefund {
  id: string;
  amount: number;
  /** `YYYY-MM-DD` */
  date: string;
  description: string | null;
}

/** What the detail of a row says about refunds (GET /transactions/:id). */
export interface RefundDetail {
  /** Sum of the refunds linked to this row (0 when none, and on any row that is not a purchase). */
  refundedAmount: number;
  /** What can still be refunded: the rest of a plain purchase, 0 on anything else (the screen offers "Estornar" above 0). */
  refundableAmount: number;
  /**
   * P48 03: the amount the refunds are counted against: the row itself, or the sum of its series of installments (the
   * whole purchase). 0 on a row that is not an expense.
   */
  purchaseTotal: number;
  /** The refunds of the purchase (of the whole series, on an installment). */
  refunds: LinkedRefund[];
  /** The purchase this refund gives back; null when the row is not a linked refund (or the purchase is gone). */
  refundOf: LinkedRefund | null;
}

const ymd = (date: Date) => date.toISOString().slice(0, 10);
const linked = (row: { id: string; amount: Prisma.Decimal; date: Date; description: string | null }): LinkedRefund => ({
  id: row.id,
  amount: toCents(row.amount) / 100,
  date: ymd(row.date),
  description: row.description,
});

/** The refunds of a purchase and the purchase of a refund, for the detail of one row. */
export async function refundDetailOf(transactionId: string, householdId: string): Promise<RefundDetail> {
  const select = { id: true, amount: true, date: true, description: true } as const;
  const row = await prisma.transaction.findFirst({
    where: { id: transactionId, householdId },
    select: { id: true, amount: true, installmentId: true, ...PURCHASE_FACTS_SELECT, refundOf: { select } },
  });
  const isExpense = row?.type === TransactionType.EXPENSE;
  const scope = row && isExpense ? await purchaseScopeOf(prisma, householdId, row) : { ids: [transactionId], totalCents: 0 };
  const refunds = await prisma.transaction.findMany({
    where: { householdId, refundOfTransactionId: { in: scope.ids } },
    select,
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });
  const list = refunds.map(linked);
  const refundedCents = list.reduce((sum, r) => sum + Math.round(r.amount * 100), 0);
  return {
    refundedAmount: refundedCents / 100,
    refundableAmount: row && isPlainPurchase(row) ? Math.max(0, scope.totalCents - refundedCents) / 100 : 0,
    purchaseTotal: scope.totalCents / 100,
    refunds: list,
    refundOf: row?.refundOf ? linked(row.refundOf) : null,
  };
}

/** What the statement list says about the refunds of one purchase. */
export interface PurchaseRefundFacts {
  /** Sum of the refunds linked to the purchase (to any installment of it, on a series). */
  refunded: number;
  /** The ceiling: the row itself, or the sum of its series. */
  total: number;
}

/**
 * How much of each purchase of a page was refunded, and its total, in at most THREE queries for the whole page (never one
 * per row): the refunds of the single purchases; and, when the page has installments (P48 03), the sum of each series
 * and the refunds linked to any installment of it. Purchases without a linked refund get 0.
 */
export async function refundFactsByPurchase(
  rows: Array<{ id: string; householdId: string; installmentId: string | null; amount: Prisma.Decimal | number }>,
): Promise<Map<string, PurchaseRefundFacts>> {
  const result = new Map<string, PurchaseRefundFacts>();
  if (rows.length === 0) return result;
  const single = rows.filter((r) => !r.installmentId);
  const inSeries = rows.filter((r) => r.installmentId);
  const seriesKey = (householdId: string, installmentId: string) => `${householdId}|${installmentId}`;

  const singleRefunded = new Map<string, number>();
  if (single.length > 0) {
    const sums = await prisma.transaction.groupBy({
      by: ['refundOfTransactionId'],
      where: { refundOfTransactionId: { in: single.map((r) => r.id) } },
      _sum: { amount: true },
    });
    for (const s of sums) if (s.refundOfTransactionId) singleRefunded.set(s.refundOfTransactionId, toCents(s._sum.amount ?? 0));
  }
  for (const r of single) result.set(r.id, { refunded: (singleRefunded.get(r.id) ?? 0) / 100, total: toCents(r.amount) / 100 });
  if (inSeries.length === 0) return result;

  const households = [...new Set(inSeries.map((r) => r.householdId))];
  const installmentIds = [...new Set(inSeries.map((r) => r.installmentId as string))];
  const [totals, refunds] = await Promise.all([
    prisma.transaction.groupBy({
      by: ['householdId', 'installmentId'],
      where: { householdId: { in: households }, installmentId: { in: installmentIds }, type: TransactionType.EXPENSE },
      _sum: { amount: true },
    }),
    prisma.transaction.findMany({
      where: { refundOf: { householdId: { in: households }, installmentId: { in: installmentIds }, type: TransactionType.EXPENSE } },
      select: { amount: true, refundOf: { select: { householdId: true, installmentId: true } } },
    }),
  ]);
  const totalBySeries = new Map<string, number>();
  for (const t of totals) if (t.installmentId) totalBySeries.set(seriesKey(t.householdId, t.installmentId), toCents(t._sum.amount ?? 0));
  const refundedBySeries = new Map<string, number>();
  for (const r of refunds) {
    if (!r.refundOf?.installmentId) continue;
    const key = seriesKey(r.refundOf.householdId, r.refundOf.installmentId);
    refundedBySeries.set(key, (refundedBySeries.get(key) ?? 0) + toCents(r.amount));
  }
  for (const r of inSeries) {
    const key = seriesKey(r.householdId, r.installmentId as string);
    result.set(r.id, { refunded: (refundedBySeries.get(key) ?? 0) / 100, total: (totalBySeries.get(key) ?? toCents(r.amount)) / 100 });
  }
  return result;
}

/**
 * P48 02: what an edit of a purchase must respect once refunds are linked to it. Runs inside the caller's database
 * transaction AFTER the purchase row is locked (the same lock a new refund takes in `assertRefundFitsInTx`), so a refund
 * saved at the same time cannot slip between the check and the write.
 *
 * - It stays a plain purchase (`staysPurchase`): an expense that becomes an income, or one paid by another person, is
 *   refused with TRANSACTION_REFUNDED_PURCHASE_TYPE.
 * - Its amount is not below what was refunded: TRANSACTION_PURCHASE_BELOW_REFUNDED with `params.minimum` in reais.
 *
 * A purchase without linked refunds passes untouched.
 */
export async function assertPurchaseKeepsRefundsInTx(
  tx: Prisma.TransactionClient,
  params: { purchaseId: string; amount: number; staysPurchase: boolean },
): Promise<void> {
  const row = await tx.transaction.findUnique({ where: { id: params.purchaseId }, select: { id: true, householdId: true, installmentId: true, amount: true } });
  if (!row) return;
  // P48 03: an installment answers for the whole purchase: the refunds of the series, against the series with this
  // installment at its new amount
  const scope = await purchaseScopeOf(tx, row.householdId, row);
  const linkedRefunds = await tx.transaction.aggregate({
    where: { refundOfTransactionId: { in: scope.ids } },
    _sum: { amount: true },
    _count: { _all: true },
  });
  if (linkedRefunds._count._all === 0) return;
  if (!params.staysPurchase) {
    throw new CodedError('TRANSACTION_REFUNDED_PURCHASE_TYPE', 'A purchase with linked refunds stays a purchase: unlink or delete the refunds first');
  }
  const refundedCents = toCents(linkedRefunds._sum.amount ?? 0);
  const othersCents = scope.totalCents - toCents(row.amount);
  if (othersCents + toCents(params.amount) < refundedCents) {
    throw new CodedError('TRANSACTION_PURCHASE_BELOW_REFUNDED', 'The amount of this purchase cannot go below what was already refunded', {
      minimum: Math.max(0, refundedCents - othersCents) / 100,
    });
  }
}

/** What to do with the refunds linked to a purchase being deleted (DELETE ?refunds=). `ask` refuses when there are any. */
export type RefundsOnDelete = 'ask' | 'delete' | 'keep';

/**
 * P48 02: the refunds linked to a purchase about to be deleted (the row is already locked by the delete). With `ask` and
 * at least one refund, refuses with TRANSACTION_PURCHASE_HAS_REFUNDS (409, `params.count`), so the screen asks. Returns
 * the ids of the refunds to delete with it (`delete`); `keep` returns none and the foreign key (ON DELETE SET NULL)
 * leaves them as loose refunds.
 */
export async function refundsToDeleteWithPurchase(
  tx: Prisma.TransactionClient,
  purchaseId: string,
  householdId: string,
  choice: RefundsOnDelete,
): Promise<string[]> {
  if (choice === 'keep') return [];
  const refunds = await tx.transaction.findMany({
    where: { refundOfTransactionId: purchaseId, householdId },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  if (refunds.length === 0) return [];
  if (choice === 'ask') {
    throw new CodedError('TRANSACTION_PURCHASE_HAS_REFUNDS', 'This purchase has linked refunds: say whether to delete them too or keep them (refunds=delete|keep)', {
      count: refunds.length,
    });
  }
  return refunds.map((r) => r.id);
}
