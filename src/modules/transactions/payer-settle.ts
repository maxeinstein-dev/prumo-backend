/**
 * The baixa of a pending expense that has a payer (P44 L4): `POST /transactions/:id/settle-payer`.
 *
 * The occurrence of a recurrence with a payer is born PENDING, with no account, as a reminder. The payer of the recurrence is
 * only the default: each month the user says who really paid it.
 *
 *   payer = 'person'  the person paid: the row is confirmed (paid) with the user's part (`amount`), still with no account; the
 *                     managed share "I owe" is born (`syncPayerShareInTx`) and no balance moves;
 *   payer = 'me'      the user paid the WHOLE bill (`amount`) from `accountId`: the row becomes an ordinary expense of that
 *                     account (debited once, by the whole amount), loses the payer and gets a share "they owe me" of
 *                     `theyOweMePercent` (default 50) for that person. The user's own spending is the rest.
 *
 * One database transaction with the row locked FOR UPDATE (then the account): a second call, simultaneous or later, reads a
 * row that is already paid and changes nothing, so the account is never debited twice. The recurrence is untouched: the
 * next occurrence is born pending again with the default payer, whatever was chosen here.
 */
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import { updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import { AccountType, TransactionType } from '../../shared/enums/index.js';
import { decimalFromCents } from '../people/people.common.js';
import { followLastAmountInTx } from '../recurring-transactions/recurring-follow.js';
import { assertPayerUsable, PAYER_SHARE_SOURCE, syncPayerShareInTx } from './payer-expense.js';
import { resolveAccountForTransaction } from './transactions.service.js';
import type { SettlePayerInput } from './transactions.schema.js';

export interface SettlePayerResult {
  /** False when the row was already paid (a repeated call): nothing was written. */
  changed: boolean;
}

export async function settlePayer(householdId: string, transactionId: string, input: SettlePayerInput, userId: string): Promise<SettlePayerResult> {
  const account = input.payer === 'me' ? await resolveAccountForTransaction(householdId, input.accountId!, userId) : null;
  if (account && account.type === AccountType.CREDIT) {
    throw new CodedError('PAYER_SETTLE_ON_CARD', 'The baixa of an expense paid by you cannot go to a credit card in this version: choose a bank account');
  }
  const totalCents = Math.round(input.amount * 100);

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM transactions WHERE id = ${transactionId}::uuid AND household_id = ${householdId}::uuid FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Transaction');

    const row = await tx.transaction.findUniqueOrThrow({
      where: { id: transactionId },
      select: {
        type: true, paid: true, paidByPersonId: true, recurringTransactionId: true, date: true, amount: true,
        _count: { select: { shares: true, splits: true } },
      },
    });

    // Already settled (a second tap, or two at the same time): nothing to do
    if (row.paid) {
      if (row.paidByPersonId || row.recurringTransactionId) return { changed: false };
      throw new CodedError('PAYER_NOTHING_TO_SETTLE', 'This expense has no payer to settle');
    }
    if (!row.paidByPersonId) throw new CodedError('PAYER_NOTHING_TO_SETTLE', 'This expense has no payer to settle');
    if (row.type !== TransactionType.EXPENSE) throw new CodedError('PAYER_ONLY_EXPENSE', 'Only an expense can be paid by another person');
    if (row._count.shares > 0 || row._count.splits > 0) throw new CodedError('PAYER_HAS_SPLIT', 'Remove the split of this expense before settling who paid');
    await assertPayerUsable(tx, householdId, row.paidByPersonId, userId);

    if (input.payer === 'person') {
      await tx.transaction.update({ where: { id: transactionId }, data: { paid: true, amount: decimalFromCents(totalCents) } });
      await syncPayerShareInTx(tx, transactionId);
      // The amount is the user's part, like the recurrence's: the recurrence may follow it (as confirming the value does)
      await followLastAmountInTx(tx, { id: transactionId, householdId, recurringTransactionId: row.recurringTransactionId, date: row.date, amount: row.amount.toNumber() }, { amount: totalCents / 100 });
      return { changed: true };
    }

    // I paid the whole bill: the account is debited once, the person owes me a part
    const personId = row.paidByPersonId;
    const percent = input.theyOweMePercent ?? 50;
    const theirCents = Math.min(totalCents, Math.round((totalCents * percent) / 100));
    await lockAccountsInOrder(tx, [account!.id]);
    await updateBalanceForNormalTransaction(tx, account!.id, -(totalCents / 100));
    await tx.transaction.update({
      where: { id: transactionId },
      data: { accountId: account!.id, paid: true, paidByPersonId: null, amount: decimalFromCents(totalCents) },
    });
    await tx.transactionShare.deleteMany({ where: { transactionId, source: PAYER_SHARE_SOURCE } });
    await tx.transactionShare.create({
      data: {
        householdId,
        transactionId,
        personId,
        direction: 'THEY_OWE_ME',
        amount: decimalFromCents(theirCents),
        source: 'manual',
        strategy: 'percent',
      },
    });
    return { changed: true };
  });
}
