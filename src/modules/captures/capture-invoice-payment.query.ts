import { prisma } from '../../shared/db/prisma.js';
import { invoicePaymentLink, isInvoicePaymentWhere } from '../transactions/invoice-payment-link.js';
import { captureDay, matchWindow, matchingPayments } from './capture-invoice-payment.js';

/** A written invoice payment that a capture may be the notification of. */
export interface WrittenInvoicePayment {
  transactionId: string;
  cardAccountId: string;
  month: string;
  amount: number;
  date: Date;
  description: string | null;
}

/**
 * The invoice payments of the household with the capture's value, dated within the window of its day and not yet taken
 * by another capture, the closest first. Scoped to the household.
 */
export async function findWrittenInvoicePayments(householdId: string, cents: number, postedAt: Date): Promise<WrittenInvoicePayment[]> {
  const day = captureDay(postedAt);
  const rows = await prisma.transaction.findMany({
    where: { householdId, ...isInvoicePaymentWhere(), date: matchWindow(day), capturedNotifications: { none: {} }, capturePayments: { none: {} } },
    select: { id: true, amount: true, date: true, description: true, attachmentUrl: true, invoicePaymentAccountId: true, invoicePaymentMonth: true },
  });
  const candidates = rows.flatMap((row) => {
    const link = invoicePaymentLink(row);
    if (!link) return [];
    const amount = row.amount.toNumber();
    return [{ id: row.id, amountCents: Math.round(amount * 100), date: row.date, link, amount, description: row.description }];
  });
  return matchingPayments(cents, day, candidates).map((c) => ({
    transactionId: c.id,
    cardAccountId: c.link.accountId,
    month: c.link.month,
    amount: c.amount,
    date: c.date,
    description: c.description,
  }));
}
