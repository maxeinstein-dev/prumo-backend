import { createHash } from 'node:crypto';
import type { InstallmentCheck } from './open-finance.installments.js';

/**
 * Log of the installment check of a card (P25 L7): the "Parcelas diferentes do banco" notice is computed live and gone
 * once the next invoice OFX fixes Prumo, so a divergence seen on the day of a purchase could not be looked at later. Each
 * check that finds differences is kept with both sides of every divergence (Prumo's row and the bank's, date, month and
 * amount); a check equal to the last record of the card is not kept again, and a clean check is kept once, right after
 * differences, to show when they went away. Written from GET /open-finance/cards (the check only reads the bank).
 */

export interface InstallmentLogDb {
  installmentCheckRecord: {
    findFirst(args: unknown): Promise<{ fingerprint: string } | null>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
}

/** sha256 of what the check found (counts and divergences, in their stable order). */
function fingerprintOf(check: InstallmentCheck): string {
  return createHash('sha256').update(JSON.stringify(check.divergences)).digest('hex');
}

const CLEAN = fingerprintOf({ matched: 0, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] });

export async function recordInstallmentCheck(
  db: InstallmentLogDb,
  input: { householdId: string; accountId: string; check: InstallmentCheck; checkedAt?: Date },
): Promise<void> {
  const fingerprint = fingerprintOf(input.check);
  const last = await db.installmentCheckRecord.findFirst({
    where: { householdId: input.householdId, accountId: input.accountId },
    orderBy: { checkedAt: 'desc' },
    select: { fingerprint: true },
  });
  if (last?.fingerprint === fingerprint) return;
  // A clean check matters only after differences: it tells when they went away
  if (fingerprint === CLEAN && !last) return;
  await db.installmentCheckRecord.create({
    data: {
      householdId: input.householdId,
      accountId: input.accountId,
      checkedAt: input.checkedAt ?? new Date(),
      matched: input.check.matched,
      waiting: input.check.waiting,
      divergences: input.check.divergences,
      fingerprint,
    },
  });
}
