/**
 * Recurrence with a default payer (P44 L4). `paidByPersonId` is only the DEFAULT payer: each occurrence is born PENDING
 * (no account, no share, no balance change) as a reminder; the baixa (`transactions/payer-settle.ts`) says who really paid
 * that month. The recurrence keeps `accountId` as a REFERENCE account that is never debited by the payer's occurrence.
 *
 * Rules checked here, when the recurrence is created or edited: an expense (not an income) with no default split (the
 * person who pays does not take a part of it), a reference account that is not a card, and a payer that is an active person
 * of the household and not "you" (only when the payer is new: an edit of another field keeps a person deactivated since).
 */
import { CodedError } from '../../shared/errors/index.js';
import { AccountType } from '../../shared/enums/index.js';
import { assertPayerUsable } from '../transactions/payer-expense.js';
import type { Db } from '../people/people.common.js';

export interface RecurringPayerFacts {
  /** The payer the recurrence would have after the write. */
  paidByPersonId: string | null | undefined;
  /** True when it is a NEW payer (created, or changed): then the person must be usable. */
  payerChanged: boolean;
  isIncome: boolean;
  accountType: string;
  hasDefaultShares: boolean;
  userId?: string;
}

/** @throws CodedError / NotFoundError / PersonIsSelfError */
export async function assertRecurringPayerUsable(db: Db, householdId: string, facts: RecurringPayerFacts): Promise<void> {
  if (!facts.paidByPersonId) return;
  if (facts.isIncome) throw new CodedError('RECURRING_PAYER_ONLY_EXPENSE', 'Only an expense can have a person who pays it');
  if (facts.hasDefaultShares) throw new CodedError('RECURRING_PAYER_WITH_DEFAULT_SPLIT', 'A recurrence paid by a person cannot also have a default split: remove one of them');
  if (facts.accountType === AccountType.CREDIT) {
    throw new CodedError('RECURRING_PAYER_ON_CARD', 'A recurrence paid by a person cannot use a credit card as its reference account: choose a bank account');
  }
  if (facts.payerChanged) await assertPayerUsable(db, householdId, facts.paidByPersonId, facts.userId);
}
