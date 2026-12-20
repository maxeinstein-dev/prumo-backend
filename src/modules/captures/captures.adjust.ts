/**
 * P50 06: POST /captures/:id/apply-adjust. The item "O banco mostra diferente" (capture-adjust.ts) is closed by the user:
 *
 * - `apply` with INSTALLMENTS: the purchase becomes N installments through the replan of P48 04 (the original row is
 *   installment 1, the others are born in the next invoices; its refusals pass with their codes, and P48 06's
 *   `acknowledgePaidInvoices` goes along). Then, in one database transaction, the capture is claimed (PENDING ->
 *   CONFIRMED, tied to the purchase) and the bank line is referenced to it. P50 14: an item whose bank installments are
 *   a few cents off the purchase carries `installmentAmountCents`, and the replan takes it (the total becomes N x it). A second apply finds the series already in N
 *   (the replan changes nothing) and only claims.
 * - `apply` with AMOUNT: the one update (`updateTransaction`) writes the bank value; the block (split with people,
 *   recurrence) is read again under its lock, and the claim and the reference are written in the same transaction.
 * - `keep`: the purchase is untouched; the line is referenced to it and the capture is dismissed, so no later run offers it.
 *
 * The capture is never confirmed as another purchase (confirmCapture and linkCaptureToTransaction refuse it).
 */
import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError } from '../../shared/errors/index.js';
import { replanInstallments } from '../transactions/installment-replan.service.js';
import { getTransactionWithHousehold, updateTransaction } from '../transactions/transactions.service.js';
import { adjustOf, amountBlock, type CaptureAdjust } from './capture-adjust.js';
import type { ApplyAdjustInput } from './captures.schema.js';
import { CaptureTransactionRemovedError, loadCapture } from './captures.service.js';

export interface ApplyAdjustResult {
  capture: { id: string; status: 'CONFIRMED' | 'DISMISSED'; transactionId: string | null };
  transaction: Awaited<ReturnType<typeof getTransactionWithHousehold>> | null;
}

const lineOf = (parsed: unknown): string | null => {
  const id = (parsed as { pluggyTransactionId?: unknown } | null)?.pluggyTransactionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
};

async function referenceInTx(tx: Prisma.TransactionClient, householdId: string, transactionId: string, line: string | null) {
  if (!line) return;
  await tx.transactionExternalRef.createMany({ data: [{ householdId, transactionId, ref: `pluggy:${line}` }], skipDuplicates: true });
}

async function claimInTx(tx: Prisma.TransactionClient, householdId: string, captureId: string, adjust: CaptureAdjust, line: string | null) {
  const claimed = await tx.capturedNotification.updateMany({
    where: { id: captureId, householdId, status: 'PENDING' },
    data: { status: 'CONFIRMED', transactionId: adjust.transactionId },
  });
  if (claimed.count !== 1) throw new CodedError('CAPTURE_CHANGED_ELSEWHERE', 'The capture is no longer pending');
  await referenceInTx(tx, householdId, adjust.transactionId, line);
}

async function result(householdId: string, captureId: string, status: 'CONFIRMED' | 'DISMISSED', transactionId: string | null): Promise<ApplyAdjustResult> {
  return {
    capture: { id: captureId, status, transactionId },
    transaction: transactionId ? await getTransactionWithHousehold(transactionId, householdId) : null,
  };
}

export async function applyCaptureAdjust(scope: { householdId: string; userId: string }, captureId: string, input: ApplyAdjustInput): Promise<ApplyAdjustResult> {
  const { householdId } = scope;
  const capture = await loadCapture(householdId, captureId);
  const adjust = adjustOf(capture.parsed);
  if (!adjust) throw new CodedError('CAPTURE_NOT_ADJUST', 'This capture is not a purchase the bank shows otherwise');
  const line = lineOf(capture.parsed);

  // Repeats answer what was done (the same action again is not an error)
  if (capture.status === 'CONFIRMED' && input.action === 'apply') {
    if (!capture.transactionId) throw new CaptureTransactionRemovedError();
    return result(householdId, capture.id, 'CONFIRMED', capture.transactionId);
  }
  if (capture.status === 'DISMISSED' && input.action === 'keep') return result(householdId, capture.id, 'DISMISSED', null);
  if (capture.status !== 'PENDING') {
    throw new CodedError('CAPTURE_NOT_PENDING', `A ${capture.status.toLowerCase()} capture cannot be changed`, { status: capture.status.toLowerCase() });
  }

  if (input.action === 'keep') {
    await prisma.$transaction(async (tx) => {
      const dismissed = await tx.capturedNotification.updateMany({ where: { id: capture.id, householdId, status: 'PENDING' }, data: { status: 'DISMISSED' } });
      if (dismissed.count !== 1) throw new CodedError('CAPTURE_CHANGED_ELSEWHERE', 'The capture is no longer pending');
      // The purchase may have been deleted meanwhile: then there is nothing to reference
      const exists = await tx.transaction.count({ where: { id: adjust.transactionId, householdId } });
      if (exists === 1) await referenceInTx(tx, householdId, adjust.transactionId, line);
    });
    return result(householdId, capture.id, 'DISMISSED', null);
  }

  if (adjust.kind === 'INSTALLMENTS') {
    await replanInstallments(adjust.transactionId, householdId, {
      installments: adjust.installments,
      // P50 14: the installments as the bank charges them (the total takes the few cents of difference)
      ...(Number.isInteger(adjust.installmentAmountCents) && adjust.installmentAmountCents! > 0 ? { installmentAmountCents: adjust.installmentAmountCents } : {}),
      ...(input.acknowledgePaidInvoices !== undefined ? { acknowledgePaidInvoices: input.acknowledgePaidInvoices } : {}),
    });
    await prisma.$transaction((tx) => claimInTx(tx, householdId, capture.id, adjust, line));
    return result(householdId, capture.id, 'CONFIRMED', adjust.transactionId);
  }

  // AMOUNT: the block is read again under the lock of the one update; the claim goes in the same transaction
  await updateTransaction(
    adjust.transactionId,
    householdId,
    { amount: adjust.bankAmountCents / 100 },
    {
      beforeWrite: async (tx) => {
        const row = await tx.transaction.findFirst({
          where: { id: adjust.transactionId, householdId },
          select: { isSplit: true, recurringTransactionId: true, installmentId: true, _count: { select: { shares: true } }, settlement: { select: { id: true } } },
        });
        const block = row
          ? (amountBlock({ isSplit: row.isSplit, recurringTransactionId: row.recurringTransactionId, shares: row._count.shares, settlement: !!row.settlement }) ??
            (row.installmentId ? 'installment' : null))
          : null;
        if (block) throw new CodedError('CAPTURE_ADJUST_BLOCKED', 'The amount of this purchase cannot take the bank value (split with people, installment or recurrence): keep it as it is', { block });
      },
      inTransaction: (tx) => claimInTx(tx, householdId, capture.id, adjust, line),
    },
  );
  return result(householdId, capture.id, 'CONFIRMED', adjust.transactionId);
}
