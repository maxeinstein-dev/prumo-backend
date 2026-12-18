/**
 * Expense paid by another person (P44). The expense is the user's own spending, but nothing leaves an account:
 *
 *   paidByPersonId != null  =>  type = EXPENSE, accountId = null (a CHECK in the database keeps this), not a card
 *   purchase, not an installment, not a split with other people; and, while it is paid, exactly ONE managed share:
 *   personId = the payer, direction = I_OWE_THEM, amount = |amount|, source = 'payer', strategy = null.
 *
 * A pending one (paid = false) is valid too (decision 2 of the plan: the occurrence of a recurrence is born pending): it
 * has no share until it is confirmed, and un-confirming takes the share away again.
 *
 * Everything that writes such a row goes through this module: the pure checks here, and `syncPayerShareInTx`, the only
 * place that writes the managed share (the amount of the row is the single source of its value).
 */
import { CodedError, NotFoundError, PersonIsSelfError } from '../../shared/errors/app-error.js';
import { decimalFromCents, isLinkedTo, type Db } from '../people/people.common.js';
import { storedToCents } from '../people/money.js';

/** `TransactionShare.source` of the share this module manages. */
export const PAYER_SHARE_SOURCE = 'payer';

/** The facts of a NEW transaction that can make it unfit for a payer (type already resolved to INCOME or EXPENSE). */
export interface PayerCreateFacts {
  type?: string | null;
  accountId?: string | null;
  isSplit?: boolean | null;
  installmentId?: string | null;
  installmentNumber?: number | null;
  totalInstallments?: number | null;
  attachmentUrl?: string | null;
  isRefund?: boolean | null;
  paid?: boolean | null;
}

/** @throws CodedError when a new transaction with a payer breaks the rule above. */
export function assertPayerExpenseCreate(facts: PayerCreateFacts): void {
  if (facts.type !== 'EXPENSE') throw new CodedError('PAYER_ONLY_EXPENSE', 'Only an expense can be paid by another person');
  if (facts.accountId) throw new CodedError('PAYER_NO_ACCOUNT', 'An expense paid by another person leaves no account: do not send an account');
  if (facts.isSplit) throw new CodedError('PAYER_SPLIT_NOT_ALLOWED', 'An expense paid by another person cannot also be split with other people');
  if (facts.installmentId || facts.installmentNumber || facts.totalInstallments) {
    throw new CodedError('PAYER_INSTALLMENT', 'An expense paid by another person cannot be an installment');
  }
  if (facts.attachmentUrl) throw new CodedError('PAYER_INVOICE_PAYMENT', 'An expense paid by another person cannot carry a card invoice mark or attachment link');
  if (facts.isRefund) throw new CodedError('PAYER_REFUND', 'An expense paid by another person cannot be a refund');
}

/** What an edit of an existing transaction may change that matters here. */
export interface PayerUpdateChange {
  type?: string;
  accountId?: string;
  installmentId?: string | null;
  installmentNumber?: number | null;
  totalInstallments?: number | null;
  attachmentUrl?: string | null;
  isRefund?: boolean;
  /** Anything else of an edit (amount, text, category, date, paid) is free here. */
  [free: string]: unknown;
}

/**
 * Guard of the user-facing update of a transaction that has a payer: it stays an expense with no account and no
 * installment. Changing who paid (or going back to "I paid") is the conversion route (L2), never this edit. Amount, text,
 * category, date and `paid` are free: the share follows them (`syncPayerShareInTx`). A row with no payer is not checked.
 * @throws CodedError
 */
export function assertPayerExpenseUpdate(current: { paidByPersonId?: string | null; type?: string }, change: PayerUpdateChange): void {
  if (!current.paidByPersonId) return;
  if (change.type !== undefined && change.type !== 'EXPENSE') {
    throw new CodedError('PAYER_ONLY_EXPENSE', 'An expense paid by another person must stay an expense: it cannot become an income');
  }
  if (change.accountId) throw new CodedError('PAYER_NO_ACCOUNT', 'An expense paid by another person leaves no account: it cannot be moved to one');
  if (change.installmentId || change.installmentNumber || change.totalInstallments) {
    throw new CodedError('PAYER_INSTALLMENT', 'An expense paid by another person cannot be an installment');
  }
  if (change.attachmentUrl) throw new CodedError('PAYER_INVOICE_PAYMENT', 'An expense paid by another person cannot carry a card invoice mark or attachment link');
  if (change.isRefund) throw new CodedError('PAYER_REFUND', 'An expense paid by another person cannot be a refund');
}

/**
 * The payer must be an active person of the household and not "you" (the person linked to the user): 404 / 400.
 * `userId` is the requesting user; without one only the first two checks hold.
 */
export async function assertPayerUsable(db: Db, householdId: string, personId: string, userId?: string): Promise<void> {
  const person = await db.person.findFirst({ where: { id: personId, householdId }, select: { id: true, name: true, isActive: true, userId: true } });
  if (!person) throw new NotFoundError('Person');
  if (isLinkedTo(person, userId)) throw new PersonIsSelfError();
  if (!person.isActive) throw new CodedError('PAYER_PERSON_INACTIVE', `${person.name} is inactive: reactivate the person before choosing them as who paid`, { name: person.name });
}

/**
 * Inside a database transaction, after the row was written: brings the managed share in line with the row. A paid
 * expense with a payer gets exactly one share of its full amount (written again when the amount or the person changed);
 * a pending one, one without a payer, or a row that stopped being an expense gets none. Shares of other kinds
 * (manual, import) are never touched.
 */
export async function syncPayerShareInTx(tx: Db, transactionId: string): Promise<void> {
  const row = await tx.transaction.findUnique({
    where: { id: transactionId },
    select: { householdId: true, type: true, amount: true, paid: true, paidByPersonId: true },
  });
  if (!row) return;
  const personId = row.paidByPersonId;
  const wanted = personId !== null && row.paid && row.type === 'EXPENSE';

  await tx.transactionShare.deleteMany({
    where: {
      transactionId,
      source: PAYER_SHARE_SOURCE,
      ...(wanted ? { NOT: { personId: personId!, direction: 'I_OWE_THEM' as const } } : {}),
    },
  });
  if (!wanted) return;

  const amount = decimalFromCents(Math.abs(storedToCents(row.amount)));
  await tx.transactionShare.upsert({
    where: { transactionId_personId_direction: { transactionId, personId: personId!, direction: 'I_OWE_THEM' } },
    create: { householdId: row.householdId, transactionId, personId: personId!, direction: 'I_OWE_THEM', amount, source: PAYER_SHARE_SOURCE, strategy: null },
    update: { amount, source: PAYER_SHARE_SOURCE, strategy: null },
  });
}
