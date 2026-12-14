import type { Prisma } from '../../generated/prisma/client.js';

/**
 * The ONE rule of "this entry is a settlement with a person, not income" (P37 L1).
 *
 * The money a person paid back (a settlement RECEIVED) is kept as an INCOME entry of the account so the balance is
 * right, but it is not income of the household: it only settles what the person owed on a split expense. The mark is
 * the link of the entry to a settlement (settlements.transaction_id), so there is no flag to keep in step and old
 * settlements are covered without a data change.
 *
 * The same rule, mirrored (P44 L3): the Pix I paid a person (a settlement PAID, an EXPENSE entry of the account) is not
 * spending of the household either. What it pays is a bill the person paid for me, and that bill already counted as an
 * expense of its own (P44 L1), so counting the Pix would count the money twice. It stays in the balance of the account and
 * in the statement; only spending leaves it. Whoever adds up spending skips `isPaidSettlement(row)` (or `expenseDelta`,
 * which does), and a query that filters in the database adds `NOT_PAID_SETTLEMENT_WHERE`.
 *
 * Whoever adds up income reads the entry with `SETTLEMENT_LINK` and skips it when `isSettlement(row)`; a query that
 * filters in the database adds `NOT_SETTLEMENT_INCOME_WHERE`. The balance of the account never uses this: the
 * settlement stays in it.
 */

/** What to read with an entry (`include` or `select`) for `isSettlement` to answer. */
export const SETTLEMENT_LINK = { settlement: { select: { id: true } } } as const;

/** An INCOME entry linked to a settlement. A row read without `SETTLEMENT_LINK` is never a settlement here. */
export function isSettlement(row: { type: string; settlement?: { id: string } | null }): boolean {
  return row.type === 'INCOME' && row.settlement != null;
}

/** The same rule as a database filter: everything except the settlement entries. */
export const NOT_SETTLEMENT_INCOME_WHERE: Prisma.TransactionWhereInput = { NOT: { type: 'INCOME', settlement: { isNot: null } } };

/** An EXPENSE entry linked to a settlement (the Pix I paid a person). A row read without `SETTLEMENT_LINK` is never one. */
export function isPaidSettlement(row: { type: string; settlement?: { id: string } | null }): boolean {
  return row.type === 'EXPENSE' && row.settlement != null;
}

/** The same rule as a database filter: everything except the settlement entries of the expense side. */
export const NOT_PAID_SETTLEMENT_WHERE: Prisma.TransactionWhereInput = { NOT: { type: 'EXPENSE', settlement: { isNot: null } } };
