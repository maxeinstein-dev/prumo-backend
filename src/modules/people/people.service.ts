import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import { storedDateString } from '../transactions/maxfin-import.helpers.js';
import { balanceByMonth, balanceOfRows, buildLedger, compareLedgerRows, computeBalance, countingMonth, type BalanceCents, type LedgerRow, type SettlementFact, type ShareFact } from './balance.js';
import { MAX_ALIASES, MAX_PEOPLE_PER_HOUSEHOLD, buildKeyRows, conflictOnUnique, isLinkedTo, labelKey, peopleLimitReached, type Db } from './people.common.js';
import type { LedgerEntryDto, LedgerPage, MonthFigures, PersonBalanceDto, PersonDto, PersonMonthDto } from './people.types.js';
import { fromCents, storedToCents } from './money.js';

/** The persisted pieces of a person the service reads back. */
interface PersonRow {
  id: string;
  householdId: string;
  name: string;
  userId: string | null;
  isActive: boolean;
}

interface AliasRow {
  personId: string;
  label: string;
  key: string;
  isName: boolean;
}

const NAME_CONFLICT = { code: 'PERSON_NAME_TAKEN_MEANWHILE', message: 'That name or alias is already used by another person' } as const;

/** `viewerUserId`: the user the answer is for; the person linked to them is "you" (isMe). */
function toPersonDto(person: PersonRow, aliases: AliasRow[], viewerUserId?: string): PersonDto {
  return {
    id: person.id,
    householdId: person.householdId,
    name: person.name,
    aliases: aliases.filter((a) => a.personId === person.id && !a.isName).map((a) => a.label),
    userId: person.userId,
    isMe: isLinkedTo(person, viewerUserId),
    isActive: person.isActive,
  };
}

function byNameThenId(a: PersonRow, b: PersonRow): number {
  const ka = labelKey(a.name);
  const kb = labelKey(b.name);
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

async function loadAliasRows(db: Db, householdId: string): Promise<AliasRow[]> {
  return db.personAlias.findMany({
    where: { householdId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { personId: true, label: true, key: true, isName: true },
  });
}

/**
 * The rows of a person's lookup keys, with creation times one millisecond apart: rows written in one statement would
 * share a timestamp and come back in id (random) order, and that order is what says which aliases are the most recent
 * when a rename has to trim the list.
 */
function aliasInsertData(householdId: string, personId: string, rows: ReadonlyArray<{ label: string; key: string; isName: boolean }>) {
  const base = Date.now();
  return rows.map((r, index) => ({ householdId, personId, label: r.label, key: r.key, isName: r.isName, createdAt: new Date(base + index) }));
}

/** The person of the household, or 404. Nothing outside the household is ever readable through here. */
export async function findPersonOrThrow(db: Db, householdId: string, personId: string): Promise<PersonRow> {
  const person = await db.person.findFirst({ where: { id: personId, householdId } });
  if (!person) throw new NotFoundError('Person');
  return person;
}

/** Household that owns a person, to authorize routes keyed by the person id alone; null when there is none. */
export async function findPersonHousehold(personId: string): Promise<string | null> {
  const person = await prisma.person.findFirst({ where: { id: personId }, select: { householdId: true } });
  return person?.householdId ?? null;
}

/**
 * Lookup of a household's people by name or alias (normalized key) -> person id. Inactive people stay in it, so a
 * name never silently turns into a second person.
 */
export async function loadAliasIndex(db: Db, householdId: string): Promise<Map<string, string>> {
  const rows = await loadAliasRows(db, householdId);
  return new Map(rows.map((r) => [r.key, r.personId]));
}

export async function listPeople(householdId: string, includeInactive = false, viewerUserId?: string): Promise<PersonDto[]> {
  const people = await prisma.person.findMany({
    where: { householdId, ...(includeInactive ? {} : { isActive: true }) },
  });
  if (people.length === 0) return [];
  const aliases = await loadAliasRows(prisma, householdId);
  return [...people].sort(byNameThenId).map((p) => toPersonDto(p, aliases, viewerUserId));
}

/** 409 when a key is already used by a person other than `exceptPersonId`. */
async function assertKeysFree(db: Db, householdId: string, keys: string[], exceptPersonId?: string): Promise<void> {
  if (keys.length === 0) return;
  const taken = await db.personAlias.findMany({
    where: { householdId, key: { in: keys } },
    select: { personId: true, label: true },
  });
  const clash = taken.find((row) => row.personId !== exceptPersonId);
  if (clash) throw new CodedError('PERSON_NAME_TAKEN', `"${clash.label}" is already used by another person`, { name: clash.label });
}

export async function createPerson(input: { householdId: string; name: string; aliases?: string[] }, viewerUserId?: string): Promise<PersonDto> {
  const { householdId } = input;
  const rows = buildKeyRows(input.name, input.aliases ?? []);
  return conflictOnUnique(NAME_CONFLICT, () =>
    prisma.$transaction(async (tx) => {
      await assertKeysFree(tx, householdId, rows.map((r) => r.key));
      if ((await tx.person.count({ where: { householdId } })) >= MAX_PEOPLE_PER_HOUSEHOLD) {
        throw peopleLimitReached();
      }
      const person = await tx.person.create({ data: { householdId, name: rows[0]!.label } });
      await tx.personAlias.createMany({ data: aliasInsertData(householdId, person.id, rows) });
      return toPersonDto(person, rows.map((r) => ({ ...r, personId: person.id })), viewerUserId);
    }),
  );
}

/**
 * The person of the household that is "this is me" for the user: the one already linked to them (an active one first),
 * else a new one, named after the user and linked, made inside `tx`. Never a second: the household/user pair is
 * serialized with an advisory lock, so two first requests at once end with one person.
 * When the user's name is already the name of another (unlinked) person, the new one is "<name> (eu)" instead of
 * stealing that person. Needs the user (EMPLOYMENT_OWNER_REQUIRED without one).
 */
export async function ensureSelfPerson(tx: Db, householdId: string, userId: string | undefined, locale: 'pt-BR' | 'en-US' = 'pt-BR'): Promise<string> {
  if (!userId) throw new CodedError('EMPLOYMENT_OWNER_REQUIRED', 'Inform the owner of the employment');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`self-person:${householdId}:${userId}`}))`;
  const mine = await tx.person.findFirst({ where: { householdId, userId }, orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }], select: { id: true, isActive: true } });
  if (mine) {
    // Only inactive ones are left: bring it back instead of making a second "this is me"
    if (!mine.isActive) await tx.person.update({ where: { id: mine.id }, data: { isActive: true } });
    return mine.id;
  }
  if ((await tx.person.count({ where: { householdId } })) >= MAX_PEOPLE_PER_HOUSEHOLD) {
    throw peopleLimitReached();
  }
  const user = await tx.user.findUnique({ where: { id: userId }, select: { displayName: true, email: true } });
  const fallback = locale === 'en-US' ? 'Me' : 'Eu';
  const typed = (user?.displayName ?? '').replace(/\s+/g, ' ').trim() || (user?.email ?? '').split('@')[0]?.trim() || fallback;
  const name = Array.from(typed).slice(0, 90).join('');
  const taken = await tx.personAlias.findFirst({ where: { householdId, key: labelKey(name) }, select: { id: true } });
  const label = taken ? `${name} (${locale === 'en-US' ? 'me' : 'eu'})` : name;
  const rows = buildKeyRows(label, []);
  const person = await tx.person.create({ data: { householdId, name: rows[0]!.label, userId } });
  await tx.personAlias.createMany({ data: rows.map((r) => ({ householdId, personId: person.id, label: r.label, key: r.key, isName: r.isName })) });
  return person.id;
}

/**
 * `isMe` links the person to the requesting user (`viewerUserId`) or unlinks it:
 * - true: the person becomes "you". Any other person of the SAME household linked to this user is unlinked in the same
 *   transaction (at most one per user per household); other households are untouched. A person already linked to
 *   ANOTHER user is not taken over (409). There is no unique index on (householdId, userId): two concurrent calls for
 *   different people could leave two linked, and the next `isMe: true` repairs it.
 * - false: unlinks only a person linked to the requester; for anybody else's link (or no link) it is a no-op.
 * The route never takes a user id from the client: only the one of the request is ever written.
 */
export async function updatePerson(
  householdId: string,
  personId: string,
  input: { name?: string; aliases?: string[]; isActive?: boolean; isMe?: boolean },
  viewerUserId?: string,
): Promise<PersonDto> {
  return conflictOnUnique(NAME_CONFLICT, () =>
    prisma.$transaction(async (tx) => {
      // The same lock as ensureSelfPerson: marking "this is me" and creating it on the first job never run side by side
      if (input.isMe !== undefined && viewerUserId !== undefined) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`self-person:${householdId}:${viewerUserId}`}))`;
      const person = await findPersonOrThrow(tx, householdId, personId);
      const current = (await loadAliasRows(tx, householdId)).filter((a) => a.personId === personId);

      let aliasRows = current;
      let name = person.name;
      if (input.name !== undefined || input.aliases !== undefined) {
        name = input.name ?? person.name;
        const aliases = input.aliases ?? current.filter((a) => !a.isName).map((a) => a.label);
        // A rename keeps answering to the old name (notes and sheets still say it); buildKeyRows drops it when it
        // is only a change of case or accents
        const built = buildKeyRows(name, name === person.name ? aliases : [...aliases, person.name]);
        // Every rename adds the old name, so the list would outgrow what the update body accepts: keep the most recent
        // aliases (the old name is last; buildKeyRows already dropped repeats) up to the cap
        const rows = [built[0]!, ...built.slice(1).slice(-MAX_ALIASES)];
        name = rows[0]!.label;
        await assertKeysFree(tx, householdId, rows.map((r) => r.key), personId);
        await tx.personAlias.deleteMany({ where: { personId } });
        await tx.personAlias.createMany({ data: aliasInsertData(householdId, personId, rows) });
        aliasRows = rows.map((r) => ({ ...r, personId }));
      }

      let link: { userId: string | null } | undefined;
      if (input.isMe !== undefined && viewerUserId !== undefined) {
        const mine = isLinkedTo(person, viewerUserId);
        if (input.isMe) {
          if (person.userId !== null && !mine) throw new CodedError('PERSON_ALREADY_LINKED', 'This person is linked to another user');
          await tx.person.updateMany({ where: { householdId, userId: viewerUserId, id: { not: personId } }, data: { userId: null } });
          if (!mine) link = { userId: viewerUserId };
        } else if (mine) {
          link = { userId: null };
        }
      }

      const updated = await tx.person.update({
        where: { id: personId },
        data: {
          ...(name !== person.name ? { name } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(link ?? {}),
        },
      });
      return toPersonDto(updated, aliasRows, viewerUserId);
    }),
  );
}

export type DeletePersonResult = { deleted: true } | { deleted: false; person: PersonDto };

/**
 * Deletes a person with no history; one with shares or settlements is only deactivated (the data stays). A person who
 * owns an employment cannot be deleted (409): deactivating is allowed, and the employment must be moved or deleted first.
 */
export async function deletePerson(householdId: string, personId: string, viewerUserId?: string): Promise<DeletePersonResult> {
  try {
    return await deletePersonLocked(householdId, personId, viewerUserId);
  } catch (error) {
    // The person was deleted by somebody else between our lookup and our write
    if ((error as { code?: unknown } | null)?.code === 'P2025') throw new NotFoundError('Person');
    throw error;
  }
}

async function deletePersonLocked(householdId: string, personId: string, viewerUserId?: string): Promise<DeletePersonResult> {
  return prisma.$transaction(async (tx) => {
    const person = await findPersonOrThrow(tx, householdId, personId);
    // Row lock: a share or settlement being inserted for this person holds a key-share lock until it commits, so
    // waiting for ours means the counts below see it (instead of the delete cascading it away)
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM people WHERE id = ${personId}::uuid FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Person');
    const employments = await tx.employment.count({ where: { personId } });
    if (employments > 0) throw new CodedError('PERSON_OWNS_EMPLOYMENT', 'This person owns an employment: move or delete it first (or deactivate the person)');
    // A person in the default split of a recurrence (P19) is kept too: deleting would cascade the rule away in silence
    // P44: a pending expense they paid has no share yet, but points at them (foreign key): the person is kept as well
    const [shares, settlements, defaultSplitRules, paidExpenses, paidRecurrences] = await Promise.all([
      tx.transactionShare.count({ where: { personId } }),
      tx.settlement.count({ where: { personId } }),
      tx.recurringTransactionShare.count({ where: { personId } }),
      tx.transaction.count({ where: { paidByPersonId: personId } }),
      tx.recurringTransaction.count({ where: { paidByPersonId: personId } }),
    ]);
    if (shares + settlements + defaultSplitRules + paidExpenses + paidRecurrences > 0) {
      const updated = await tx.person.update({ where: { id: personId }, data: { isActive: false } });
      const aliases = (await loadAliasRows(tx, householdId)).filter((a) => a.personId === personId);
      return { deleted: false as const, person: toPersonDto(updated, aliases, viewerUserId) };
    }
    await tx.person.delete({ where: { id: personId } });
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------------------
// Balances and ledger
// ---------------------------------------------------------------------------

function monthFigures(month: string, balance: BalanceCents): MonthFigures {
  return {
    month,
    owedToMe: fromCents(balance.owedToMe),
    iOwe: fromCents(balance.iOwe),
    received: fromCents(balance.received),
    paid: fromCents(balance.paid),
    balance: fromCents(balance.balance),
  };
}

function balanceDto(person: PersonDto, balance: BalanceCents, split?: { month: string } & ReturnType<typeof balanceByMonth>): PersonBalanceDto {
  return {
    person,
    owedToMe: fromCents(balance.owedToMe),
    iOwe: fromCents(balance.iOwe),
    received: fromCents(balance.received),
    paid: fromCents(balance.paid),
    balance: fromCents(balance.balance),
    openShares: balance.openShares,
    ...(split && {
      upToMonth: monthFigures(split.month, split.upToMonth),
      inMonth: monthFigures(split.month, split.inMonth),
      previousBalance: fromCents(split.previous),
      futureBalance: fromCents(split.future),
    }),
  };
}

type Dated<T> = T & { month: string };

interface ShareTransaction {
  /** Month ('YYYY-MM') its shares count in */
  month: string;
  refund: boolean;
}

/** What the balance needs of each transaction with a share (of `personId`, when given), by id. */
async function loadShareTransactions(householdId: string, personId?: string): Promise<Map<string, ShareTransaction>> {
  const [transactions, cards] = await Promise.all([
    prisma.transaction.findMany({
      where: { householdId, shares: { some: { householdId, ...(personId && { personId }) } } },
      select: { id: true, type: true, isRefund: true, date: true, competenceMonth: true, accountId: true },
    }),
    prisma.account.findMany({ where: { householdId, type: 'CREDIT' }, select: { id: true, type: true, closingDay: true, dueDay: true } }),
  ]);
  const cardById = new Map(cards.map((c) => [c.id, c]));
  return new Map(
    transactions.map((t) => [
      t.id,
      {
        month: countingMonth({ date: storedDateString(t.date), competenceMonth: t.competenceMonth }, (t.accountId && cardById.get(t.accountId)) || null),
        refund: t.type === 'INCOME' && t.isRefund,
      },
    ]),
  );
}

/** Month a settlement counts in: the one it is about, or the month of its date without one. */
function settlementMonth(settlement: { date: Date; competenceMonth: string | null }): string {
  return settlement.competenceMonth ?? storedDateString(settlement.date).slice(0, 7);
}

function groupByPerson<T extends { personId: string }>(rows: readonly T[]): Map<string, T[]> {
  const byPerson = new Map<string, T[]>();
  for (const row of rows) {
    const list = byPerson.get(row.personId);
    if (list) list.push(row);
    else byPerson.set(row.personId, [row]);
  }
  return byPerson;
}

/**
 * Balance of every active person (zero included) and of the inactive ones that still have a balance. The person linked
 * to `viewerUserId` ("you") is not a counterparty and is left out. With `month`, each balance also comes split into
 * what the months before left open, that month alone, and what comes after it.
 */
export async function listBalances(householdId: string, viewerUserId?: string, month?: string): Promise<PersonBalanceDto[]> {
  const [people, aliases, shares, settlements, shareTransactions] = await Promise.all([
    prisma.person.findMany({ where: { householdId } }),
    loadAliasRows(prisma, householdId),
    prisma.transactionShare.findMany({ where: { householdId }, select: { personId: true, direction: true, amount: true, transactionId: true } }),
    prisma.settlement.findMany({ where: { householdId }, select: { personId: true, direction: true, amount: true, date: true, competenceMonth: true } }),
    loadShareTransactions(householdId),
  ]);

  // '' (no month) only for a share made between the reads: it counts as already owed
  const sharesBy = groupByPerson(
    shares.map((s): Dated<ShareFact & { personId: string }> => ({
      personId: s.personId,
      direction: s.direction,
      amountCents: storedToCents(s.amount),
      refund: shareTransactions.get(s.transactionId)?.refund ?? false,
      month: shareTransactions.get(s.transactionId)?.month ?? '',
    })),
  );
  const settlementsBy = groupByPerson(
    settlements.map((s): Dated<SettlementFact & { personId: string }> => ({
      personId: s.personId,
      direction: s.direction,
      amountCents: storedToCents(s.amount),
      month: settlementMonth(s),
    })),
  );

  return [...people]
    .filter((person) => !isLinkedTo(person, viewerUserId))
    .sort(byNameThenId)
    .map((person) => {
      const mine = sharesBy.get(person.id) ?? [];
      const settled = settlementsBy.get(person.id) ?? [];
      return {
        person,
        balance: computeBalance(mine, settled),
        split: month === undefined ? undefined : { month, ...balanceByMonth(mine, settled, month) },
      };
    })
    .filter(({ person, balance, split }) => person.isActive || balance.balance !== 0 || (split?.upToMonth.balance ?? 0) !== 0)
    .map(({ person, balance, split }) => balanceDto(toPersonDto(person, aliases, viewerUserId), balance, split));
}

const SETTLEMENT_LABEL = { RECEIVED: 'Acerto recebido', PAID: 'Acerto pago' } as const;

/** A cursor is the sort key of the last row returned (day|creation ms|id), so it still works if that row is deleted. */
function ledgerCursor(row: { date: string; createdAt: number; id: string }): string {
  return `${row.date}|${row.createdAt}|${row.id}`;
}

function parseLedgerCursor(cursor: string): { date: string; createdAt: number; id: string } {
  const match = /^(\d{4}-\d{2}-\d{2})\|(\d{1,16})\|(.+)$/.exec(cursor);
  if (!match) throw new CodedError('PERSON_LEDGER_CURSOR_INVALID', 'Invalid cursor');
  return { date: match[1]!, createdAt: Number(match[2]), id: match[3]! };
}

/** The whole history of a person in chronological order, and how each row is answered. */
async function loadHistory(householdId: string, personId: string) {
  await findPersonOrThrow(prisma, householdId, personId);

  const [shares, settlements] = await Promise.all([
    prisma.transactionShare.findMany({ where: { householdId, personId } }),
    prisma.settlement.findMany({ where: { householdId, personId } }),
  ]);
  const transactionIds = [
    ...new Set([...shares.map((s) => s.transactionId), ...settlements.flatMap((s) => (s.transactionId ? [s.transactionId] : []))]),
  ];
  const transactions = transactionIds.length
    ? await prisma.transaction.findMany({
        where: { householdId, id: { in: transactionIds } },
        select: { id: true, type: true, isRefund: true, description: true, amount: true, date: true, installmentNumber: true, totalInstallments: true },
      })
    : [];
  const txById = new Map(transactions.map((t) => [t.id, t]));

  const rows = buildLedger(
    shares.flatMap((s) => {
      const tx = txById.get(s.transactionId);
      if (!tx) return []; // cannot happen (the foreign key cascades), but never invent a date
      return [
        {
          id: s.id,
          date: storedDateString(tx.date),
          createdAt: s.createdAt.getTime(),
          description: tx.description ?? '',
          direction: s.direction,
          amountCents: storedToCents(s.amount),
          transactionId: s.transactionId,
          transactionAmountCents: storedToCents(tx.amount),
          note: s.note,
          source: s.source === 'import' ? ('import' as const) : s.source === 'payer' ? ('payer' as const) : ('manual' as const),
          refund: tx.type === 'INCOME' && tx.isRefund,
        },
      ];
    }),
    settlements.map((s) => {
      const linked = s.transactionId ? txById.get(s.transactionId) : undefined;
      return {
        id: s.id,
        date: storedDateString(s.date),
        createdAt: s.createdAt.getTime(),
        description: linked?.description || SETTLEMENT_LABEL[s.direction],
        direction: s.direction,
        amountCents: storedToCents(s.amount),
        transactionId: s.transactionId,
        transactionAmountCents: linked ? storedToCents(linked.amount) : null,
        note: s.note,
      };
    }),
  );

  const competenceById = new Map(settlements.map((s) => [s.id, s.competenceMonth]));
  const toEntry = (row: LedgerRow): Omit<LedgerEntryDto, 'balanceAfter'> => {
    const tx = row.transactionId ? txById.get(row.transactionId) : undefined;
    const installment = tx?.installmentNumber && tx.totalInstallments ? tx : null;
    return {
      kind: row.kind,
      id: row.id,
      date: row.date,
      description: row.description,
      direction: row.direction,
      amount: fromCents(row.amountCents),
      signed: fromCents(row.signedCents),
      transactionId: row.transactionId,
      transactionAmount: row.transactionAmountCents === null ? null : fromCents(row.transactionAmountCents),
      note: row.note,
      source: row.source,
      installmentNumber: installment?.installmentNumber ?? null,
      totalInstallments: installment?.totalInstallments ?? null,
      competenceMonth: row.kind === 'settlement' ? competenceById.get(row.id) ?? null : null,
    };
  };
  return { rows, toEntry };
}

/**
 * The months of a person with something in them, newest first (the ones of the next invoices included), each with its
 * figures and the entries that add up to its balance. Same months as the balances: a card purchase in the month its
 * invoice is due, a settlement in the month it is about.
 */
export async function listMonths(householdId: string, personId: string): Promise<PersonMonthDto[]> {
  const [{ rows, toEntry }, shareTransactions] = await Promise.all([loadHistory(householdId, personId), loadShareTransactions(householdId, personId)]);
  const byMonth = new Map<string, LedgerRow[]>();
  for (const row of rows) {
    const month =
      (row.kind === 'share' ? shareTransactions.get(row.transactionId!)?.month : toEntry(row).competenceMonth) ?? row.date.slice(0, 7);
    const list = byMonth.get(month);
    if (list) list.push(row);
    else byMonth.set(month, [row]);
  }
  return [...byMonth.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([month, own]) => ({ ...monthFigures(month, balanceOfRows(own)), entries: [...own].reverse().map(toEntry) }));
}

/**
 * Timeline of a person: shares and settlements with the running balance, computed over the whole history in
 * chronological order (day, creation, id) and then paged. Newest first by default; `order: 'asc'` flips the list,
 * not the balances. The cursor is the sort key of the last row returned: the next page is what comes after that position.
 */
export async function getLedger(
  householdId: string,
  personId: string,
  query: { limit: number; cursor?: string; order: 'asc' | 'desc' },
): Promise<LedgerPage> {
  const { rows: chronological, toEntry } = await loadHistory(householdId, personId);

  const ordered = query.order === 'asc' ? chronological : [...chronological].reverse();
  let start = 0;
  if (query.cursor !== undefined) {
    const position = parseLedgerCursor(query.cursor);
    const after = query.order === 'asc' ? (row: typeof position) => compareLedgerRows(row, position) > 0 : (row: typeof position) => compareLedgerRows(row, position) < 0;
    const next = ordered.findIndex(after);
    start = next < 0 ? ordered.length : next;
  }
  const page = ordered.slice(start, start + query.limit);
  const hasMore = start + query.limit < ordered.length;

  const data: LedgerEntryDto[] = page.map((row) => ({ ...toEntry(row), balanceAfter: fromCents(row.balanceAfterCents) }));
  return {
    data,
    pagination: { nextCursor: hasMore && page.length > 0 ? ledgerCursor(page[page.length - 1]!) : null, hasMore, total: ordered.length },
  };
}
