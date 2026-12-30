import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { CategoryName, TransactionType } from '../../shared/enums/index.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import { getTransactionWithHousehold } from '../transactions/transactions.service.js';
import { bankLineToReference } from './capture-bank-merge.js';
import { readingOf } from './capture-pairing.js';
import { isSavingsMove } from './capture-savings.js';
import { CaptureTransactionRemovedError, captureSourceRef, isUniqueViolation, loadCapture, type ConfirmResult } from './captures.service.js';

/**
 * Confirms the draft of money put into, or taken out of, a savings of a goal (specs/tickets/cofrinho-na-reserva). It is a
 * TRANSFER with only the account side: the savings is no account, its value comes from the bank reading, and the net
 * worth counts it there (dashboard/reserves.loader.ts). Everything comes from the bank line, so the request has no body.
 * The capture is claimed in the database transaction that moves the balance: confirming twice writes once.
 */
export async function confirmSavingsMove(householdId: string, captureId: string): Promise<ConfirmResult> {
  const capture = await loadCapture(householdId, captureId);
  if (!isSavingsMove(capture.parsed)) throw new CodedError('CAPTURE_NOT_SAVINGS_MOVE', 'The capture is not a move of a savings');
  if (capture.status === 'CONFIRMED') {
    if (!capture.transactionId) throw new CaptureTransactionRemovedError();
    return resultOf(householdId, capture.id, capture.transactionId, false);
  }
  const status = capture.status.toLowerCase();
  if (capture.status !== 'PENDING') throw new CodedError('CAPTURE_NOT_PENDING', `A ${status} capture cannot be confirmed`, { status });

  const parsed = capture.parsed as { accountId?: unknown; savingsId?: unknown; type?: unknown; description?: unknown };
  const amount = new Prisma.Decimal(readingOf(capture.parsed)!.cents).div(100);
  const putAway = parsed.type === 'EXPENSE';
  // A savings back in the account's balance has nothing to move: the money is already counted there
  const savings = await prisma.openFinanceSavings.findFirst({ where: { id: String(parsed.savingsId), householdId, inPrumo: false }, select: { id: true } });
  if (!savings) throw new CodedError('CAPTURE_SAVINGS_GONE', 'The savings of this move was removed, or its money is in the account balance');
  const account = await prisma.account.findFirst({ where: { id: String(parsed.accountId), householdId, isActive: true }, select: { id: true } });
  if (!account) throw new NotFoundError('Account');

  try {
    const created = await prisma.$transaction(async (tx) => {
      await lockAccountsInOrder(tx, [account.id]);
      const row = await tx.transaction.create({
        data: {
          householdId,
          type: TransactionType.TRANSFER,
          categoryName: CategoryName.TRANSFER,
          ...(putAway ? { fromAccountId: account.id } : { toAccountId: account.id }),
          openFinanceSavingsId: savings.id,
          amount,
          description: typeof parsed.description === 'string' ? parsed.description.slice(0, 255) : null,
          // The draft is posted at noon in Brasilia of the bank's day (open-finance.import.ts)
          date: new Date(`${capture.postedAt.toISOString().slice(0, 10)}T00:00:00.000Z`),
          paid: true,
          sourceRef: captureSourceRef(capture.dedupKey),
        },
        select: { id: true },
      });
      const claimed = await tx.capturedNotification.updateMany({ where: { id: capture.id, householdId, status: 'PENDING' }, data: { status: 'CONFIRMED', transactionId: row.id } });
      if (claimed.count !== 1) throw new CodedError('CAPTURE_CHANGED_ELSEWHERE', 'The capture is no longer pending');
      await updateBalanceForNormalTransaction(tx, account.id, putAway ? -amount.toNumber() : amount.toNumber());
      const line = bankLineToReference(capture);
      if (line) await tx.transactionExternalRef.createMany({ data: [{ householdId, transactionId: row.id, ref: `pluggy:${line}` }], skipDuplicates: true });
      return row;
    });
    return resultOf(householdId, capture.id, created.id, true);
  } catch (error) {
    // Another confirmation won the race: answer its transaction
    const lost = isUniqueViolation(error) || (error as { code?: unknown }).code === 'CAPTURE_CHANGED_ELSEWHERE';
    const now = lost ? await loadCapture(householdId, captureId) : null;
    if (now?.status === 'CONFIRMED' && now.transactionId) return resultOf(householdId, now.id, now.transactionId, false);
    throw error;
  }
}

async function resultOf(householdId: string, id: string, transactionId: string, created: boolean): Promise<ConfirmResult> {
  return { created, capture: { id, status: 'CONFIRMED', transactionId }, transaction: await getTransactionWithHousehold(transactionId, householdId) };
}
