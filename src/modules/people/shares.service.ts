import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError, PersonIsSelfError } from '../../shared/errors/app-error.js';
import { conflictOnUnique, decimalFromCents, isLinkedTo, type Db } from './people.common.js';
import type { PutSharesInput } from './people.schema.js';
import type { SharePreviewResponse, TransactionShareDto, TransactionSharesResponse } from './people.types.js';
import { fromCents, storedToCents } from './money.js';
import { computeSplit, type SplitResult } from './split-strategies.js';
import { PAYER_SHARE_SOURCE } from '../transactions/payer-expense.js';

interface TransactionFacts {
  id: string;
  type: string;
  amountCents: number;
  /** An expense paid by another person (P44): its only share is managed by the server. */
  paidByPersonId: string | null;
}

const PAYER_EXPENSE_SHARES_LOCKED = 'This expense was paid by another person: its split is kept by the app. Change who paid, or delete the expense';
const NOT_SHAREABLE = 'Only income and expense transactions can be shared';

const paidByOther = () => new CodedError('SPLIT_PAID_BY_OTHER', PAYER_EXPENSE_SHARES_LOCKED);
const notShareable = () => new CodedError('SPLIT_NOT_ALLOWED_FOR_TYPE', NOT_SHAREABLE);

/** Household that owns a transaction, to authorize routes keyed by the transaction id alone; null when there is none. */
export async function findTransactionHousehold(transactionId: string): Promise<string | null> {
  const transaction = await prisma.transaction.findFirst({ where: { id: transactionId }, select: { householdId: true } });
  return transaction?.householdId ?? null;
}

/** The transaction of the household that can carry shares (an income or an expense), or 404 / 400. */
async function loadTransaction(db: Db, householdId: string, transactionId: string): Promise<TransactionFacts> {
  const transaction = await db.transaction.findFirst({
    where: { id: transactionId, householdId },
    select: { id: true, type: true, amount: true, paidByPersonId: true },
  });
  if (!transaction) throw new NotFoundError('Transaction');
  if (transaction.type !== 'INCOME' && transaction.type !== 'EXPENSE') throw notShareable();
  return { id: transaction.id, type: transaction.type, amountCents: storedToCents(transaction.amount), paidByPersonId: transaction.paidByPersonId };
}

/**
 * Every person of an entry list must be an active person of this household, and none may be "you": the person linked
 * to the user doing the split (PERSON_IS_SELF). `userId` is the requesting user; without one only the first two hold.
 */
async function assertPeopleUsable(db: Db, householdId: string, personIds: string[], userId?: string): Promise<void> {
  if (personIds.length === 0) return;
  const people = await db.person.findMany({
    where: { householdId, id: { in: personIds } },
    select: { id: true, name: true, isActive: true, userId: true },
  });
  const byId = new Map(people.map((p) => [p.id, p]));
  for (const id of personIds) {
    const person = byId.get(id);
    if (!person) throw new NotFoundError('Person');
    if (isLinkedTo(person, userId)) throw new PersonIsSelfError();
    if (!person.isActive) {
      throw new CodedError('SPLIT_PERSON_INACTIVE', `${person.name} is inactive: reactivate the person before sharing with them`, { name: person.name });
    }
  }
}

async function resolveSplit(db: Db, householdId: string, transaction: TransactionFacts, input: PutSharesInput, userId?: string): Promise<SplitResult> {
  await assertPeopleUsable(db, householdId, input.entries.map((e) => e.personId), userId);
  return computeSplit({
    totalCents: transaction.amountCents,
    strategy: input.strategy,
    entries: input.entries,
    myShares: input.myShares,
  });
}

/**
 * What stays with me: the transaction amount minus what people owe me. What I owe people (I_OWE_THEM) does not reduce
 * it. The one rule behind `myPart` of the stored shares and of the preview.
 */
function myPartCents(amountCents: number, theyOweMeCents: number): number {
  return amountCents - theyOweMeCents;
}

async function buildResponse(db: Db, householdId: string, transaction: TransactionFacts): Promise<TransactionSharesResponse> {
  const rows = await db.transactionShare.findMany({
    where: { householdId, transactionId: transaction.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const people = rows.length
    ? await db.person.findMany({ where: { householdId, id: { in: [...new Set(rows.map((r) => r.personId))] } }, select: { id: true, name: true } })
    : [];
  const names = new Map(people.map((p) => [p.id, p.name]));
  const shares: TransactionShareDto[] = rows.map((row) => ({
    id: row.id,
    transactionId: row.transactionId,
    personId: row.personId,
    personName: names.get(row.personId) ?? '',
    direction: row.direction,
    amount: fromCents(storedToCents(row.amount)),
    note: row.note,
    source: row.source === 'import' ? 'import' : row.source === PAYER_SHARE_SOURCE ? 'payer' : 'manual',
  }));
  const theirs = rows.filter((r) => r.direction === 'THEY_OWE_ME').reduce((sum, r) => sum + storedToCents(r.amount), 0);
  return {
    transactionId: transaction.id,
    transactionAmount: fromCents(transaction.amountCents),
    shares,
    myPart: fromCents(myPartCents(transaction.amountCents, theirs)),
  };
}

export async function getTransactionShares(householdId: string, transactionId: string): Promise<TransactionSharesResponse> {
  const transaction = await loadTransaction(prisma, householdId, transactionId);
  return buildResponse(prisma, householdId, transaction);
}

/** The split the entries would produce, without saving anything. */
export async function previewTransactionShares(
  householdId: string,
  transactionId: string,
  input: PutSharesInput,
  userId?: string,
): Promise<SharePreviewResponse> {
  const transaction = await loadTransaction(prisma, householdId, transactionId);
  if (transaction.paidByPersonId) throw paidByOther();
  const result = await resolveSplit(prisma, householdId, transaction, input, userId);
  // The save replaces the shares of this direction only: what people owe me is the new parts when this is that
  // direction, and what is stored otherwise
  let theyOweMe = result.parts.reduce((sum, part) => sum + part.amountCents, 0);
  if (input.direction !== 'THEY_OWE_ME') {
    const stored = await prisma.transactionShare.findMany({ where: { householdId, transactionId, direction: 'THEY_OWE_ME' }, select: { amount: true } });
    theyOweMe = stored.reduce((sum, row) => sum + storedToCents(row.amount), 0);
  }
  return {
    shares: result.parts.map((part) => ({ personId: part.personId, amount: fromCents(part.amountCents) })),
    myPart: fromCents(myPartCents(transaction.amountCents, theyOweMe)),
  };
}

/**
 * Replaces the shares of the transaction in this direction (the other direction is untouched); no entries removes
 * them. The split is computed from the transaction in the database, never from client amounts.
 */
export async function putTransactionShares(
  householdId: string,
  transactionId: string,
  input: PutSharesInput,
  userId?: string,
): Promise<TransactionSharesResponse> {
  // Early answers (404, inactive person, "you", bad split) without opening a transaction
  const first = await loadTransaction(prisma, householdId, transactionId);
  if (first.paidByPersonId) throw paidByOther();
  await resolveSplit(prisma, householdId, first, input, userId);

  const { transaction, installmentsUpdated } = await conflictOnUnique({ code: 'SPLIT_CHANGED_MEANWHILE', message: 'The shares of this transaction changed meanwhile; try again' }, () =>
    prisma.$transaction(async (tx) => {
      const current = await replaceSharesOf(tx, householdId, transactionId, input, userId);
      if (!input.nextInstallments) return { transaction: current.facts, installmentsUpdated: undefined };

      // The later installments of the same purchase take the same split, each by its own amount. An exact split is
      // carried as the share of the amount each person had here (installments may differ by a cent).
      const own = await tx.transaction.findFirst({ where: { id: transactionId, householdId }, select: { installmentId: true, date: true } });
      if (!own?.installmentId) return { transaction: current.facts, installmentsUpdated: 0 };
      const later = await tx.transaction.findMany({
        where: { householdId, installmentId: own.installmentId, date: { gte: own.date }, id: { not: transactionId } },
        select: { id: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      });
      const carried: PutSharesInput =
        input.strategy === 'exact'
          ? {
              direction: input.direction,
              strategy: 'percent',
              entries: current.parts.map((p) => ({ personId: p.personId, percent: (p.amountCents / current.facts.amountCents) * 100, note: p.note ?? undefined })),
            }
          : { ...input, nextInstallments: undefined };
      for (const next of later) await replaceSharesOf(tx, householdId, next.id, carried, userId, input.strategy);
      return { transaction: current.facts, installmentsUpdated: later.length };
    }),
  );
  const response = await buildResponse(prisma, householdId, transaction);
  return installmentsUpdated === undefined ? response : { ...response, installmentsUpdated };
}

/**
 * Inside a database transaction: locks the row, computes the split against the amount as it is now and replaces the
 * shares of that direction. A concurrent amount update either finished before (and its new amount is what we split)
 * or waits for this commit (its guard runs after our shares exist).
 */
async function replaceSharesOf(
  tx: Db,
  householdId: string,
  transactionId: string,
  input: PutSharesInput,
  userId?: string,
  /** What to remember as the way the split was typed (default: the strategy of `input`). */
  typedAs: PutSharesInput['strategy'] = input.strategy,
): Promise<{ facts: TransactionFacts; parts: SplitResult['parts'] }> {
  const locked = await tx.$queryRaw<Array<{ amount: { toString(): string }; type: string; paid_by_person_id: string | null }>>`SELECT amount, type::text AS type, paid_by_person_id FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE`;
  const row = locked[0];
  if (!row) throw new NotFoundError('Transaction');
  if (row.type !== 'INCOME' && row.type !== 'EXPENSE') throw notShareable();
  // Re-checked under the lock: the payer may have been set after the early answer
  if (row.paid_by_person_id) throw paidByOther();
  const facts: TransactionFacts = { id: transactionId, type: row.type, amountCents: storedToCents(Number(row.amount.toString())), paidByPersonId: null };
  const result = await resolveSplit(tx, householdId, facts, input, userId);

  await tx.transactionShare.deleteMany({ where: { transactionId, direction: input.direction } });
  if (result.parts.length > 0) {
    await tx.transactionShare.createMany({
      data: result.parts.map((part) => ({
        householdId,
        transactionId,
        personId: part.personId,
        direction: input.direction,
        amount: decimalFromCents(part.amountCents),
        source: 'manual',
        strategy: typedAs,
        note: part.note,
      })),
    });
  }
  return { facts, parts: result.parts };
}

/** A split sent together with a transaction that does not exist yet (P19: capture confirm). */
export interface NewTransactionSplit {
  strategy: 'percent' | 'exact' | 'equal';
  entries: PutSharesInput['entries'];
}

/**
 * The parts a split of a NEW transaction gives, checked before the transaction is written: only an expense (the
 * people owe me their part), active people of the household, parts within the amount.
 * @throws CodedError (SPLIT_*) / PersonIsSelfError / NotFoundError('Person')
 */
export async function checkNewTransactionSplit(
  db: Db,
  householdId: string,
  transaction: { type: string; amountCents: number },
  split: NewTransactionSplit,
  /** The user who creates it: the person linked to them ("you") cannot be in the split (PERSON_IS_SELF). */
  userId: string,
): Promise<SplitResult['parts']> {
  if (transaction.type !== 'EXPENSE') throw new CodedError('SPLIT_NEW_ONLY_EXPENSE', 'Only an expense can be split when it is created');
  await assertPeopleUsable(db, householdId, split.entries.map((e) => e.personId), userId);
  return computeSplit({ totalCents: transaction.amountCents, strategy: split.strategy, entries: split.entries }).parts;
}

/**
 * Writes the split of a transaction created in the same database transaction (it has no shares yet), as shares the
 * people owe me. Checks again inside the transaction, so a person deactivated meanwhile rolls everything back.
 */
export async function writeNewTransactionSharesInTx(
  tx: Db,
  householdId: string,
  transactionId: string,
  transaction: { type: string; amountCents: number },
  split: NewTransactionSplit,
  userId: string,
): Promise<void> {
  const parts = await checkNewTransactionSplit(tx, householdId, transaction, split, userId);
  if (parts.length === 0) return;
  await tx.transactionShare.createMany({
    data: parts.map((part) => ({
      householdId,
      transactionId,
      personId: part.personId,
      direction: 'THEY_OWE_ME' as const,
      amount: decimalFromCents(part.amountCents),
      source: 'manual',
      strategy: split.strategy,
      note: part.note,
    })),
  });
}

function formatReais(cents: number): string {
  return fromCents(cents).toFixed(2);
}

/**
 * Guard for the user-facing transaction update (called by the route, never by transactions.service, so internal flows
 * such as the card OFX import or installment generation are not affected). A transaction that has shares cannot
 * get an amount below the sum of the shares of either direction (the SIGNED amount is compared: a negative amount
 * is below any share), nor turn from an expense into an income; one linked to a settlement keeps the type the
 * settlement needs (RECEIVED an income, PAID an expense).
 *
 * The route runs it in the `beforeWrite` of `updateTransaction`, with that transaction's client (`db`): after the row
 * lock, so a share written by a PUT of shares or a settlement linked meanwhile (both take the same row lock) is seen.
 * @throws CodedError telling to reduce or remove the shares, or to unlink the settlement, first.
 */
export async function assertUpdateKeepsShares(
  householdId: string,
  transactionId: string,
  current: { type: string; amount?: { toString(): string } | number; paidByPersonId?: string | null },
  change: { amount?: number; type?: string },
  db: Db = prisma,
): Promise<void> {
  // The only share of an expense paid by another person follows the amount by itself (syncPayerShareInTx)
  if (current.paidByPersonId) return;
  const amountChanges = change.amount !== undefined;
  const typeChanges = change.type !== undefined && change.type !== current.type;
  if (!amountChanges && !typeChanges) return;

  if (typeChanges) {
    const settlement = await db.settlement.findFirst({
      where: { householdId, transactionId },
      select: { direction: true },
    });
    if (settlement) {
      const needed = settlement.direction === 'RECEIVED' ? 'INCOME' : 'EXPENSE';
      if (change.type !== needed) {
        throw new CodedError(
          needed === 'INCOME' ? 'SETTLEMENT_LINK_KEEPS_INCOME' : 'SETTLEMENT_LINK_KEEPS_EXPENSE',
          `This transaction is linked to a settlement you ${settlement.direction === 'RECEIVED' ? 'received' : 'paid'}, so it must stay an ${needed.toLowerCase()}. Delete the settlement first.`,
        );
      }
    }
  }

  const shares = await db.transactionShare.findMany({
    where: { householdId, transactionId },
    select: { direction: true, amount: true, strategy: true },
  });
  if (shares.length === 0) return;

  if (typeChanges && current.type === 'EXPENSE' && change.type === 'INCOME') {
    throw new CodedError('SPLIT_EXPENSE_TO_INCOME', 'This transaction has shares, so it cannot become an income. Remove the shares first.');
  }
  if (amountChanges) {
    const newCents = Math.round(change.amount! * 100);
    for (const direction of ['THEY_OWE_ME', 'I_OWE_THEM'] as const) {
      const ofDirection = shares.filter((s) => s.direction === direction);
      // Parts that follow the amount (P37 L2) are recalculated with it: they always fit a positive amount.
      if (newCents > 0 && isProportional(ofDirection)) {
        const oldCents = current.amount === undefined ? 0 : Math.abs(Math.round(Number(current.amount.toString()) * 100));
        const scaled = oldCents > 0 ? scaleParts(ofDirection.map((s) => storedToCents(s.amount)), oldCents, newCents) : null;
        if (scaled === null || scaled.fits) continue;
        const who = direction === 'THEY_OWE_ME' ? 'people owe you' : 'you owe people';
        throw new CodedError(
          'SPLIT_AMOUNT_TOO_SMALL',
          `The new amount (${formatReais(newCents)}) is too small for the parts of this split (${ofDirection.length} parts that ${who}, at least 0.01 each). Remove the shares first.`,
          { amount: fromCents(newCents), parts: ofDirection.length, direction },
        );
      }
      const sum = ofDirection.reduce((total, s) => total + storedToCents(s.amount), 0);
      if (sum > newCents) {
        const who = direction === 'THEY_OWE_ME' ? 'people owe you' : 'you owe people';
        throw new CodedError(
          'SPLIT_AMOUNT_BELOW_SHARES',
          `The new amount (${formatReais(newCents)}) is lower than the shares of this transaction (${formatReais(sum)} that ${who}). Reduce the shares first.`,
          { amount: fromCents(newCents), shares: fromCents(sum), direction },
        );
      }
    }
  }
}

/** Ways of typing a split whose parts are a fraction of the purchase: they follow it when its amount is edited. */
const PROPORTIONAL_STRATEGIES: ReadonlySet<string | null> = new Set(['percent', 'equal', 'shares']);

/** Every share of the list follows the amount. An empty list is not "proportional": there is nothing to follow. */
export function isProportional(rows: Array<{ strategy: string | null }>): boolean {
  return rows.length > 0 && rows.every((row) => PROPORTIONAL_STRATEGIES.has(row.strategy));
}

/**
 * Each part follows the amount: rounded down to the cent, at least one cent. `fits` is false when the parts then add up
 * to more than the new total (many tiny parts, total shrinking), which no split can honor.
 */
export function scaleParts(parts: number[], oldCents: number, newCents: number): { cents: number[]; fits: boolean } {
  const cents = parts.map((part) => Math.max(1, Number((BigInt(part) * BigInt(newCents)) / BigInt(oldCents))));
  return { cents, fits: cents.reduce((sum, c) => sum + c, 0) <= newCents };
}

/** What an amount edit did to the shares of the transaction, for the answer of the update route. */
export interface SharesAfterEdit {
  /** The parts followed the new amount (half, percent, shares, equal): who owes what now, and what stays with me. */
  sharesRecalculated?: { amount: number; myPart: number; shares: Array<{ personId: string; amount: number }> };
  /**
   * The split was typed as exact amounts (or is old and has no recorded way): the parts were left as they are and no
   * longer match the total. The client asks the user what to do (adjust the split with PUT /transactions/:id/shares).
   */
  sharesOutOfSync?: { amount: number; theirTotal: number; myPart: number };
}

/**
 * Inside the database transaction of an amount edit, after the row was written: the shares of a proportional split
 * are recalculated for the new amount, each part keeping its fraction (rounded down to the cent; the cents left over
 * stay with me, the owner of the purchase). Exact (or unknown) splits are not touched, and the answer says so.
 * A person who already settled is not touched either: settlements are independent of the parts, so the balance of
 * the person simply follows the new part (it may even turn negative: they paid more than they now owe).
 */
export async function recalculateSharesOnAmountEdit(
  tx: Db,
  householdId: string,
  transactionId: string,
  oldAmount: number,
  newAmount: number,
): Promise<SharesAfterEdit> {
  const oldCents = Math.abs(Math.round(oldAmount * 100));
  const newCents = Math.abs(Math.round(newAmount * 100));
  if (oldCents === newCents || newCents < 1 || oldCents < 1) return {};
  // An expense paid by another person keeps its share by itself (syncPayerShareInTx), never by this recalculation
  const paidBy = await tx.transaction.findFirst({ where: { id: transactionId, householdId }, select: { paidByPersonId: true } });
  if (paidBy?.paidByPersonId) return {};
  const rows = await tx.transactionShare.findMany({ where: { householdId, transactionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  if (rows.length === 0) return {};

  const plan = new Map<string, number>();
  let fitsAll = true;
  for (const direction of ['THEY_OWE_ME', 'I_OWE_THEM'] as const) {
    const ofDirection = rows.filter((r) => r.direction === direction);
    if (!isProportional(ofDirection)) continue;
    const scaled = scaleParts(ofDirection.map((r) => storedToCents(r.amount)), oldCents, newCents);
    if (!scaled.fits) fitsAll = false;
    ofDirection.forEach((r, i) => plan.set(r.id, scaled.cents[i]!));
  }
  if (!fitsAll) plan.clear();

  for (const row of rows) {
    const cents = plan.get(row.id);
    if (cents !== undefined) await tx.transactionShare.update({ where: { id: row.id }, data: { amount: decimalFromCents(cents) } });
  }
  const finalCents = (row: (typeof rows)[number]) => plan.get(row.id) ?? storedToCents(row.amount);
  const theirs = rows.filter((r) => r.direction === 'THEY_OWE_ME');
  const theirTotal = theirs.reduce((sum, r) => sum + finalCents(r), 0);
  const myPart = fromCents(newCents - theirTotal);

  const untouched = rows.some((r) => !plan.has(r.id));
  const result: SharesAfterEdit = {};
  if (plan.size > 0 && theirs.length > 0 && theirs.every((r) => plan.has(r.id))) {
    result.sharesRecalculated = {
      amount: fromCents(newCents),
      myPart,
      shares: theirs.map((r) => ({ personId: r.personId, amount: fromCents(finalCents(r)) })),
    };
  }
  if (untouched) result.sharesOutOfSync = { amount: fromCents(newCents), theirTotal: fromCents(theirTotal), myPart };
  return result;
}
