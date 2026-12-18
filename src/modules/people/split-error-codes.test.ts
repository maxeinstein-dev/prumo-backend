import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakePrisma, resetStore, seedPerson, seedSettlement, seedShare, seedTransaction } from './__fixtures__/people-fake-db.js';

/**
 * P49 ticket 07: every refusal of a split (PUT and preview of /transactions/:id/shares, the split sent with a new
 * transaction, the guard of a transaction edit that has shares) carries its own code, with the same English sentence and
 * the same status as before. The app translates by the code, never by the sentence; the data inside the sentence also
 * goes in `params` (money as a number of reais). One case per refusal point of split-strategies.ts, shares.service.ts,
 * people.common.ts and money.ts. The fake database of the people module; invented data only.
 */
vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/people-fake-db.js')).fakePrisma,
}));

const { computeSplit, MAX_SPLIT_ENTRIES } = await import('./split-strategies.js');
const { toCents } = await import('./money.js');
const { assertKeyUsable, conflictOnUnique } = await import('./people.common.js');
const { assertUpdateKeepsShares, checkNewTransactionSplit, previewTransactionShares, putTransactionShares } = await import('./shares.service.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'casa-teste';
const A = 'pessoa-a';
const B = 'pessoa-b';
const TX = '22222222-2222-4222-8222-222222222222';
const USER = 'usuario-teste';

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

type Case = [label: string, code: string, status: number, message: string, params: Record<string, string | number> | undefined, run: () => unknown];

const split = (request: Partial<Parameters<typeof computeSplit>[0]>) => () =>
  computeSplit({ totalCents: 3000, strategy: 'exact', entries: [], ...request });

const strategyCases: Case[] = [
  ['a field the strategy needs is missing', 'SPLIT_FIELD_REQUIRED', 400, `Entry 1 (${A}): "amount" is required for this strategy`,
    { position: 1, personId: A, field: 'amount' }, split({ entries: [{ personId: A }] })],
  ['a percent above 100', 'SPLIT_PERCENT_OUT_OF_RANGE', 400, `Entry 2 (${B}): percent must be greater than 0 and at most 100`,
    { position: 2, personId: B }, split({ strategy: 'percent', entries: [{ personId: A, percent: 10 }, { personId: B, percent: 120 }] })],
  ['a percent with 3 decimals', 'SPLIT_PERCENT_DECIMALS', 400, `Entry 1 (${A}): percent must have at most 2 decimal places`,
    { position: 1, personId: A }, split({ strategy: 'percent', entries: [{ personId: A, percent: 33.333 }] })],
  ['zero shares', 'SPLIT_SHARES_OUT_OF_RANGE', 400, `Entry 1 (${A}): shares must be a whole number between 1 and 1000`,
    { position: 1, personId: A, max: 1000 }, split({ strategy: 'shares', entries: [{ personId: A, shares: 0 }] })],
  ['a transaction of zero', 'SPLIT_TOTAL_INVALID', 400, 'The transaction amount must be a positive value', undefined, split({ totalCents: 0 })],
  ['an unknown strategy', 'SPLIT_STRATEGY_UNKNOWN', 400, 'Unknown split strategy "metade"', { strategy: 'metade' },
    split({ strategy: 'metade' as never })],
  ['too many people', 'SPLIT_TOO_MANY_PEOPLE', 400, `A split takes at most ${MAX_SPLIT_ENTRIES} people`, { max: MAX_SPLIT_ENTRIES },
    split({ strategy: 'equal', entries: Array.from({ length: MAX_SPLIT_ENTRIES + 1 }, (_, i) => ({ personId: `p-${i}` })) })],
  ['the same person twice', 'SPLIT_PERSON_REPEATED', 400, `Person ${A} appears more than once in the split`, { personId: A },
    split({ strategy: 'equal', entries: [{ personId: A }, { personId: A }] })],
  ['percentages above 100 together', 'SPLIT_PERCENT_OVER_100', 400, 'The percentages add up to more than 100%', undefined,
    split({ strategy: 'percent', entries: [{ personId: A, percent: 60 }, { personId: B, percent: 50 }] })],
  ['my shares below zero', 'SPLIT_MY_SHARES_OUT_OF_RANGE', 400, 'myShares must be a whole number between 0 and 1000', { max: 1000 },
    split({ strategy: 'shares', myShares: -1, entries: [{ personId: A, shares: 1 }] })],
  ['a part below one cent', 'SPLIT_PART_TOO_SMALL', 400, `Entry 2 (${B}): the part must be at least 0.01`, { position: 2, personId: B },
    split({ totalCents: 2, strategy: 'equal', entries: [{ personId: A }, { personId: B }, { personId: 'pessoa-c' }] })],
  ['parts above the amount', 'SPLIT_SUM_OVER_TOTAL', 400, 'The parts add up to more than the transaction amount', { total: 30, sum: 30.01 },
    split({ entries: [{ personId: A, amount: 10 }, { personId: B, amount: 20.01 }] })],
];

const moneyCases: Case[] = [
  ['an amount that is not a number', 'AMOUNT_NOT_A_NUMBER', 400, `Entry 1 (${A}) must be a number`, undefined,
    split({ entries: [{ personId: A, amount: Number.NaN }] })],
  ['an amount with 3 decimals', 'AMOUNT_TOO_MANY_DECIMALS', 400, `Entry 1 (${A}) must have at most 2 decimal places`, undefined,
    split({ entries: [{ personId: A, amount: 10.001 }] })],
  ['the default label', 'AMOUNT_NOT_A_NUMBER', 400, 'Amount must be a number', undefined, () => toCents(Number.POSITIVE_INFINITY)],
];

const LONG = 'n'.repeat(101);
const commonCases: Case[] = [
  ['a name of combining marks only', 'PERSON_NAME_NO_LETTERS', 400, 'The name must contain at least one letter or digit', undefined,
    () => assertKeyUsable('\u0301', true)],
  ['a name too long once normalized', 'PERSON_LABEL_TOO_LONG', 400, `"${LONG.slice(0, 40)}" is too long once normalized (limit 100 characters)`,
    { label: LONG.slice(0, 40), max: 100 }, () => assertKeyUsable(LONG, false)],
  ['a coded race on a unique key', 'SPLIT_CHANGED_MEANWHILE', 409, 'The shares of this transaction changed meanwhile; try again', undefined,
    () => conflictOnUnique({ code: 'SPLIT_CHANGED_MEANWHILE', message: 'The shares of this transaction changed meanwhile; try again' }, async () => {
      throw { code: 'P2002' };
    })],
  ['a coded race on a foreign key', 'SPLIT_CHANGED_MEANWHILE', 409, 'The shares of this transaction changed meanwhile; try again', undefined,
    () => conflictOnUnique({ code: 'SPLIT_CHANGED_MEANWHILE', message: 'The shares of this transaction changed meanwhile; try again' }, async () => {
      throw { code: 'P2003' };
    })],
];

const PAID_BY_OTHER = 'This expense was paid by another person: its split is kept by the app. Change who paid, or delete the expense';
const half = { direction: 'THEY_OWE_ME' as const, strategy: 'equal' as const, entries: [{ personId: A }] };
const lockedRow = (row: Record<string, unknown>) => {
  vi.mocked(fakePrisma.$queryRaw).mockImplementationOnce((async () => [{ amount: { toString: () => '100' }, type: 'EXPENSE', paid_by_person_id: null, ...row }]) as never);
};

const sharesCases: Case[] = [
  ['preview of a transfer', 'SPLIT_NOT_ALLOWED_FOR_TYPE', 400, 'Only income and expense transactions can be shared', undefined, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'TRANSFER', amount: 100 } as never);
    return previewTransactionShares(HH, TX, half, USER);
  }],
  ['saving on a row that became a transfer under the lock', 'SPLIT_NOT_ALLOWED_FOR_TYPE', 400, 'Only income and expense transactions can be shared', undefined, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'EXPENSE', amount: 100 });
    lockedRow({ type: 'TRANSFER' });
    return putTransactionShares(HH, TX, half, USER);
  }],
  ['an inactive person', 'SPLIT_PERSON_INACTIVE', 400, 'Pessoa Inativa is inactive: reactivate the person before sharing with them', { name: 'Pessoa Inativa' }, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'EXPENSE', amount: 100 });
    const gone = seedPerson({ householdId: HH, name: 'Pessoa Inativa', isActive: false });
    return previewTransactionShares(HH, TX, { ...half, entries: [{ personId: gone.id as string }] }, USER);
  }],
  ['preview of an expense paid by another person', 'SPLIT_PAID_BY_OTHER', 400, PAID_BY_OTHER, undefined, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'EXPENSE', amount: 100, paidByPersonId: A } as never);
    return previewTransactionShares(HH, TX, half, USER);
  }],
  ['saving on an expense paid by another person', 'SPLIT_PAID_BY_OTHER', 400, PAID_BY_OTHER, undefined, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'EXPENSE', amount: 100, paidByPersonId: A } as never);
    return putTransactionShares(HH, TX, half, USER);
  }],
  ['saving when the payer was set meanwhile', 'SPLIT_PAID_BY_OTHER', 400, PAID_BY_OTHER, undefined, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'EXPENSE', amount: 100 });
    lockedRow({ paid_by_person_id: B });
    return putTransactionShares(HH, TX, half, USER);
  }],
  ['saving when the shares changed meanwhile', 'SPLIT_CHANGED_MEANWHILE', 409, 'The shares of this transaction changed meanwhile; try again', undefined, () => {
    seedTransaction({ id: TX, householdId: HH, type: 'EXPENSE', amount: 100 });
    vi.mocked(fakePrisma.$transaction).mockImplementationOnce((async () => {
      throw { code: 'P2002' };
    }) as never);
    return putTransactionShares(HH, TX, half, USER);
  }],
  ['the split of a new income', 'SPLIT_NEW_ONLY_EXPENSE', 400, 'Only an expense can be split when it is created', undefined,
    () => checkNewTransactionSplit(fakePrisma as never, HH, { type: 'INCOME', amountCents: 1000 }, { strategy: 'equal', entries: [{ personId: A }] }, USER)],
  ['the split of a new expense above its amount', 'SPLIT_SUM_OVER_TOTAL', 400, 'The parts add up to more than the transaction amount', { total: 10, sum: 10.01 },
    () => checkNewTransactionSplit(fakePrisma as never, HH, { type: 'EXPENSE', amountCents: 1000 }, { strategy: 'exact', entries: [{ personId: A, amount: 10.01 }] }, USER)],
  ['an edit that turns the income of a received settlement into an expense', 'SETTLEMENT_LINK_KEEPS_INCOME', 400,
    'This transaction is linked to a settlement you received, so it must stay an income. Delete the settlement first.', undefined, () => {
      seedSettlement({ householdId: HH, personId: A, transactionId: TX, direction: 'RECEIVED', amount: 50 } as never);
      return assertUpdateKeepsShares(HH, TX, { type: 'INCOME' }, { type: 'EXPENSE' });
    }],
  ['an edit that turns the expense of a paid settlement into an income', 'SETTLEMENT_LINK_KEEPS_EXPENSE', 400,
    'This transaction is linked to a settlement you paid, so it must stay an expense. Delete the settlement first.', undefined, () => {
      seedSettlement({ householdId: HH, personId: A, transactionId: TX, direction: 'PAID', amount: 50 } as never);
      return assertUpdateKeepsShares(HH, TX, { type: 'EXPENSE' }, { type: 'INCOME' });
    }],
  ['an edit that turns a split expense into an income', 'SPLIT_EXPENSE_TO_INCOME', 400,
    'This transaction has shares, so it cannot become an income. Remove the shares first.', undefined, () => {
      seedShare({ householdId: HH, transactionId: TX, personId: A, amount: 40 });
      return assertUpdateKeepsShares(HH, TX, { type: 'EXPENSE' }, { type: 'INCOME' });
    }],
  ['an amount too small for the proportional parts', 'SPLIT_AMOUNT_TOO_SMALL', 400,
    'The new amount (0.02) is too small for the parts of this split (3 parts that people owe you, at least 0.01 each). Remove the shares first.',
    { amount: 0.02, parts: 3, direction: 'THEY_OWE_ME' }, () => {
      for (const personId of [A, B, 'pessoa-c']) seedShare({ householdId: HH, transactionId: TX, personId, amount: 10, strategy: 'equal' } as never);
      return assertUpdateKeepsShares(HH, TX, { type: 'EXPENSE', amount: 30 }, { amount: 0.02 });
    }],
  ['an amount below the shares', 'SPLIT_AMOUNT_BELOW_SHARES', 400,
    'The new amount (50.00) is lower than the shares of this transaction (70.00 that you owe people). Reduce the shares first.',
    { amount: 50, shares: 70, direction: 'I_OWE_THEM' }, () => {
      seedShare({ householdId: HH, transactionId: TX, personId: A, amount: 70, direction: 'I_OWE_THEM' });
      return assertUpdateKeepsShares(HH, TX, { type: 'EXPENSE', amount: 100 }, { amount: 50 });
    }],
];

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
  seedPerson({ id: A, householdId: HH, name: 'Ana Teste' });
  seedPerson({ id: B, householdId: HH, name: 'Bia Teste' });
});

describe('split refusals carry their own code (P49 ticket 07)', () => {
  it.each([...strategyCases, ...moneyCases, ...commonCases, ...sharesCases])('%s: %s', async (_label, code, status, message, params, run) => {
    const error = await refusal(run);
    expect(error.code).toBe(code);
    expect(error.statusCode).toBe(status);
    expect(error.message).toBe(message);
    expect(error.params).toEqual(params);
    expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
    const declared = (ERROR_CODES[code as keyof typeof ERROR_CODES] as { params?: readonly string[] } | undefined)?.params ?? [];
    expect([...declared].sort()).toEqual(Object.keys(params ?? {}).sort());
  });

  it('a race always carries its own code: a plain sentence no longer compiles (P49 ticket 16 removed the last one)', async () => {
    // @ts-expect-error a plain sentence is not a { code, message } of the catalog
    const plain = () => conflictOnUnique('That name is taken', async () => 1);
    expect(typeof plain).toBe('function');
    const error = await refusal(() => conflictOnUnique({ code: 'PAYROLL_DATE_TAKEN', message: 'There is already a salary starting that day' }, async () => {
      throw { code: 'P2002' };
    }));
    expect(error).toMatchObject({ code: 'PAYROLL_DATE_TAKEN', statusCode: 409, message: 'There is already a salary starting that day' });
  });
});
