import type { Prisma } from '../../generated/prisma/client.js';

/**
 * The ONE rule of "this entry is a balance adjustment, not income or spending".
 *
 * `adjustBalance` writes the difference as an entry of the account (so the balance and the statement are right), but the
 * money did not come in or go out: the app only corrected a number. The mark is the column `is_balance_adjustment`,
 * written by `adjustBalance` (and backfilled for the old ones by the migration). The balance of the account never uses
 * this rule: the adjustment stays in it, and in the statement, which shows it as an adjustment line.
 *
 * Whoever adds up income or spending adds `NOT_BALANCE_ADJUSTMENT_WHERE` to the query (or, after reading the entry with
 * `isBalanceAdjustment: true` selected, skips `isBalanceAdjustment(row)`), the way `settlement-income.ts` does for
 * settlements. `budgetSpendingWhere` already carries it, so everything built on it follows.
 */

/** The database filter: everything except the balance adjustments. */
export const NOT_BALANCE_ADJUSTMENT_WHERE: Prisma.TransactionWhereInput = { isBalanceAdjustment: false };

/** True for a balance adjustment. A row read without the column is never one here. */
export function isBalanceAdjustment(row: { isBalanceAdjustment?: boolean | null }): boolean {
  return row.isBalanceAdjustment === true;
}
