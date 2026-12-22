import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError, PersonIsSelfError } from '../../shared/errors/app-error.js';
import { CategoryName, CategoryType, TransactionType, getCategoriesByType } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryId } from '../../shared/utils/categoryHelpers.js';
import { MAX_COMPETENCE_DISTANCE_MONTHS, monthDistance } from '../../shared/utils/competence.js';
import { parseLocalDateString, storedDateString } from '../transactions/maxfin-import.helpers.js';
import { createTransaction, deleteTransaction } from '../transactions/transactions.service.js';
import { conflictOnUnique, decimalFromCents, isLinkedTo } from './people.common.js';
import type { CreateSettlementInput, UpdateSettlementInput } from './people.schema.js';
import type { SettlementDirection, SettlementDto } from './people.types.js';
import { findPersonOrThrow } from './people.service.js';
import { fromCents, storedToCents, toCents } from './money.js';

interface SettlementRow {
  id: string;
  personId: string;
  direction: SettlementDirection;
  amount: { toNumber(): number };
  date: Date;
  transactionId: string | null;
  note: string | null;
  createdTransaction: boolean;
  competenceMonth: string | null;
}

/** What the entry of a settlement is read with, for `originOf`. */
const ORIGIN_SELECT = {
  id: true,
  sourceRef: true,
  _count: { select: { externalRefs: true, capturedNotifications: true, capturePayments: true } },
} as const;

/**
 * Where the entry of a settlement came from. 'settlement' only when the settlement recorded that it created the entry
 * (`createdTransaction`) and the entry has no trace from outside (a source reference, external refs, a Pix capture) since.
 * Any other entry (imported, captured, or an existing one linked later, however recently) is 'bank': the screen then does
 * not offer to delete it by default. Old settlements have no record and so are 'bank' too.
 */
export function originOf(
  settlement: { createdTransaction: boolean },
  entry: { sourceRef: string | null; _count: { externalRefs: number; capturedNotifications: number; capturePayments: number } } | null,
): 'settlement' | 'bank' | null {
  if (!entry) return null;
  const traces = entry._count.externalRefs + entry._count.capturedNotifications + entry._count.capturePayments;
  return settlement.createdTransaction && !entry.sourceRef && traces === 0 ? 'settlement' : 'bank';
}

function toDto(row: SettlementRow, transactionOrigin: SettlementDto['transactionOrigin']): SettlementDto {
  return {
    id: row.id,
    personId: row.personId,
    direction: row.direction,
    amount: fromCents(storedToCents(row.amount)),
    date: storedDateString(row.date),
    competenceMonth: row.competenceMonth,
    transactionId: row.transactionId,
    transactionOrigin,
    note: row.note,
  };
}

/** The month a settlement is about stays within 24 months of its day, like the reference month of a transaction. */
function assertMonthNearDay(month: string | null | undefined, day: string): void {
  if (month && Math.abs(monthDistance(day.slice(0, 7), month)) > MAX_COMPETENCE_DISTANCE_MONTHS) {
    throw new CodedError('TRANSACTION_COMPETENCE_OUT_OF_RANGE', 'competenceMonth must be within 24 months of the settlement date', { months: MAX_COMPETENCE_DISTANCE_MONTHS });
  }
}

/** The transaction type a settlement of this direction is: what they paid me is an income, what I paid them an expense. */
export function settlementTransactionType(direction: SettlementDirection): 'INCOME' | 'EXPENSE' {
  return direction === 'RECEIVED' ? 'INCOME' : 'EXPENSE';
}

/** Household that owns a settlement, to authorize routes keyed by the settlement id alone; null when there is none. */
export async function findSettlementHousehold(settlementId: string): Promise<string | null> {
  const settlement = await prisma.settlement.findFirst({ where: { id: settlementId }, select: { householdId: true } });
  return settlement?.householdId ?? null;
}

export async function listSettlements(householdId: string, personId: string): Promise<SettlementDto[]> {
  await findPersonOrThrow(prisma, householdId, personId);
  const rows = await prisma.settlement.findMany({
    where: { householdId, personId },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });
  const entries = await prisma.transaction.findMany({
    where: { householdId, id: { in: rows.flatMap((r) => (r.transactionId ? [r.transactionId] : [])) } },
    select: ORIGIN_SELECT,
  });
  const byId = new Map(entries.map((e) => [e.id, e]));
  return rows.map((row) => toDto(row, originOf(row, (row.transactionId && byId.get(row.transactionId)) || null)));
}

/** Category of the transaction a settlement creates: the one asked for if it fits the type, else the generic one. */
async function resolveCategory(householdId: string, type: 'INCOME' | 'EXPENSE', requested: string | undefined): Promise<string> {
  const categoryType = type === 'INCOME' ? CategoryType.INCOME : CategoryType.EXPENSE;
  if (requested === undefined) return type === 'INCOME' ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES;
  if (isCustomCategoryName(requested)) {
    const category = await prisma.category.findFirst({
      where: { id: toCustomCategoryId(requested)!, householdId, type },
      select: { id: true },
    });
    if (!category) throw new CodedError('CATEGORY_UNAVAILABLE', `Custom category not found for ${type.toLowerCase()} transactions in this household`);
    return requested;
  }
  if (!getCategoriesByType(categoryType).includes(requested as CategoryName)) {
    throw new CodedError('SETTLEMENT_CATEGORY_WRONG_TYPE', `Category ${requested} is not an ${type.toLowerCase()} category`);
  }
  return requested;
}

const LINK_TAKEN = { code: 'SETTLEMENT_LINK_TAKEN', message: 'That transaction is already linked to a settlement' } as const;

/**
 * Saves a settlement that links an existing transaction, under the row lock of the transaction (by id and household)
 * and in the database transaction that writes the settlement. An update of the transaction takes the same lock before
 * its guard (assertUpdateKeepsShares, in its beforeWrite), so a change of the type either finished before (and is what
 * is checked here) or waits and then sees this settlement.
 */
async function linkExistingTransaction(
  householdId: string,
  linkedId: string,
  direction: SettlementDirection,
  data: Omit<Prisma.SettlementUncheckedCreateInput, 'transactionId' | 'createdTransaction'>,
) {
  const type = settlementTransactionType(direction);
  return conflictOnUnique(LINK_TAKEN, { code: 'SETTLEMENT_PERSON_REMOVED', message: 'The person was removed meanwhile; try again' }, () =>
    prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ type: string; paid_by_person_id?: string | null }>>`SELECT type::text AS type, paid_by_person_id FROM transactions WHERE id = ${linkedId}::uuid AND household_id = ${householdId}::uuid FOR UPDATE`;
      const transaction = locked[0];
      if (!transaction) throw new NotFoundError('Transaction');
      // An expense another person paid is settled by the person's balance, never by a payment linked to it (P44)
      if (transaction.paid_by_person_id) throw new CodedError('SETTLEMENT_LINK_PAID_BY_OTHER', 'That expense was paid by another person: it cannot be linked to a settlement');
      if (transaction.type !== type) {
        throw new CodedError(
          type === 'INCOME' ? 'SETTLEMENT_LINK_NEEDS_INCOME' : 'SETTLEMENT_LINK_NEEDS_EXPENSE',
          `A ${direction === 'RECEIVED' ? 'received' : 'paid'} settlement links an ${type.toLowerCase()} transaction`,
        );
      }
      if (await tx.settlement.findFirst({ where: { transactionId: linkedId }, select: { id: true } })) {
        throw new CodedError(LINK_TAKEN.code, LINK_TAKEN.message);
      }
      return tx.settlement.create({ data: { ...data, transactionId: linkedId, createdTransaction: false } });
    }),
  );
}

/**
 * Registers money that changed hands with a person.
 *
 * - `transactionId`: links an existing transaction (an income for RECEIVED, an expense for PAID) that no other
 *   settlement uses.
 * - `createTransaction`: creates the real transaction on the account through the transactions service, so the
 *   account balance stays coherent, and links it. If the settlement cannot be saved afterwards, the transaction is
 *   removed again (balance included).
 * - neither: only the settlement is recorded.
 */
export async function createSettlement(
  householdId: string,
  personId: string,
  input: CreateSettlementInput,
  /** The requesting user: a settlement with the person linked to them ("you") is refused (PERSON_IS_SELF). */
  userId?: string,
): Promise<SettlementDto> {
  const person = await findPersonOrThrow(prisma, householdId, personId);
  if (isLinkedTo(person, userId)) throw new PersonIsSelfError();
  const amountCents = toCents(input.amount);
  if (amountCents < 1) throw new CodedError('SETTLEMENT_AMOUNT_INVALID', 'Amount must be at least 0.01');
  const date = parseLocalDateString(input.date);
  assertMonthNearDay(input.competenceMonth, input.date);
  const type = settlementTransactionType(input.direction);

  const data = {
    householdId,
    personId,
    direction: input.direction,
    amount: decimalFromCents(amountCents),
    date,
    competenceMonth: input.competenceMonth ?? null,
    note: input.note ? input.note : null,
  };

  if (input.transactionId) {
    const row = await linkExistingTransaction(householdId, input.transactionId, input.direction, data);
    const entry = await prisma.transaction.findFirst({ where: { id: input.transactionId, householdId }, select: ORIGIN_SELECT });
    return toDto(row, originOf(row, entry));
  }

  let transactionId: string | null = null;
  let createdTransactionId: string | null = null;

  if (input.createTransaction) {
    const categoryName = await resolveCategory(householdId, type, input.createTransaction.categoryName);
    const created = await createTransaction({
      householdId,
      accountId: input.createTransaction.accountId,
      type: type === 'INCOME' ? TransactionType.INCOME : TransactionType.EXPENSE,
      categoryName,
      amount: fromCents(amountCents),
      description:
        input.createTransaction.description ??
        (input.direction === 'RECEIVED' ? `Acerto recebido de ${person.name}` : `Acerto pago a ${person.name}`),
      date,
      ...(input.note ? { notes: input.note.slice(0, 1000) } : {}),
      paid: true,
      isSplit: false,
    });
    transactionId = created.id;
    createdTransactionId = created.id;
  }

  let row;
  try {
    row = await conflictOnUnique(LINK_TAKEN, { code: 'SETTLEMENT_PERSON_REMOVED', message: 'The person was removed meanwhile; try again' }, () =>
      prisma.settlement.create({ data: { ...data, transactionId, createdTransaction: createdTransactionId !== null } }),
    );
  } catch (error) {
    if (createdTransactionId) {
      // The settlement was not saved: do not leave a stray transaction (and its effect on the account) behind.
      try {
        await deleteTransaction(createdTransactionId, householdId);
      } catch (cleanup) {
        console.error('[createSettlement] Could not remove the transaction of a failed settlement:', cleanup);
      }
    }
    throw error;
  }
  const entry = row.transactionId ? await prisma.transaction.findFirst({ where: { id: row.transactionId, householdId }, select: ORIGIN_SELECT }) : null;
  return toDto(row, originOf(row, entry));
}

/** Corrects the month a settlement is about (null = the month of its date). The amount, the day and the entry stay. */
export async function updateSettlement(householdId: string, settlementId: string, input: UpdateSettlementInput): Promise<SettlementDto> {
  const settlement = await prisma.settlement.findFirst({ where: { id: settlementId, householdId }, select: { date: true } });
  if (!settlement) throw new NotFoundError('Settlement');
  assertMonthNearDay(input.competenceMonth, storedDateString(settlement.date));
  const row = await prisma.settlement.update({ where: { id: settlementId }, data: { competenceMonth: input.competenceMonth } });
  const entry = row.transactionId ? await prisma.transaction.findFirst({ where: { id: row.transactionId, householdId }, select: ORIGIN_SELECT }) : null;
  return toDto(row, originOf(row, entry));
}

export interface DeleteSettlementOptions {
  /**
   * Also delete the entry the settlement is linked to (the one it created or the Pix it was linked to), in the same
   * database transaction: the account balance and the person go back to how they were before the settlement. Without
   * it the entry stays on the account (the old behavior). A Pix capture of that entry stays CONFIRMED with no entry:
   * it does not come back as pending.
   */
  deleteTransaction?: boolean;
}

/** Deletes the settlement; the transaction it was linked to (or created) stays unless `deleteTransaction` is set. */
export async function deleteSettlement(householdId: string, settlementId: string, options: DeleteSettlementOptions = {}): Promise<void> {
  const settlement = await prisma.settlement.findFirst({ where: { id: settlementId, householdId }, select: { id: true, transactionId: true } });
  if (!settlement) throw new NotFoundError('Settlement');
  if (!options.deleteTransaction || !settlement.transactionId) {
    await prisma.settlement.delete({ where: { id: settlementId } });
    return;
  }
  const transactionId = settlement.transactionId;
  await prisma.$transaction(async (tx) => {
    await tx.settlement.delete({ where: { id: settlementId } });
    // The entry reverts its balance on the account; it is of this household because the settlement is
    await deleteTransaction(transactionId, householdId, { tx });
  });
}
