import { prisma } from '../../shared/db/prisma.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors/index.js';
import { isInvoicePaymentWhere } from '../transactions/invoice-payment-link.js';
import { calculateCreditCardInvoice, getTransactionWithHousehold, payCreditCardInvoice } from '../transactions/transactions.service.js';
import { readingOf } from './capture-pairing.js';
import {
  canBeInvoicePayment,
  captureDay,
  invoiceMonthsAround,
  pickInvoicePaymentSuggestion,
  type InvoicePaymentSuggestion,
} from './capture-invoice-payment.js';
import { findWrittenInvoicePayments } from './capture-invoice-payment.query.js';
import type { ConfirmInvoicePaymentInput } from './captures.schema.js';
import {
  CaptureTransactionRemovedError,
  captureSourceRef,
  isUniqueViolation,
  loadCapture,
  resolveSourceRefConflict,
  type ConfirmResult,
} from './captures.service.js';

/**
 * A capture that is the debit paying a card invoice (see capture-invoice-payment.ts): the options the confirmation offers
 * and the two ways to confirm it. Every query is scoped to the household.
 */

export interface InvoiceOption {
  cardAccountId: string;
  cardName: string;
  /** The invoice month (due month), `YYYY-MM`. */
  month: string;
  dueDate: string | null;
  /** What is still owed on that invoice. */
  remaining: number;
  statementTotal: number;
  /** The captured value is what is owed, or the invoice amount. */
  matchesAmount: boolean;
}

export interface InvoicePaymentOptions {
  eligible: boolean;
  /** The capture's day in the household's zone (the date a new payment takes). */
  day: string;
  amount: number | null;
  existing: (Awaited<ReturnType<typeof findWrittenInvoicePayments>>[number] & { cardName: string })[];
  invoices: InvoiceOption[];
  suggestion: InvoicePaymentSuggestion | null;
}

const toCents = (value: number) => Math.round(value * 100);

export async function invoicePaymentOptions(householdId: string, captureId: string): Promise<InvoicePaymentOptions> {
  const capture = await loadCapture(householdId, captureId);
  const day = captureDay(capture.postedAt);
  const reading = readingOf(capture.parsed);
  const empty = { day, amount: reading ? reading.cents / 100 : null, existing: [], invoices: [], suggestion: null };
  if (!canBeInvoicePayment(capture.parsed) || !reading) return { eligible: false, ...empty };

  const [written, cards] = await Promise.all([
    findWrittenInvoicePayments(householdId, reading.cents, capture.postedAt),
    prisma.account.findMany({ where: { householdId, type: 'CREDIT', isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  const nameOf = new Map(cards.map((c) => [c.id, c.name]));

  const months = invoiceMonthsAround(day);
  const invoices: InvoiceOption[] = [];
  for (const card of cards) {
    for (const month of months) {
      try {
        const { data } = await calculateCreditCardInvoice(card.id, month, householdId, { limit: 1 });
        const remaining = Number(data.total) || 0;
        const statementTotal = Number(data.statementTotal) || 0;
        invoices.push({
          cardAccountId: card.id,
          cardName: card.name,
          month,
          dueDate: data.dueDate ? String(data.dueDate) : null,
          remaining,
          statementTotal,
          matchesAmount: toCents(remaining) === reading.cents || (remaining > 0 && toCents(statementTotal) === reading.cents),
        });
      } catch {
        // One invoice that cannot be computed must not hide the others.
      }
    }
  }

  const existing = written.map((w) => ({ ...w, cardName: nameOf.get(w.cardAccountId) ?? '' }));
  return { eligible: true, ...empty, existing, invoices, suggestion: pickInvoicePaymentSuggestion(existing, invoices) };
}

export interface InvoicePaymentConfirmResult extends ConfirmResult {
  /** true when the capture was matched to a payment already written (nothing was created). */
  matched?: boolean;
}

/**
 * `match`: the capture is confirmed with the invoice payment already written; the payment row is locked so two captures
 * cannot take it at once, and nothing is created. `pay`: the capture becomes the payment, written by payCreditCardInvoice
 * with the capture's reference, and claimed in the same database transaction (a capture no longer pending writes
 * nothing). Idempotent: an already confirmed capture answers its transaction.
 */
export async function confirmInvoicePaymentCapture(
  scope: { householdId: string; userId: string },
  captureId: string,
  input: ConfirmInvoicePaymentInput,
): Promise<InvoicePaymentConfirmResult> {
  const { householdId } = scope;
  const capture = await loadCapture(householdId, captureId);

  if (capture.status === 'CONFIRMED') {
    if (!capture.transactionId) throw new CaptureTransactionRemovedError();
    return confirmed(householdId, capture.id, capture.transactionId, false);
  }
  if (capture.status !== 'PENDING') throw new ConflictError(`A ${capture.status.toLowerCase()} capture cannot be confirmed`);
  if (!canBeInvoicePayment(capture.parsed)) throw new BadRequestError('Only an outflow with a value can be the payment of an invoice');

  if (input.mode === 'match') {
    const reading = readingOf(capture.parsed)!;
    const payment = await prisma.transaction.findFirst({
      where: { id: input.transactionId, householdId, ...isInvoicePaymentWhere() },
      select: { id: true, amount: true },
    });
    if (!payment) throw new NotFoundError('Invoice payment');
    if (toCents(payment.amount.toNumber()) !== reading.cents) throw new BadRequestError('The payment has another value than the capture');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${payment.id}::uuid FOR UPDATE`;
      const taken = await tx.capturedNotification.count({ where: { householdId, transactionId: payment.id } });
      if (taken > 0) throw new ConflictError('Another capture was already matched to this payment');
      const claimed = await tx.capturedNotification.updateMany({
        where: { id: capture.id, householdId, status: 'PENDING' },
        data: { status: 'CONFIRMED', transactionId: payment.id },
      });
      if (claimed.count !== 1) throw new ConflictError('The capture is no longer pending');
    });
    return { ...(await confirmed(householdId, capture.id, payment.id, false)), matched: true };
  }

  const sourceRef = captureSourceRef(capture.dedupKey);
  try {
    const result = await payCreditCardInvoice(
      {
        householdId,
        accountId: input.cardAccountId,
        sourceAccountId: input.sourceAccountId,
        amount: input.amount,
        month: input.month,
        paymentDate: input.date,
        ...(input.description ? { description: input.description } : {}),
      },
      {
        sourceRef,
        inTransaction: async (tx, payment) => {
          const claimed = await tx.capturedNotification.updateMany({
            where: { id: capture.id, householdId, status: 'PENDING' },
            data: { status: 'CONFIRMED', transactionId: payment.id },
          });
          if (claimed.count !== 1) throw new ConflictError('The capture is no longer pending');
        },
      },
    );
    return confirmed(householdId, capture.id, result.paymentTransaction.id, true);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return resolveSourceRefConflict(householdId, capture.id, sourceRef, error);
  }
}

async function confirmed(householdId: string, captureId: string, transactionId: string, created: boolean): Promise<InvoicePaymentConfirmResult> {
  return {
    created,
    capture: { id: captureId, status: 'CONFIRMED', transactionId },
    transaction: await getTransactionWithHousehold(transactionId, householdId),
  };
}
