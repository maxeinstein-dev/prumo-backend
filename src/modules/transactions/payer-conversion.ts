/**
 * Conversion of an expense that already exists (P44 L2): `PUT /transactions/:id/payer`.
 *
 *   me -> person   the account gets back what the expense took, the row loses its account and gets a payer, and the
 *                  managed "I owe them" share is created (all through `payer-expense.ts`);
 *   person -> me   the row gets an account (debited again when it is paid), loses the payer and the share;
 *   person -> person  the column and the share change, no balance moves.
 *
 * One database transaction, with the row locked FOR UPDATE and then the account: a second simultaneous call waits, then
 * reads a row that is already converted and does nothing (idempotent), so the balance is never given back twice.
 * `dryRun` runs the very same code and rolls back, so what it shows is what the real call would do.
 *
 * It is deliberately not `updateTransaction`: that one cannot clear `accountId` and has four interlaced balance cases.
 */
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import { updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import { AccountType, TransactionType } from '../../shared/enums/index.js';
import { assertPurchaseKeepsRefundsInTx } from './refund-link.js';
import { storedToCents } from '../people/money.js';
import { assertPayerUsable, syncPayerShareInTx } from './payer-expense.js';
import { isInvoicePayment } from './invoice-payment-link.js';
import { resolveAccountForTransaction } from './transactions.service.js';

export interface ConvertPayerInput {
  /** The person who paid, or null for "I paid" (then `accountId` says which account). */
  paidByPersonId: string | null;
  accountId?: string;
  dryRun?: boolean;
}

export interface PayerConversionResult {
  dryRun: boolean;
  /** False when nothing had to change (same person, or already "I paid"). */
  changed: boolean;
  /** The variation by account (empty when no balance moves). */
  accounts: Array<{ accountId: string; name: string; before: number; after: number }>;
  /** The managed share that exists (or would exist) after the call; null for "I paid" or a pending expense. */
  share: { personId: string; direction: 'I_OWE_THEM'; amount: number } | null;
}

/** A row that came from the bank or from a notification: the money really left the account, it is never converted. */
function cameFromTheBank(sourceRef: string | null): boolean {
  // The spreadsheet ('maxfin:') is the user's own record; everything else with a sourceRef (ofx:, pluggy:, notif:) is the bank
  return sourceRef !== null && !sourceRef.startsWith('maxfin:');
}

type Share = NonNullable<PayerConversionResult['share']>;
const shareOf = (personId: string, amount: number): Share => ({ personId, direction: 'I_OWE_THEM', amount });
const centsToNumber = (cents: number): number => cents / 100;

export async function convertPayer(
  householdId: string,
  transactionId: string,
  input: ConvertPayerInput,
  userId: string,
): Promise<PayerConversionResult> {
  const target = input.paidByPersonId;
  const dryRun = input.dryRun === true;
  if (target !== null && input.accountId) {
    throw new CodedError('PAYER_NO_ACCOUNT', 'An expense paid by another person leaves no account: do not send an account');
  }
  if (target === null && !input.accountId) {
    // "I paid" needs the account the money leaves (checked again below once the row is known to have changed)
    const probe = await prisma.transaction.findFirst({ where: { id: transactionId, householdId }, select: { paidByPersonId: true, accountId: true } });
    if (!probe) throw new NotFoundError('Transaction');
    if (probe.paidByPersonId) throw new CodedError('PAYER_ACCOUNT_REQUIRED', 'Say which account paid: accountId is required to go back to "I paid"');
  }
  // Same rules as creating one: an active account the user may write on (404 / 403); a card is not accepted in v1
  const newAccount = input.accountId ? await resolveAccountForTransaction(householdId, input.accountId, userId) : null;
  if (newAccount && newAccount.type === AccountType.CREDIT) {
    throw new CodedError('PAYER_BACK_TO_CARD', 'An expense paid by another person cannot go back to a credit card in this version: choose a bank account');
  }

  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // The row first, then the account: the same order for every conversion
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM transactions WHERE id = ${transactionId}::uuid AND household_id = ${householdId}::uuid FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Transaction');

    const row = await tx.transaction.findUniqueOrThrow({
      where: { id: transactionId },
      select: {
        type: true, amount: true, paid: true, accountId: true, paidByPersonId: true, sourceRef: true, isSplit: true, isRefund: true,
        installmentId: true, installmentNumber: true, totalInstallments: true, attachmentUrl: true, invoicePaymentAccountId: true,
        account: { select: { id: true, name: true, type: true } },
        settlement: { select: { id: true } },
        _count: { select: { externalRefs: true, capturePayments: true, capturedNotifications: true, shares: true, splits: true } },
      },
    });
    const amountCents = Math.abs(storedToCents(row.amount));
    const amount = centsToNumber(amountCents);
    const none: PayerConversionResult = { dryRun, changed: false, accounts: [], share: null };

    // Nothing to do: the same person, or "I paid" on the account it already has
    if (target !== null && row.paidByPersonId === target) return none;
    if (target === null && row.paidByPersonId === null) {
      if (input.accountId && row.accountId !== input.accountId) {
        throw new CodedError('PAYER_ALREADY_SELF', 'This expense is already paid by you: to change its account edit the transaction');
      }
      return none;
    }

    if (row.type !== TransactionType.EXPENSE) throw new CodedError('PAYER_ONLY_EXPENSE', 'Only an expense can be paid by another person');
    if (row.isRefund) throw new CodedError('PAYER_REFUND', 'An expense paid by another person cannot be a refund');
    if (row.installmentId || row.installmentNumber || row.totalInstallments) {
      throw new CodedError('PAYER_INSTALLMENT', 'An expense paid by another person cannot be an installment');
    }
    if (isInvoicePayment(row) || row.attachmentUrl) {
      throw new CodedError('PAYER_INVOICE_PAYMENT', 'The payment of a card invoice cannot be paid by another person');
    }
    if (target !== null) await assertPayerUsable(tx, householdId, target, userId);

    const accounts: PayerConversionResult['accounts'] = [];
    const settleAccount = async (accountId: string, name: string, change: number) => {
      await lockAccountsInOrder(tx, [accountId]);
      const fresh = await tx.account.findUniqueOrThrow({ where: { id: accountId }, select: { totalBalance: true } });
      const before = fresh.totalBalance.toNumber();
      accounts.push({ accountId, name, before, after: centsToNumber(Math.round(before * 100) + Math.round(change * 100)) });
      if (!dryRun) await updateBalanceForNormalTransaction(tx, accountId, change);
    };

    if (row.paidByPersonId === null) {
      // me -> person: refuse what the account really lost, then give it back
      if (row.account?.type === AccountType.CREDIT) throw new CodedError('PAYER_CARD_PURCHASE', 'A card purchase cannot be paid by another person in this version');
      if (cameFromTheBank(row.sourceRef) || row._count.externalRefs > 0 || row._count.capturePayments > 0 || row._count.capturedNotifications > 0) {
        throw new CodedError('PAYER_FROM_BANK', 'This expense came from the bank or from a notification: the money really left the account, so it cannot be converted');
      }
      if (row.settlement) throw new CodedError('PAYER_LINKED_TO_SETTLEMENT', 'This expense is linked to a settlement: unlink it before choosing who paid');
      if (row.isSplit || row._count.splits > 0 || row._count.shares > 0) {
        throw new CodedError('PAYER_HAS_SPLIT', 'Remove the split of this expense before choosing who paid');
      }
      // P48 02: a purchase with linked refunds stays a purchase of mine (the refunds give back what left my account)
      await assertPurchaseKeepsRefundsInTx(tx, { purchaseId: transactionId, amount, staysPurchase: false });
      if (row.paid && row.account) await settleAccount(row.account.id, row.account.name, amount);
      if (!dryRun) {
        await tx.transaction.update({ where: { id: transactionId }, data: { accountId: null, paidByPersonId: target } });
        await syncPayerShareInTx(tx, transactionId);
      }
      return { dryRun, changed: true, accounts, share: row.paid ? shareOf(target!, amount) : null };
    }

    if (target === null) {
      // person -> me: the account pays again (only when the expense is paid)
      if (row.paid) await settleAccount(newAccount!.id, newAccount!.name, -amount);
      if (!dryRun) {
        await tx.transaction.update({ where: { id: transactionId }, data: { accountId: newAccount!.id, paidByPersonId: null } });
        await syncPayerShareInTx(tx, transactionId);
      }
      return { dryRun, changed: true, accounts, share: null };
    }

    // person -> another person: the column and the managed share change, no balance moves
    if (!dryRun) {
      await tx.transaction.update({ where: { id: transactionId }, data: { paidByPersonId: target } });
      await syncPayerShareInTx(tx, transactionId);
    }
    return { dryRun, changed: true, accounts, share: row.paid ? shareOf(target, amount) : null };
  });
}
