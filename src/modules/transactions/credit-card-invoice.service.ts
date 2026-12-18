import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { NotFoundError, CodedError } from '../../shared/errors/index.js';
import { CategoryType, getCategoriesByType, AccountType, TransactionType } from '../../shared/enums/index.js';
import { CategoryName } from '../../shared/enums/index.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';
import { openingDebtFromMovements } from './credit-card-opening-debt.js';
import {
  invoicePaymentCardId,
  invoicePaymentOfCardWhere,
  invoicePaymentOfInvoiceWhere,
  invoicePaymentOrdinal,
  invoicePaymentLink,
  invoicePaymentWrite,
  withoutPaymentMarkerWhere,
} from './invoice-payment-link.js';
import { fromCents, invoiceDates, invoiceState, loadInvoiceForecast, toCents } from './credit-card-invoice-forecast.js';
import { recalculateCreditCardLimit } from '../../shared/services/balance.service.js';
import { saoPauloTodayDate } from '../../shared/utils/sao-paulo-today.js';
import { PAGINATED_TRANSACTION_ORDER } from './transaction-order.js';
import type { PayInvoiceInput, UndoPaymentParams } from './transactions.schema.js';

export { creditCardInvoiceWindow };

/** Ordinal (year * 12 + zero-based month) of an invoice month, used to order payments by the invoice they pay. */
export function invoiceOrdinal(year: number, monthNum: number): number {
  return year * 12 + (monthNum - 1);
}

/**
 * Locks the card row for the rest of the database transaction. Every writer of a card's invoice payments (pay, undo, edit,
 * delete) takes this lock FIRST, then the payment row, then the source account: one order everywhere, so two of them on
 * the same card wait for each other instead of reading the same remaining amount or deadlocking.
 */
export async function lockCard(tx: Prisma.TransactionClient, cardId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${cardId}::uuid FOR UPDATE`;
}

export const PAYMENT_DATE_IN_FUTURE = 'A data do pagamento não pode ser futura.';

/** A payment moves money when it is recorded, so it cannot be dated after today. */
function assertNotFuture(date: Date | undefined): void {
  if (date && dayString(date) > dayString(saoPauloTodayDate())) throw new CodedError('INVOICE_PAYMENT_DATE_FUTURE', PAYMENT_DATE_IN_FUTURE);
}

/** 'YYYY-MM' of an invoice ordinal (the inverse of invoiceOrdinal). */
function monthKeyOfOrdinal(ordinal: number): string {
  return `${String(Math.floor(ordinal / 12)).padStart(4, '0')}-${String((ordinal % 12) + 1).padStart(2, '0')}`;
}

/**
 * Invoice ordinal (year * 12 + zero-based month) of the legacy payment text of this card; null when it is not a payment
 * of this card or the text cannot be read. Rows are read through invoicePaymentOrdinal, which also reads the columns.
 */
export function parseInvoicePaymentOrdinal(attachmentUrl: string | null | undefined, accountId: string): number | null {
  return invoicePaymentOrdinal({ attachmentUrl }, accountId);
}

/**
 * Payments of a card split by the invoice they pay (their tag), not by the window their date falls in: a payment is
 * dated on or after the closing day of its own invoice, so the date window never contains it. Payments dated after
 * `today` (scheduled / imported for an upcoming due date) are not paid yet and are left out.
 */
export async function loadInvoicePayments(
  client: Pick<Prisma.TransactionClient, 'transaction'>,
  householdId: string,
  accountId: string,
  invoice: { year: number; monthNum: number },
  today: Date
) {
  const rows = await client.transaction.findMany({
    where: {
      householdId,
      ...invoicePaymentOfCardWhere(accountId),
      date: { lte: today },
    },
  });
  const current = invoiceOrdinal(invoice.year, invoice.monthNum);
  const previous: typeof rows = [];
  const currentRows: typeof rows = [];
  for (const row of rows) {
    const ordinal = invoicePaymentOrdinal(row, accountId);
    if (ordinal === null) continue;
    if (ordinal < current) previous.push(row);
    else if (ordinal === current) currentRows.push(row);
  }
  const sum = (list: typeof rows) => list.reduce((total, t) => total + t.amount.toNumber(), 0);
  return { previousTotal: sum(previous), currentTotal: sum(currentRows), currentRows };
}

/** Net effect of a card row on the debt: purchases add, income (refunds) subtract. Rows without a category are ignored. */
function signedDebtAmount(t: { amount: { toNumber(): number }; type: string | null; categoryName: string | null }): number {
  if (!t.categoryName) return 0;
  const isIncome = t.type === TransactionType.INCOME ||
    (t.type !== TransactionType.EXPENSE && getCategoriesByType(CategoryType.INCOME).includes(t.categoryName as any));
  return isIncome ? -t.amount.toNumber() : t.amount.toNumber();
}

/**
 * The one calculation of an invoice (P30): previous balance, net purchases of the window, payments tagged to it, the
 * invoice amount (before payments) and what is left to pay, in whole cents. The statement (`calculateCreditCardInvoice`)
 * and the payment (`payCreditCardInvoice`) both read it, so "how much is missing" is never computed twice.
 * `previousBalance` and `currentNetExpenses` are in reais (as the statement has always shown them); the `*Cents` fields
 * are exact.
 */
export async function loadInvoiceAmounts(
  client: Pick<Prisma.TransactionClient, 'transaction'>,
  params: {
    householdId: string;
    account: { id: string; balance: { toNumber(): number }; closingDay?: number | null; dueDay?: number | null };
    invoice: { year: number; monthNum: number };
    today: Date;
    /** One allocation per card for a whole request (the cash flow reads many invoices of the same card). */
    allocationCache?: Map<string, Promise<InvoiceAllocation>>;
  }
) {
  const { householdId, account, invoice, today } = params;
  const accountId = account.id;
  const window = creditCardInvoiceWindow(invoice.year, invoice.monthNum, effectiveClosingDay(account));
  const invoiceStart = window.start;
  const invoiceEnd = window.end;

  const viewedOrdinal = invoiceOrdinal(invoice.year, invoice.monthNum);
  const allocationParams = {
    householdId,
    accountId,
    closingDay: effectiveClosingDay(account),
    today,
    balanceCents: toCents(account.balance.toNumber()),
  };
  const cacheKey = `${accountId}:${dayString(today)}`;
  let allocationPromise = params.allocationCache?.get(cacheKey);
  if (!allocationPromise) {
    allocationPromise = allocateInvoicePayments(client, allocationParams);
    params.allocationCache?.set(cacheKey, allocationPromise);
  }
  const allocation = await allocationPromise;

  // Everything of the card before the invoice window (purchases only: payments are read by their tag), from the one
  // read of the card's purchases that the allocation already made (no query per invoice)
  const invoiceStartMs = invoiceStart.getTime();
  let previousCount = 0;
  let previousNetCents = 0;
  for (const p of allocation.purchases) {
    if (p.time < invoiceStartMs) {
      previousCount += 1;
      previousNetCents += p.cents;
    }
  }
  const previousNetExpenses = previousNetCents / 100;

  // Payments by the invoice they pay (tag), already paid as of today
  const payments = await loadInvoicePayments(client, householdId, accountId, invoice, today);

  let previousBalance = 0;
  if (previousCount > 0) {
    previousBalance = Math.max(0, previousNetExpenses - payments.previousTotal);
  } else {
    // No purchase before this invoice: the opening debt is the card balance minus every movement from this invoice on
    // (this window and the later ones), summed in cents.
    const inWindow = await client.transaction.findMany({
      where: {
        OR: [
          { accountId, householdId, date: { gte: invoiceStart, lte: invoiceEnd } },
          { householdId, ...invoicePaymentOfCardWhere(accountId), date: { gte: invoiceStart, lte: invoiceEnd } },
        ],
      },
    });
    const later = await client.transaction.findMany({
      where: {
        OR: [
          { accountId, householdId, date: { gt: invoiceEnd } },
          { householdId, ...invoicePaymentOfCardWhere(accountId), date: { gt: invoiceEnd } },
        ],
      },
    });
    const movementsFromPeriod = [...inWindow, ...later];
    previousBalance =
      movementsFromPeriod.length === 0
        ? Math.max(0, account.balance.toNumber())
        : openingDebtFromMovements(account.balance, movementsFromPeriod, accountId);
  }

  const currentPeriodTransactions = await client.transaction.findMany({
    where: { accountId, householdId, date: { gte: invoiceStart, lte: invoiceEnd }, ...withoutPaymentMarkerWhere() },
  });
  const currentNetExpenses = currentPeriodTransactions.reduce((sum: number, t) => sum + signedDebtAmount(t), 0);

  // Each invoice is paid on its own (P30): its amount is its own net purchases, what is left is that minus the payments
  // tagged to it. A payment above its invoice (and a net credit of a window) pays the earlier open invoices, oldest
  // first, so nothing is paid twice and nothing is lost: the card debt is the sum of what is left of every invoice.
  const ownNetCents = toCents(currentNetExpenses);
  const invoiceAmountCents = Math.max(0, ownNetCents);
  const paidCents = toCents(payments.currentTotal);
    const remainingCents = allocation.remaining.get(viewedOrdinal) ?? 0;
  const allocatedCents = allocation.allocated.get(viewedOrdinal) ?? 0;
  let previousOpenRaw = 0;
  for (const [ordinal, left] of allocation.remaining) if (ordinal < viewedOrdinal) previousOpenRaw += left;
  // One-cent residues of summed decimals are not a debt
  const previousOpenCents = previousOpenRaw <= 1 ? 0 : previousOpenRaw;
  // The oldest invoice that still has something to pay (any month, the viewed one included), by the same remainders
  let oldestOpenOrdinal: number | null = null;
  for (const [ordinal, left] of allocation.remaining) {
    if (left > 1 && (oldestOpenOrdinal === null || ordinal < oldestOpenOrdinal)) oldestOpenOrdinal = ordinal;
  }
  return {
    window,
    previousBalance,
    currentNetExpenses,
    currentPeriodTransactions,
    payments,
    invoiceAmountCents,
    paidCents,
    /** What a payment of an LATER invoice above its amount already covered of this one. */
    allocatedCents,
    remainingCents,
    previousOpenCents,
    oldestOpenOrdinal,
    /** Months ('YYYY-MM') of the payments of OTHER invoices that covered this one (above their own amount). */
    coveredByMonths: [...(allocation.coveredBy.get(viewedOrdinal) ?? [])].sort((x, y) => x - y).map(monthKeyOfOrdinal),
    /** Running debt up to and including this invoice, by the statement's own rule (previous balance + own - payments). */
    runningCents: Math.max(0, toCents(previousBalance) + ownNetCents - paidCents),
  };
}

/** Invoice ordinal (year * 12 + zero-based month) a card purchase dated `date` belongs to. */
function purchaseInvoiceOrdinal(date: Date, closingDay: number | null): number {
  const base = invoiceOrdinal(date.getUTCFullYear(), date.getUTCMonth() + 1);
  for (const ordinal of [base, base + 1]) {
    const w = creditCardInvoiceWindow(Math.floor(ordinal / 12), (ordinal % 12) + 1, closingDay);
    if (date >= w.start && date <= w.end) return ordinal;
  }
  return base;
}

export interface InvoiceAllocation {
  /** What is left of each invoice (cents), keyed by invoice ordinal. */
  remaining: Map<number, number>;
  /** What payments of other invoices (and credits) already covered of each invoice. */
  allocated: Map<number, number>;
  /** Ordinals of the invoices whose payment (or credit) covered part of each invoice. */
  coveredBy: Map<number, Set<number>>;
  /** Every purchase of the card (day and signed cents): the invoices read what came before them from here. */
  purchases: Array<{ time: number; cents: number }>;
}

/**
 * What is left of every invoice of a card once the payments above their own invoice are spread over the earlier open
 * ones, oldest first (a net credit of a window is spread the same way). Keyed by invoice ordinal. The debt the card had
 * before its first purchase is the oldest "invoice": it is read ONCE from the card (its balance minus what its own
 * purchases and payments moved), so the remainders of every invoice add up to the card debt whichever invoice is viewed.
 * Pure arithmetic on whole cents. It does not depend on the invoice being viewed, so one request computes it once per card.
 */
async function allocateInvoicePayments(
  client: Pick<Prisma.TransactionClient, 'transaction'>,
  params: { householdId: string; accountId: string; closingDay: number | null; today: Date; balanceCents: number }
): Promise<InvoiceAllocation> {
  const { householdId, accountId, closingDay, today } = params;
  const purchases = await client.transaction.findMany({
    where: { accountId, householdId, ...withoutPaymentMarkerWhere() },
    select: { date: true, amount: true, type: true, categoryName: true, paid: true },
  });
  const paymentRows = await client.transaction.findMany({
    where: { householdId, ...invoicePaymentOfCardWhere(accountId) },
    select: { amount: true, date: true, paid: true, attachmentUrl: true, invoicePaymentAccountId: true, invoicePaymentMonth: true },
  });
  const own = new Map<number, number>();
  const purchaseList: Array<{ time: number; cents: number }> = [];
  let purchasesMoved = 0;
  for (const t of purchases) {
    const ordinal = purchaseInvoiceOrdinal(t.date, closingDay);
    const signed = toCents(signedDebtAmount(t));
    own.set(ordinal, (own.get(ordinal) ?? 0) + signed);
    purchaseList.push({ time: t.date.getTime(), cents: signed });
    if (t.paid !== false) purchasesMoved += signed;
  }
  const paid = new Map<number, number>();
  let paymentsMoved = 0;
  for (const row of paymentRows) {
    const ordinal = invoicePaymentOrdinal(row, accountId);
    if (row.paid !== false) paymentsMoved += toCents(row.amount.toNumber());
    // Payments dated after today are not paid yet (see loadInvoicePayments)
    if (ordinal === null || row.date > today) continue;
    paid.set(ordinal, (paid.get(ordinal) ?? 0) + toCents(row.amount.toNumber()));
    if (!own.has(ordinal)) own.set(ordinal, 0);
  }
  const ordinals = [...own.keys()].sort((a, b) => a - b);
  // The debt before the first purchase: what the balance holds beyond the paid purchases, plus what the payments took off
  const openingCents = params.balanceCents - purchasesMoved + paymentsMoved;
  if (openingCents > 1) {
    const first = ordinals[0] ?? invoiceOrdinal(today.getUTCFullYear(), today.getUTCMonth() + 1);
    const opening = first - 1;
    own.set(opening, openingCents);
    ordinals.unshift(opening);
  }

  const remaining = new Map<number, number>();
  const surplus = new Map<number, number>();
  for (const o of ordinals) {
    const amount = Math.max(0, own.get(o) ?? 0);
    const p = paid.get(o) ?? 0;
    remaining.set(o, Math.max(0, amount - p));
    surplus.set(o, Math.max(0, p - amount) + Math.max(0, -(own.get(o) ?? 0)));
  }
  const allocated = new Map<number, number>();
  const coveredBy = new Map<number, Set<number>>();
  const cover = (j: number, by: number, take: number) => {
    allocated.set(j, (allocated.get(j) ?? 0) + take);
    const set = coveredBy.get(j) ?? new Set<number>();
    set.add(by);
    coveredBy.set(j, set);
  };
  // The surplus covers the earlier open invoices, oldest first; whatever no earlier invoice needs is a credit on the
  // card (centavos of rounding, an overpayment) and lowers the next open invoices, oldest first, as the bank does.
  const leftover = new Map<number, number>();
  for (const k of ordinals) {
    let left = surplus.get(k)!;
    for (const j of ordinals) {
      if (j >= k || left <= 0) break;
      const open = remaining.get(j)!;
      if (open <= 0) continue;
      const take = Math.min(left, open);
      remaining.set(j, open - take);
      cover(j, k, take);
      left -= take;
    }
    leftover.set(k, left);
  }
  for (const k of ordinals) {
    let left = leftover.get(k)!;
    for (const j of ordinals) {
      if (j <= k || left <= 0) continue;
      const open = remaining.get(j)!;
      if (open <= 0) continue;
      const take = Math.min(left, open);
      remaining.set(j, open - take);
      cover(j, k, take);
      left -= take;
    }
  }
  return { remaining, allocated, coveredBy, purchases: purchaseList };
}

/**
 * An invoice that its payments cover settles the purchases of its window that were still pending (paid = false, so not in
 * the card balance yet): they are marked paid and added to the balance, so each purchase is counted once (the payments
 * already took the whole invoice off it). Nothing else changes.
 */
export async function settlePendingPurchases(
  tx: Prisma.TransactionClient,
  cardId: string,
  householdId: string,
  purchases: ReadonlyArray<{ id: string; paid: boolean; amount: { toNumber(): number }; type: string | null; categoryName: string | null }>
) {
  const pending = purchases.filter((t) => t.paid === false);
  if (pending.length === 0) return;
  // Only what this update really marked paid is added: another writer may have paid a purchase since it was read
  let settledCents = 0;
  for (const t of pending) {
    const { count } = await tx.transaction.updateMany({ where: { id: t.id, householdId, paid: false }, data: { paid: true } });
    if (count > 0) settledCents += toCents(signedDebtAmount(t));
  }
  if (settledCents === 0) return;
  await tx.account.update({
    where: { id: cardId },
    data: {
      balance: { increment: fromCents(settledCents) }, // Legacy field
      totalBalance: { increment: fromCents(settledCents) },
      availableBalance: { increment: fromCents(settledCents) },
    },
  });
  await recalculateCreditCardLimit(tx, cardId);
}

/**
 * Splits the statement rows (purchases in the invoice window, payments excluded) into the part that came from
 * installments and the part generated by recurrences. Same sign rule as the statement: income reduces the debt.
 * Rows with neither link (plain purchases) are not returned here: they are the statement total minus these two.
 */
export function statementOriginAmounts(
  rows: ReadonlyArray<{
    amount: { toNumber(): number };
    type: string | null;
    categoryName: string | null;
    installmentId: string | null;
    recurringTransactionId: string | null;
  }>
): { installments: number; recurrences: number } {
  let installments = 0;
  let recurrences = 0;
  for (const t of rows) {
    if (!t.categoryName) continue;
    if (!t.installmentId && !t.recurringTransactionId) continue;
    const isIncome = t.type === TransactionType.INCOME ||
      (t.type !== TransactionType.EXPENSE && getCategoriesByType(CategoryType.INCOME).includes(t.categoryName as any));
    const signed = isIncome ? -t.amount.toNumber() : t.amount.toNumber();
    // An installment wins over a recurrence link: an installment row is never counted twice.
    if (t.installmentId) installments += signed;
    else recurrences += signed;
  }
  return { installments, recurrences };
}

/**
 * The installment purchases of a statement, each once (sorted ids): the expense rows with an installmentId, the same
 * rows `statementOriginAmounts` counts as installments (a refund row does not make a purchase).
 */
export function statementInstallmentIds(
  rows: ReadonlyArray<{ installmentId: string | null; type: string | null; categoryName: string | null }>
): string[] {
  const ids = new Set<string>();
  for (const t of rows) {
    if (!t.categoryName || !t.installmentId) continue;
    const isIncome = t.type === TransactionType.INCOME ||
      (t.type !== TransactionType.EXPENSE && getCategoriesByType(CategoryType.INCOME).includes(t.categoryName as any));
    if (!isIncome) ids.add(t.installmentId);
  }
  return [...ids].sort();
}

/**
 * Calculate credit card invoice for a specific month.
 * `currentExpenses` is the card's net purchases in the invoice window, the figure comparable with the bank statement
 * total; `total` is the running debt (previous balance + currentExpenses - payments), not the invoice amount.
 */
export async function calculateCreditCardInvoice(
  accountId: string,
  month: string,
  householdId: string,
  pagination?: { limit?: number; cursor?: string },
  options?: { today?: Date; allocationCache?: Map<string, Promise<InvoiceAllocation>> }
) {
  // Verify account is a credit card
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, isActive: true },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  if (account.type !== AccountType.CREDIT) {
    throw new CodedError('ACCOUNT_NOT_CREDIT_CARD', 'Account is not a credit card');
  }

  // Parse month (YYYY-MM) to start and end dates
  const [year, monthNum] = month.split('-').map(Number);

  // The one calculation of the invoice, shared with the payment (what is left to pay is never computed twice)
  const amounts = await loadInvoiceAmounts(prisma, {
    householdId,
    account,
    invoice: { year, monthNum },
    today: options?.today ?? saoPauloTodayDate(),
    allocationCache: options?.allocationCache,
  });
  const { window, previousBalance, currentPeriodTransactions, currentNetExpenses, payments } = amounts;
  const invoiceStart = window.start;
  const invoiceEnd = window.end;
  const invoiceMonth = `${String(year).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}`;

  const currentPayments = payments.currentRows;
  const currentPaymentsTotal = payments.currentTotal;
  const invoiceTotal = fromCents(amounts.runningCents);

  // Get invoice transactions (purchases + payments) with pagination
  const limit = pagination?.limit || 50;
  const whereClause = {
    OR: [
      {
        accountId,
        householdId,
        date: { gte: invoiceStart, lte: invoiceEnd },
      },
      {
        householdId,
        ...invoicePaymentOfInvoiceWhere(accountId, invoiceMonth),
      },
    ],
  };

  // Build pagination args
  const allInvoiceTransactions = pagination?.cursor
    ? await prisma.transaction.findMany({
        where: whereClause,
        orderBy: PAGINATED_TRANSACTION_ORDER,
        take: limit + 1,
        cursor: { id: pagination.cursor },
        skip: 1,
      })
    : await prisma.transaction.findMany({
        where: whereClause,
        orderBy: PAGINATED_TRANSACTION_ORDER,
        take: limit + 1,
      });

  // Check if there are more transactions
  const hasMore = allInvoiceTransactions.length > limit;
  const transactions = hasMore ? allInvoiceTransactions.slice(0, limit) : allInvoiceTransactions;
  const nextCursor = hasMore && transactions.length > 0 ? transactions[transactions.length - 1].id : null;

  // Get total count for pagination info
  const totalCount = await prisma.transaction.count({ where: whereClause });

  // Paid by its own payments only: an earlier invoice still open does not keep this one unpaid
  const isPaid = (currentPaymentsTotal > 0 || amounts.allocatedCents > 0) && amounts.remainingCents <= 1;

  // Statement view: dates, state and what the recurrences are still expected to add before closing.
  // `today` is the Sao Paulo day as a date-only value (from 21:00 to midnight there the UTC day is already the next one).
  // A future invoice's debt does not include the forecast of the invoices before it.
  const todayDay = dayString(options?.today ?? saoPauloTodayDate());
  const dates = invoiceDates(window, account.dueDay);
  const statementTotalCents = toCents(currentNetExpenses);
  const statementOrigin = statementOriginAmounts(currentPeriodTransactions);
  // One-cent residues of summed decimals are not a debt: they do not show as outstanding and do not count in the debt.
  const outstandingCents = Math.abs(toCents(previousBalance)) <= 1 ? 0 : toCents(previousBalance);
  const debtCents = Math.max(0, outstandingCents + statementTotalCents - toCents(currentPaymentsTotal));
  const forecast = await loadInvoiceForecast(prisma, {
    householdId,
    accountId,
    dates,
    today: todayDay,
    statementTotalCents,
  });

  return {
    data: {
      accountId,
      month,
      previousBalance,
      currentExpenses: currentNetExpenses, // Net expenses (expenses - income)
      currentPayments: currentPaymentsTotal,
      total: invoiceTotal,
      // P30, additive. Each invoice is paid on its own:
      //  - invoiceAmount: the net purchases of this invoice (no earlier balance), before any payment
      //  - remainingToPay: invoiceAmount minus the payments tagged to this invoice, in whole cents, never negative
      //  - previousOpenAmount: what the card still owes from earlier invoices
      // `total` keeps its old meaning, the running debt: previousOpenAmount + remainingToPay.
      invoiceAmount: fromCents(amounts.invoiceAmountCents),
      remainingToPay: fromCents(amounts.remainingCents),
      previousOpenAmount: fromCents(amounts.previousOpenCents),
      // 'YYYY-MM' of the oldest invoice of the card that still has something to pay; null when none has
      // Months of other invoices whose payment covered part of this one (an invoice paid by a later payment has no own payment)
      coveredByMonths: amounts.coveredByMonths,
      oldestOpenMonth: amounts.oldestOpenOrdinal === null ? null : monthKeyOfOrdinal(amounts.oldestOpenOrdinal),
      // Sums of cents drift in binary (0.01000000000793): compare in whole cents.
      isPaid,
      // Additive statement fields: what the bank charges for this invoice, what is still owed from earlier invoices.
      statementTotal: fromCents(statementTotalCents),
      // Parts of statementTotal: installments and recurrence-generated rows (the rest are plain purchases).
      statementInstallments: fromCents(toCents(statementOrigin.installments)),
      statementRecurrences: fromCents(toCents(statementOrigin.recurrences)),
      // The installment purchases behind statementInstallments, each once.
      statementInstallmentIds: statementInstallmentIds(currentPeriodTransactions),
      outstandingFromPrevious: fromCents(outstandingCents),
      debtTotal: isPaid || debtCents <= 1 ? 0 : fromCents(debtCents),
      closingDate: dates.closingDate,
      dueDate: dates.dueDate,
      state: invoiceState(dates.closingDate, todayDay, isPaid),
      forecast,
      paymentTransactions: currentPayments,
      invoiceTransactions: transactions.map(t => ({
        ...t,
        amount: t.amount.toNumber(),
      })),
    },
    pagination: {
      nextCursor,
      hasMore,
      total: totalCount,
    },
  };
}

/** What a caller other than the "Pagar fatura" button adds to a payment (a captured notification confirmed as one). */
export interface PayInvoiceOptions {
  /** Stored on the payment: a reference of the capture, unique per household, so a retried confirm writes one payment. */
  sourceRef?: string;
}

/**
 * Pay credit card invoice
 */
export async function payCreditCardInvoice(input: PayInvoiceInput, options: PayInvoiceOptions = {}) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new CodedError('REQUEST_INCOMPLETE', 'householdId is required');
  }
  const householdId = input.householdId;

  // accountId must be provided (from route params)
  if (!input.accountId) {
    throw new CodedError('REQUEST_INCOMPLETE', 'accountId is required');
  }
  const accountId = input.accountId;

  const { sourceAccountId, amount, month, description, paymentDate } = input;

  // Parse month
  const [year, monthNum] = month.split('-').map(Number);
  const monthKey = `${year}-${monthNum - 1}`;
  // The payment link: columns and the legacy text, written together
  const paymentLink = invoicePaymentWrite(accountId, `${String(year).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}`);
  const technicalIdentifier = paymentLink.attachmentUrl;

  assertNotFuture(paymentDate);
  return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Lock first (same order as undo, edit and delete): two payments of one card never read the same remaining amount
    await lockCard(tx, accountId);
    // 1. Verify credit card account
    const creditCard = await tx.account.findFirst({
      where: { id: accountId, householdId, isActive: true },
    });

    if (!creditCard) {
      throw new NotFoundError('Credit card account');
    }

    if (creditCard.type !== AccountType.CREDIT) {
      throw new CodedError('ACCOUNT_NOT_CREDIT_CARD', 'Account is not a credit card');
    }

    // 2. Verify source account
    const sourceAccount = await tx.account.findFirst({
      where: { id: sourceAccountId, householdId, isActive: true },
    });

    if (!sourceAccount) {
      throw new NotFoundError('Source account');
    }

    if (sourceAccount.type === AccountType.CREDIT) {
      throw new CodedError('INVOICE_PAY_FROM_CARD', 'Cannot pay invoice from credit card');
    }

    // 3. What is left to pay of this invoice: the same calculation as the statement (inside this transaction)
    const [invoiceYear, invoiceMonthNum] = month.split('-').map(Number);
    const amounts = await loadInvoiceAmounts(tx, {
      householdId,
      account: creditCard,
      invoice: { year: invoiceYear, monthNum: invoiceMonthNum },
      today: saoPauloTodayDate(),
    });
    const invoiceWindow = amounts.window;
    const invoiceMonthStart = invoiceWindow.start;
    const invoiceMonthEnd = invoiceWindow.end;
    const invoiceRemaining = fromCents(amounts.remainingCents);
    const invoice = {
      total: invoiceRemaining,
      previousBalance: amounts.previousBalance,
      currentExpenses: amounts.currentNetExpenses, // Net expenses (expenses - income)
    };

    // 4. Determine amount to pay: se amount não informado, usar o restante da fatura
    const amountToPay = amount ?? invoice.total;

    if (amountToPay <= 0) {
      throw new CodedError('INVOICE_PAYMENT_ZERO', 'Payment amount must be greater than zero');
    }

    // 5. Create payment transaction in source account (EXPENSE: saída da conta para pagar a fatura)
    const paymentTransaction = await tx.transaction.create({
      data: {
        householdId: householdId!,
        type: TransactionType.EXPENSE,
        accountId: sourceAccountId,
        categoryName: CategoryName.OTHER_EXPENSES,
        amount: new Prisma.Decimal(amountToPay),
        description: description || `Pagamento de fatura - ${month}`,
        date: paymentDate ?? new Date(),
        paid: true,
        ...paymentLink,
        ...(options.sourceRef ? { sourceRef: options.sourceRef } : {}),
      },
    });

    // Structured log so the payment's technical identifier can be compared against
    // the frontend invoice filter (CreditCards.tsx builds the same legacy text, see
    // invoice-payment-link.ts). If the frontend
    // does not surface this payment, compare `technicalIdentifier` and `paymentDate`
    // below with the month bucket being viewed: a payment is stored with today's date,
    // so paying an invoice in a later month lands it outside that month's bucket.
    console.info('[payCreditCardInvoice] payment recorded', JSON.stringify({
      householdId,
      creditCardAccountId: accountId,
      sourceAccountId,
      requestedMonth: month,
      monthKey,
      technicalIdentifier,
      paymentTransactionId: paymentTransaction.id,
      paymentDate: paymentTransaction.date.toISOString(),
      invoicePeriodStart: invoiceMonthStart.toISOString(),
      invoicePeriodEnd: invoiceMonthEnd.toISOString(),
      amountToPay,
      invoiceRemainingBeforePayment: invoiceRemaining,
    }));

    // 6. Update source account balance (decrease available balance)
    await tx.account.update({
      where: { id: sourceAccountId },
      data: {
        balance: { decrement: amountToPay }, // Legacy field
        totalBalance: { decrement: amountToPay },
        availableBalance: { decrement: amountToPay },
      },
    });

    // 7. Update credit card balance (decrease debt)
    // When paying the invoice, we simply deduct the payment amount from the balance
    // The balance already reflects all purchases (both paid and unpaid when created)
    // When we pay, we're reducing the debt by the payment amount
    await tx.account.update({
      where: { id: accountId },
      data: {
        balance: { decrement: amountToPay }, // Legacy field
        totalBalance: { decrement: amountToPay },
        availableBalance: { decrement: amountToPay },
      },
    });
    
    // Recalculate credit card limit after payment
    await recalculateCreditCardLimit(tx, accountId);

    // 8. The invoice is paid when the payments cover it; a partial payment changes no purchase. Only then are the
    // purchases of its window that were still pending (paid = false, so not in the balance yet) settled: marked paid
    // and added to the balance, so each purchase is counted once (the payment above took the whole invoice off it).
    const coveredNow = toCents(amountToPay) >= amounts.remainingCents;
    if (coveredNow) {
      await settlePendingPurchases(tx, accountId, householdId, amounts.currentPeriodTransactions);
    }

    // 9. Get updated accounts
    const updatedCreditCard = await tx.account.findUnique({
      where: { id: accountId },
    });
    const updatedSourceAccount = await tx.account.findUnique({
      where: { id: sourceAccountId },
    });

    return {
      paymentTransaction,
      creditCardAccount: updatedCreditCard!,
      sourceAccount: updatedSourceAccount!,
      invoiceTotal: invoice.total,
      previousBalance: invoice.previousBalance,
      currentExpenses: invoice.currentExpenses,
      paidAmount: amountToPay,
    };
  });
}

/**
 * Takes one invoice payment back, inside the caller's database transaction: the amount returns to the source account
 * and to the card (balance and limit) and the payment row is deleted. Nothing else changes: no purchase is marked
 * unpaid, because the invoice is paid or not by the sum of its payments, and the other payments stay as they are.
 * Shared by the undo route and by the common delete of a payment row, so both leave exactly the same state.
 * Returns the payment row and the accounts as they are afterwards.
 */
export async function reverseInvoicePayment(
  tx: Prisma.TransactionClient,
  paymentTransaction: {
    id: string;
    householdId: string;
    accountId: string | null;
    amount: { toNumber(): number };
    paid?: boolean | null;
    attachmentUrl?: string | null;
    invoicePaymentAccountId?: string | null;
    invoicePaymentMonth?: string | null;
  },
  cardId: string
) {
  const householdId = paymentTransaction.householdId;
  await lockCard(tx, cardId);
  // A card that was deactivated still gets its payment taken back: the debt it holds is real
  const creditCard = await tx.account.findFirst({ where: { id: cardId, householdId } });
  if (!creditCard) {
    throw new NotFoundError('Credit card account');
  }
  if (creditCard.type !== AccountType.CREDIT) {
    throw new CodedError('ACCOUNT_NOT_CREDIT_CARD', 'Account is not a credit card');
  }
  if (!paymentTransaction.accountId) {
    throw new CodedError('INVOICE_NOT_A_PAYMENT', 'Payment transaction must have a source account');
  }
  const sourceAccountId = paymentTransaction.accountId;

  // A payment that never took the money (pending) has nothing to give back
  if (paymentTransaction.paid !== false) {
    const paymentAmount = paymentTransaction.amount.toNumber();
    // Return amount to the credit card balance (increase debt) and to the source account (increase)
    await tx.account.update({
      where: { id: cardId },
      data: {
        balance: { increment: paymentAmount }, // Legacy field
        totalBalance: { increment: paymentAmount },
        availableBalance: { increment: paymentAmount },
      },
    });
    await tx.account.update({
      where: { id: sourceAccountId },
      data: {
        balance: { increment: paymentAmount }, // Legacy field
        totalBalance: { increment: paymentAmount },
        availableBalance: { increment: paymentAmount },
      },
    });
  }

  // The row may have been deleted by another writer since the caller read it: then there is nothing to take back
  const { count } = await tx.transaction.deleteMany({ where: { id: paymentTransaction.id } });
  if (count === 0) throw new NotFoundError('Payment transaction');
  // The limit is read from the balance and the pending purchases: recalculated after the payment row is gone
  await recalculateCreditCardLimit(tx, cardId);

  return {
    creditCardAccount: (await tx.account.findUnique({ where: { id: cardId } }))!,
    sourceAccount: (await tx.account.findUnique({ where: { id: sourceAccountId } }))!,
  };
}

/**
 * Undo one credit card invoice payment (the one the route names)
 */
export async function undoCreditCardPayment(
  input: UndoPaymentParams,
  householdId: string
) {
  return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockCard(tx, input.accountId);
    // 1. Find the payment transaction
    const paymentTransaction = await tx.transaction.findFirst({
      where: {
        id: input.transactionId,
        householdId,
        OR: [{ attachmentUrl: { not: null } }, { invoicePaymentAccountId: { not: null } }],
      },
    });

    if (!paymentTransaction) {
      throw new NotFoundError('Payment transaction');
    }

    if (invoicePaymentCardId(paymentTransaction) !== input.accountId) {
      throw new CodedError('INVOICE_NOT_A_PAYMENT', 'Transaction is not a payment for this credit card');
    }

    // The invoice month must be readable (columns, or the legacy text of an older payment)
    if (!invoicePaymentLink(paymentTransaction)) {
      throw new CodedError('INVOICE_NOT_A_PAYMENT', 'Invalid payment transaction format');
    }

    const { creditCardAccount, sourceAccount } = await reverseInvoicePayment(tx, paymentTransaction, input.accountId);

    return {
      creditCardAccount,
      sourceAccount,
      undoneTransaction: paymentTransaction,
    };
  });
}

const NOT_A_PAYMENT_ANYMORE =
  'Este lançamento é o pagamento de uma fatura de cartão e não pode virar outro tipo de lançamento. Desfaça o pagamento antes.';

/** Message of the refusal to create (or mark) a row as an invoice payment outside the pay route. */
export const PAYMENT_ONLY_BY_PAY_ROUTE =
  'Pagamento de fatura só pode ser criado pela rota de pagar fatura (POST /transactions/credit-cards/:accountId/pay-invoice).';

/**
 * Edit of an invoice payment row (amount, source account, date, description, notes). The payment is taken back and applied
 * again in the same database transaction, on the same row: the source account, the card balance and the limit end up as
 * if the new values had been paid directly. A change that would make the row something else is refused.
 */
export async function updateInvoicePayment(
  transactionId: string,
  householdId: string,
  cardId: string,
  input: {
    amount?: number;
    accountId?: string;
    date?: Date;
    description?: string;
    notes?: string | null;
    type?: string;
    categoryName?: string;
    attachmentUrl?: string | null;
    paid?: boolean;
    isRefund?: boolean;
    competenceMonth?: string | null;
  },
  hooks: { beforeWrite?: (tx: Prisma.TransactionClient) => Promise<void>; inTransaction?: (tx: Prisma.TransactionClient) => Promise<void> } = {}
) {
  assertNotFuture(input.date);
  return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockCard(tx, cardId); // card first, then the payment row, then the accounts: the order of pay, undo and delete
    await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE`;
    const old = await tx.transaction.findFirst({ where: { id: transactionId, householdId } });
    if (!old) throw new NotFoundError('Transaction');
    if (!old.accountId || invoicePaymentCardId(old) !== cardId) throw new CodedError('INVOICE_PAYMENT_KEEPS_TYPE', NOT_A_PAYMENT_ANYMORE);

    if (
      (input.type !== undefined && input.type !== old.type) ||
      (input.categoryName !== undefined && input.categoryName !== old.categoryName) ||
      (input.attachmentUrl !== undefined && input.attachmentUrl !== old.attachmentUrl) ||
      input.paid === false ||
      input.isRefund === true ||
      (input.competenceMonth !== undefined && input.competenceMonth !== null)
    ) {
      throw new CodedError('INVOICE_PAYMENT_KEEPS_TYPE', NOT_A_PAYMENT_ANYMORE);
    }

    const card = await tx.account.findFirst({ where: { id: cardId, householdId } });
    if (!card || card.type !== AccountType.CREDIT) throw new NotFoundError('Credit card account');
    if (input.accountId !== undefined && input.accountId !== old.accountId) {
      const source = await tx.account.findFirst({ where: { id: input.accountId, householdId, isActive: true } });
      if (!source) throw new NotFoundError('Source account');
      if (source.type === AccountType.CREDIT) throw new CodedError('INVOICE_PAY_FROM_CARD', 'Cannot pay invoice from credit card');
    }

    if (hooks.beforeWrite) await hooks.beforeWrite(tx);

    const newAmount = input.amount ?? old.amount.toNumber();
    const newSourceId = input.accountId ?? old.accountId;
    const moves = old.paid !== false;
    const move = async (accountId: string, delta: number) =>
      tx.account.update({
        where: { id: accountId },
        data: {
          balance: { increment: delta }, // Legacy field
          totalBalance: { increment: delta },
          availableBalance: { increment: delta },
        },
      });

    // Take the old payment back (the card owes it again, the old source gets it back) ...
    if (moves) {
      await move(cardId, old.amount.toNumber());
      await move(old.accountId, old.amount.toNumber());
    }
    const updated = await tx.transaction.update({
      where: { id: transactionId },
      data: {
        ...(input.amount !== undefined && { amount: new Prisma.Decimal(input.amount) }),
        ...(input.accountId !== undefined && { accountId: input.accountId }),
        ...(input.date !== undefined && { date: input.date }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.notes !== undefined && { notes: input.notes }),
      },
      include: { account: { select: { id: true, name: true, type: true } } },
    });
    // ... and apply the new one
    if (moves) {
      await move(cardId, -newAmount);
      await move(newSourceId, -newAmount);
    }
    await recalculateCreditCardLimit(tx, cardId);

    // The edit may make the payments cover the invoice (flags are not taken back when it stops covering, as in the undo)
    const link = invoicePaymentLink(updated);
    if (link) {
      const [year, monthNum] = link.month.split('-').map(Number);
      const freshCard = (await tx.account.findUnique({ where: { id: cardId } }))!; // balance after the moves above
      const amounts = await loadInvoiceAmounts(tx, { householdId, account: freshCard, invoice: { year, monthNum }, today: saoPauloTodayDate() });
      if ((amounts.paidCents > 0 || amounts.allocatedCents > 0) && amounts.remainingCents === 0) {
        await settlePendingPurchases(tx, cardId, householdId, amounts.currentPeriodTransactions);
      }
    }

    if (hooks.inTransaction) await hooks.inTransaction(tx);
    return { ...updated, amount: updated.amount.toNumber() };
  });
}
