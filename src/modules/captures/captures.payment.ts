import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { payNextOccurrence } from '../recurring-transactions/recurring-transactions.service.js';
import { isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { getTransactionWithHousehold, payCreditCardInvoice, updateTransaction } from '../transactions/transactions.service.js';
import { readingOf } from './capture-pairing.js';
import { canBeInvoicePayment } from './capture-invoice-payment.js';
import { capturePaymentRef, planMismatchCents } from './capture-payment.js';
import { loadBillCandidates, notTaken, toCents, type CapturePaymentOptions } from './capture-payment.query.js';
import type { CapturePaymentItem, ConfirmCapturePaymentInput } from './captures.schema.js';
import { CaptureTransactionRemovedError, isUniqueViolation, loadCapture } from './captures.service.js';

/**
 * A capture that is the debit paying bills (see capture-payment.ts): what the confirmation offers and the confirmation
 * itself. Every query is scoped to the household.
 */
export type { CapturePaymentOptions, PaymentCandidate } from './capture-payment.query.js';

export async function capturePaymentOptions(householdId: string, captureId: string): Promise<CapturePaymentOptions> {
  return loadBillCandidates(householdId, await loadCapture(householdId, captureId));
}

export interface CapturePaymentResult {
  /** false when the capture was already confirmed (nothing was written by this call) or every item was a row already paid. */
  created: boolean;
  capture: { id: string; status: 'CONFIRMED'; transactionId: string };
  /** Every row the capture paid, in the order of the items. */
  transactionIds: string[];
  transaction: Awaited<ReturnType<typeof getTransactionWithHousehold>>;
}

type Checked =
  | { item: Extract<CapturePaymentItem, { kind: 'invoice' }>; cents: number }
  | { item: Extract<CapturePaymentItem, { kind: 'recurrence' }>; cents: number }
  | { item: Extract<CapturePaymentItem, { kind: 'occurrence' }>; cents: number; alreadyPaid: boolean }
  | { item: Extract<CapturePaymentItem, { kind: 'existing' }>; cents: number };

/** A row of the household not paid by another capture yet: 404 when it is not of the household, 409 when it is taken. */
async function freeRow(householdId: string, id: string) {
  const row = await prisma.transaction.findFirst({ where: { id, householdId } });
  if (!row) throw new NotFoundError('Transaction');
  const free = await prisma.transaction.findFirst({ where: { id, householdId, ...notTaken }, select: { id: true } });
  if (!free) throw new CodedError('CAPTURE_BILL_ALREADY_PAID', 'This bill was already paid by another capture');
  return row;
}

/**
 * Confirms the capture as the payment of the bills in `input.items`. Everything is checked before anything is written
 * (the household's rows, not taken by another capture, a cash account, items adding up to the debit). Then each bill is
 * paid through the path the app already has for it ("Pagar fatura", confirming an occurrence, paying the next occurrence
 * ahead), and the capture is claimed and linked to every row in one database transaction. Each write is idempotent on a
 * retry (an invoice payment carries its own reference; a paid occurrence shows as paid), so a step that fails leaves the
 * capture pending and the next attempt sees what was already paid.
 */
export async function confirmCapturePayment(
  scope: { householdId: string; userId: string },
  captureId: string,
  input: ConfirmCapturePaymentInput,
): Promise<CapturePaymentResult> {
  const { householdId } = scope;
  const capture = await loadCapture(householdId, captureId);

  if (capture.status === 'CONFIRMED') {
    if (!capture.transactionId) throw new CaptureTransactionRemovedError();
    const links = await prisma.capturePayment.findMany({ where: { householdId, captureId: capture.id }, select: { transactionId: true }, orderBy: { createdAt: 'asc' } });
    const ids = links.length > 0 ? links.map((l) => l.transactionId) : [capture.transactionId];
    return result(householdId, capture.id, ids, false);
  }
  if (capture.status !== 'PENDING') throw new CodedError('CAPTURE_NOT_PENDING', `A ${capture.status.toLowerCase()} capture cannot be confirmed`, { status: capture.status.toLowerCase() });
  const reading = readingOf(capture.parsed);
  if (!canBeInvoicePayment(capture.parsed) || !reading) throw new CodedError('CAPTURE_PAYMENT_NOT_OUTFLOW', 'Only an outflow with a value can be the payment of bills');

  // ---- checks: nothing is written until every item is known to be payable
  const checked: Checked[] = [];
  for (const item of input.items) {
    if (item.kind === 'existing') {
      const row = await freeRow(householdId, item.transactionId);
      if (!row.paid) throw new CodedError('CAPTURE_BILL_NOT_PAID_YET', 'A row that is not paid yet is an occurrence to pay, not a payment already made');
      if (!row.recurringTransactionId && !isInvoicePayment(row)) throw new CodedError('CAPTURE_BILL_NOT_PAYABLE', 'Only an invoice payment or an occurrence of a recurrence can be linked');
      checked.push({ item, cents: toCents(row.amount.toNumber()) });
    } else if (item.kind === 'occurrence') {
      const row = await freeRow(householdId, item.transactionId);
      if (!row.recurringTransactionId) throw new CodedError('CAPTURE_BILL_NOT_PAYABLE', 'The row is not an occurrence of a recurrence');
      checked.push(row.paid ? { item, cents: toCents(row.amount.toNumber()), alreadyPaid: true } : { item, cents: toCents(item.amount), alreadyPaid: false });
    } else if (item.kind === 'recurrence') {
      const recurring = await prisma.recurringTransaction.findFirst({ where: { id: item.recurringId, householdId, isActive: true }, select: { id: true } });
      if (!recurring) throw new NotFoundError('Recurring transaction');
      checked.push({ item, cents: toCents(item.amount) });
    } else {
      checked.push({ item, cents: toCents(item.amount) });
    }
  }
  const mismatch = planMismatchCents(reading.cents, checked.map((c) => c.cents));
  if (mismatch !== 0) {
    const direction = mismatch > 0 ? 'more' : 'less';
    const difference = Math.abs(mismatch) / 100;
    throw new CodedError('CAPTURE_BILLS_SUM_MISMATCH', `The bills add up to ${direction} than the captured value (difference of ${difference})`, { difference, direction });
  }
  const writes = checked.some((c) => c.item.kind === 'invoice' || c.item.kind === 'recurrence' || (c.item.kind === 'occurrence' && !('alreadyPaid' in c && c.alreadyPaid)));
  let sourceAccountId: string | null = null;
  if (writes) {
    if (!input.sourceAccountId) throw new CodedError('CAPTURE_PAYMENT_ACCOUNT_REQUIRED', 'Inform the account the money left from');
    const account = await prisma.account.findFirst({ where: { id: input.sourceAccountId, householdId, isActive: true }, select: { id: true, type: true } });
    if (!account) throw new NotFoundError('Account');
    if (account.type === 'CREDIT') throw new CodedError('CAPTURE_PAYMENT_FROM_CARD', 'Bills are paid from a cash account, not from a credit card');
    sourceAccountId = account.id;
  }

  // ---- writes, one bill at a time, each through the path the app already has for it
  const ids: string[] = [];
  for (const [index, c] of checked.entries()) {
    const item = c.item;
    if (item.kind === 'existing' || (item.kind === 'occurrence' && 'alreadyPaid' in c && c.alreadyPaid)) {
      ids.push(item.transactionId);
    } else if (item.kind === 'occurrence') {
      const updated = await updateTransaction(item.transactionId, householdId, { paid: true, amount: item.amount, accountId: sourceAccountId! });
      ids.push((updated as { id: string }).id);
    } else if (item.kind === 'recurrence') {
      const paid = await payNextOccurrence(item.recurringId, householdId, { amount: item.amount, date: input.date, accountId: sourceAccountId! });
      ids.push(paid.transaction.id);
    } else {
      const sourceRef = capturePaymentRef(capture.dedupKey, index);
      try {
        const paid = await payCreditCardInvoice(
          { householdId, accountId: item.cardAccountId, sourceAccountId: sourceAccountId!, amount: item.amount, month: item.month, paymentDate: input.date },
          { sourceRef },
        );
        ids.push(paid.paymentTransaction.id);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // A retry: the payment of this item was already written by an earlier attempt
        const owner = await prisma.transaction.findFirst({ where: { householdId, sourceRef }, select: { id: true } });
        if (!owner) throw error;
        ids.push(owner.id);
      }
    }
  }

  // ---- the capture is claimed and linked to every row in one database transaction
  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.capturedNotification.updateMany({
        where: { id: capture.id, householdId, status: 'PENDING' },
        data: { status: 'CONFIRMED', transactionId: ids[0]! },
      });
      if (claimed.count !== 1) throw new CodedError('CAPTURE_CHANGED_ELSEWHERE', 'The capture is no longer pending');
      await tx.capturePayment.createMany({ data: ids.map((transactionId) => ({ householdId, captureId: capture.id, transactionId })) });
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new CodedError('CAPTURE_BILL_ALREADY_PAID', 'One of the bills was paid by another capture meanwhile');
    throw error;
  }
  return result(householdId, capture.id, ids, writes);
}

async function result(householdId: string, captureId: string, ids: string[], created: boolean): Promise<CapturePaymentResult> {
  return {
    created,
    capture: { id: captureId, status: 'CONFIRMED', transactionId: ids[0]! },
    transactionIds: ids,
    transaction: await getTransactionWithHousehold(ids[0]!, householdId),
  };
}
