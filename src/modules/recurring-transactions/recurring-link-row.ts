import { Prisma } from '../../generated/prisma/client.js';
import { applyDefaultSharesInTx } from './recurring-default-shares.js';

/**
 * P34: the ONE way an entry that already exists becomes the occurrence of a recurrence (the job adopting it, the entry
 * typed by hand after the recurrence, "Já paguei" with an existing entry). Besides the link it
 *  - writes the forecast of the month as the planned amount (the amount stays what was paid),
 *  - fills the competence month when the entry is dated outside the occurrence's month (paid early: the guards then find
 *    it by the month it refers to) and remembers that it was the link that filled it,
 *  - applies the default split, unless the entry was split by hand.
 * The mark it leaves (`recurring_link_marks`) is what "desfazer" (recurring-unlink.ts) reads to put back exactly that.
 * The link is conditional (the entry still unlinked), so a writer that does not take the recurrence lock cannot link twice.
 * Run it inside the transaction that holds the recurrence lock.
 * @returns false when the entry was linked meanwhile (nothing was changed)
 */
export async function linkRowToOccurrence(
  tx: Prisma.TransactionClient,
  params: {
    householdId: string;
    recurringId: string;
    entry: { id: string; /** 'YYYY-MM-DD' */ day: string; competenceMonth: string | null };
    /** 'YYYY-MM-DD' of the occurrence. */
    due: string;
    /** 'YYYY-MM' the occurrence refers to. */
    reference: string;
    plannedAmount: number;
    /** The caller also moves the recurrence on from `from` to `to` ('YYYY-MM-DD'): remembered so the undo can put it back. */
    advance?: { from: string; to: string };
  },
): Promise<boolean> {
  const { householdId, recurringId, entry, due, reference } = params;
  const fillCompetence = entry.day.slice(0, 7) !== due.slice(0, 7) && entry.competenceMonth == null;
  const updated = await tx.transaction.updateMany({
    where: { id: entry.id, householdId, recurringTransactionId: null },
    data: {
      recurringTransactionId: recurringId,
      plannedAmount: new Prisma.Decimal(params.plannedAmount),
      ...(fillCompetence && { competenceMonth: reference }),
    },
  });
  if (updated.count !== 1) return false;
  const advanced = { advancedFrom: params.advance ? new Date(`${params.advance.from}T00:00:00.000Z`) : null, advancedTo: params.advance ? new Date(`${params.advance.to}T00:00:00.000Z`) : null };
  await tx.recurringLinkMark.upsert({
    where: { recurringTransactionId_transactionId: { recurringTransactionId: recurringId, transactionId: entry.id } },
    create: { householdId, recurringTransactionId: recurringId, transactionId: entry.id, competenceFilled: fillCompetence, ...advanced },
    update: { competenceFilled: fillCompetence, rejected: false, ...advanced },
  });
  const row = await tx.transaction.findFirst({ where: { id: entry.id, householdId } });
  if (row) await applyDefaultSharesInTx(tx, householdId, recurringId, row);
  return true;
}
