import type { Prisma } from '../../generated/prisma/client.js';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import { movementCashCents, type MovementType } from './investments.calc.js';

/**
 * The ONE place where the investments module moves the stored balance of an account (14/12/2026).
 *
 * The balance of an investment account is the cash at the broker: a buy takes from it, a sale or an income puts into it,
 * unless the movement is marked `outsideCash` (history that never went through the account) or is an OPENING. The rule is
 * `movementCashCents`, the same one the cash used to be summed with on every read; now it is applied once, when the
 * movement is written or removed, inside the caller's database transaction. Reads (account list, net worth, portfolio,
 * Open Finance check) take the balance as it is and never sum the movements again.
 *
 * It never creates a Transaction (no lançamento): see investments.no-double-count.test.ts.
 */
export type CashMovement = { type: MovementType; amount: { toNumber(): number }; outsideCash?: boolean | null };

/** What the movement does to the balance of the account, in cents. */
export function cashDeltaCents(m: CashMovement): number {
  return movementCashCents({ type: m.type, amountCents: Math.round(m.amount.toNumber() * 100), outsideCash: m.outsideCash ?? false });
}

/** Moves the balance of the account (the three stored fields) by `deltaCents`. No-op for zero. */
export async function applyCashDelta(tx: Prisma.TransactionClient, accountId: string, deltaCents: number): Promise<void> {
  if (deltaCents === 0) return;
  await lockAccountsInOrder(tx, [accountId]);
  await updateBalanceForNormalTransaction(tx, accountId, deltaCents / 100);
}
