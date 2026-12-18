import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakePrisma, resetStore, seedAccount, seedEmployment, seedPerson, seedSettlement, seedTransaction } from './__fixtures__/people-fake-db.js';

/**
 * P49 ticket 08: every refusal of the register of people (create, edit, "this is me", delete, the ledger), of a
 * settlement (record it, link a transaction, the category of the transaction it creates) and of the "Organizar divisões"
 * assistant carries its own code, with the same English sentence and the same status as before. The app translates by
 * the code, never by the sentence; the data inside the sentence also goes in `params`. One case per refusal point of
 * people.service.ts, settlements.service.ts and organize.service.ts (and the races they answer through
 * people.common.ts). The fake database of the people module; invented data only.
 */
vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/people-fake-db.js')).fakePrisma,
}));
vi.mock('../transactions/transactions.service.js', async () => {
  const { fakeServices: s } = await import('./__fixtures__/people-fake-db.js');
  return { createTransaction: s.createTransaction, deleteTransaction: s.deleteTransaction };
});

const { createPerson, deletePerson, ensureSelfPerson, getLedger, updatePerson } = await import('./people.service.js');
const { createSettlement } = await import('./settlements.service.js');
const { applyOrganize, previewOrganize } = await import('./organize.service.js');
const { MAX_PEOPLE_PER_HOUSEHOLD } = await import('./people.common.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'casa-teste';
const ME = 'usuario-eu';
const PARTNER = 'usuario-parceira';
const ACCOUNT = 'conta-teste';

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

type Case = [label: string, code: string, status: number, message: string, params: Record<string, string | number> | undefined, run: () => unknown];

const fillHousehold = () => {
  for (let i = 0; i < MAX_PEOPLE_PER_HOUSEHOLD; i++) seedPerson({ householdId: HH, name: `Pessoa ${i}` });
};
const raceOnce = (code: 'P2002' | 'P2003') =>
  vi.mocked(fakePrisma.$transaction).mockImplementationOnce((async () => {
    throw { code };
  }) as never);

const peopleCases: Case[] = [
  ['a new person with a name another person uses', 'PERSON_NAME_TAKEN', 409, '"Bia Teste" is already used by another person', { name: 'Bia Teste' }, () => {
    seedPerson({ householdId: HH, name: 'Bia Teste' });
    return createPerson({ householdId: HH, name: 'Ana Teste', aliases: ['Bia Teste'] });
  }],
  ['a rename to a name another person uses', 'PERSON_NAME_TAKEN', 409, '"Bia Teste" is already used by another person', { name: 'Bia Teste' }, () => {
    seedPerson({ householdId: HH, name: 'Bia Teste' });
    const ana = seedPerson({ householdId: HH, name: 'Ana Teste' });
    return updatePerson(HH, ana.id, { name: 'Bia Teste' });
  }],
  ['a new person losing the race for the name', 'PERSON_NAME_TAKEN_MEANWHILE', 409, 'That name or alias is already used by another person', undefined, () => {
    raceOnce('P2002');
    return createPerson({ householdId: HH, name: 'Ana Teste' });
  }],
  ['an edit losing the race for the name', 'PERSON_NAME_TAKEN_MEANWHILE', 409, 'That name or alias is already used by another person', undefined, () => {
    const ana = seedPerson({ householdId: HH, name: 'Ana Teste' });
    raceOnce('P2002');
    return updatePerson(HH, ana.id, { name: 'Ana Nova' });
  }],
  ['a new person in a full household', 'PERSON_LIMIT_REACHED', 400, `A household can have at most ${MAX_PEOPLE_PER_HOUSEHOLD} people`,
    { max: MAX_PEOPLE_PER_HOUSEHOLD }, () => {
      fillHousehold();
      return createPerson({ householdId: HH, name: 'Uma a mais' });
    }],
  ['"this is me" created in a full household', 'PERSON_LIMIT_REACHED', 400, `A household can have at most ${MAX_PEOPLE_PER_HOUSEHOLD} people`,
    { max: MAX_PEOPLE_PER_HOUSEHOLD }, () => {
      fillHousehold();
      return ensureSelfPerson(fakePrisma as never, HH, ME);
    }],
  ['"this is me" without a user', 'EMPLOYMENT_OWNER_REQUIRED', 400, 'Inform the owner of the employment', undefined,
    () => ensureSelfPerson(fakePrisma as never, HH, undefined)],
  ['"this is me" on a person linked to another user', 'PERSON_ALREADY_LINKED', 409, 'This person is linked to another user', undefined, () => {
    const hers = seedPerson({ householdId: HH, name: 'Parceira Teste', userId: PARTNER });
    return updatePerson(HH, hers.id, { isMe: true }, ME);
  }],
  ['deleting a person who owns an employment', 'PERSON_OWNS_EMPLOYMENT', 409,
    'This person owns an employment: move or delete it first (or deactivate the person)', undefined, () => {
      const owner = seedPerson({ householdId: HH, name: 'Dona Teste' });
      seedEmployment({ householdId: HH, personId: owner.id });
      return deletePerson(HH, owner.id);
    }],
  ['a ledger page with a cursor it never sent', 'PERSON_LEDGER_CURSOR_INVALID', 400, 'Invalid cursor', undefined, () => {
    const ana = seedPerson({ householdId: HH, name: 'Ana Teste' });
    return getLedger(HH, ana.id, { limit: 10, cursor: 'nao-e-cursor', order: 'desc' });
  }],
];

const settle = (over: Record<string, unknown>) => () => {
  const bia = seedPerson({ id: 'pessoa-bia', householdId: HH, name: 'Bia Teste' });
  seedAccount({ id: ACCOUNT, householdId: HH, balance: 1000 });
  return createSettlement(HH, bia.id, { householdId: HH, amount: 80, date: '2026-10-05', direction: 'RECEIVED', ...over } as never);
};

const settlementCases: Case[] = [
  ['a custom category that does not exist', 'CATEGORY_UNAVAILABLE', 400, 'Custom category not found for expense transactions in this household', undefined,
    settle({ direction: 'PAID', createTransaction: { accountId: ACCOUNT, categoryName: 'CUSTOM:nao-existe' } })],
  ['an expense category for a received settlement', 'SETTLEMENT_CATEGORY_WRONG_TYPE', 400, 'Category FOOD is not an income category', undefined,
    settle({ createTransaction: { accountId: ACCOUNT, categoryName: 'FOOD' } })],
  ['an amount of zero', 'SETTLEMENT_AMOUNT_INVALID', 400, 'Amount must be at least 0.01', undefined, settle({ amount: 0 })],
  ['linking an expense another person paid', 'SETTLEMENT_LINK_PAID_BY_OTHER', 400, 'That expense was paid by another person: it cannot be linked to a settlement', undefined,
    () => {
      seedTransaction({ id: 'tx-paga', householdId: HH, type: 'EXPENSE', amount: 80, paidByPersonId: 'pessoa-bia' } as never);
      return settle({ direction: 'PAID', transactionId: 'tx-paga' })();
    }],
  ['a received settlement linking an expense', 'SETTLEMENT_LINK_NEEDS_INCOME', 400, 'A received settlement links an income transaction', undefined, () => {
    seedTransaction({ id: 'tx-despesa', householdId: HH, type: 'EXPENSE', amount: 80 });
    return settle({ transactionId: 'tx-despesa' })();
  }],
  ['a paid settlement linking an income', 'SETTLEMENT_LINK_NEEDS_EXPENSE', 400, 'A paid settlement links an expense transaction', undefined, () => {
    seedTransaction({ id: 'tx-receita', householdId: HH, type: 'INCOME', amount: 80 });
    return settle({ direction: 'PAID', transactionId: 'tx-receita' })();
  }],
  ['linking a transaction another settlement uses', 'SETTLEMENT_LINK_TAKEN', 409, 'That transaction is already linked to a settlement', undefined, () => {
    seedTransaction({ id: 'tx-receita', householdId: HH, type: 'INCOME', amount: 80 });
    seedSettlement({ householdId: HH, personId: 'pessoa-outra', transactionId: 'tx-receita', direction: 'RECEIVED', amount: 80 } as never);
    return settle({ transactionId: 'tx-receita' })();
  }],
  ['losing the race for the transaction', 'SETTLEMENT_LINK_TAKEN', 409, 'That transaction is already linked to a settlement', undefined, () => {
    seedTransaction({ id: 'tx-receita', householdId: HH, type: 'INCOME', amount: 80 });
    vi.mocked(fakePrisma.settlement.create).mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    return settle({ transactionId: 'tx-receita' })();
  }],
  ['the person deleted while saving', 'SETTLEMENT_PERSON_REMOVED', 409, 'The person was removed meanwhile; try again', undefined, () => {
    vi.mocked(fakePrisma.settlement.create).mockRejectedValueOnce(Object.assign(new Error('fk'), { code: 'P2003' }));
    return settle({})();
  }],
];

const apply = (over: Record<string, unknown>) => applyOrganize({ householdId: HH, people: [], proposalIds: [], settlementIds: [], manual: [], ...over } as never);
const line = (over: Record<string, unknown> = {}) => ({ transactionId: 'tx-jantar', personId: 'pessoa-bia', direction: 'THEY_OWE_ME', amount: 30, ...over });
const withDinner = (run: () => unknown) => () => {
  seedTransaction({ id: 'tx-jantar', householdId: HH, type: 'EXPENSE', amount: 100 });
  seedPerson({ id: 'pessoa-bia', householdId: HH, name: 'Bia Teste' });
  return run();
};

const organizeCases: Case[] = [
  ['a period that ends before it starts', 'ORGANIZE_DATE_RANGE_INVALID', 400, 'startDate must not be after endDate', undefined,
    () => previewOrganize({ householdId: HH, startDate: '2026-11-01', endDate: '2026-10-01' })],
  ['an alias another person uses', 'PERSON_NAME_TAKEN', 409, '"Bia Teste" is already used by another person', { name: 'Bia Teste' }, () => {
    seedPerson({ householdId: HH, name: 'Bia Teste' });
    const caio = seedPerson({ householdId: HH, name: 'Caio Teste' });
    return apply({ people: [{ name: 'Caio Teste', aliases: ['Bia Teste'], existingId: caio.id }] });
  }],
  ['a new person in a full household', 'PERSON_LIMIT_REACHED', 400, `A household can have at most ${MAX_PEOPLE_PER_HOUSEHOLD} people`,
    { max: MAX_PEOPLE_PER_HOUSEHOLD }, () => {
      fillHousehold();
      return apply({ people: [{ name: 'Uma a mais' }] });
    }],
  ['a manual line for a transaction of no one', 'ORGANIZE_LINE_TRANSACTION_UNAVAILABLE', 400, 'Manual line 2: transaction not found in this household', { position: 2 },
    withDinner(() => apply({ manual: [line(), line({ transactionId: 'tx-sumiu' })] }))],
  ['a manual line for a transfer', 'ORGANIZE_LINE_NOT_SPLITTABLE', 400, 'Manual line 1: only income and expense transactions can be shared', { position: 1 }, () => {
    seedTransaction({ id: 'tx-transf', householdId: HH, type: 'TRANSFER', amount: 100 });
    seedPerson({ id: 'pessoa-bia', householdId: HH, name: 'Bia Teste' });
    return apply({ manual: [line({ transactionId: 'tx-transf' })] });
  }],
  ['a manual line for a person of no one', 'ORGANIZE_LINE_PERSON_UNAVAILABLE', 400, 'Manual line 1: person not found in this household', { position: 1 },
    withDinner(() => apply({ manual: [line({ personId: undefined, personName: 'Ninguem Teste' })] }))],
  ['a manual line for an inactive person', 'ORGANIZE_LINE_PERSON_INACTIVE', 400, 'Manual line 1: Dora Teste is inactive', { position: 1, name: 'Dora Teste' },
    withDinner(() => {
      seedPerson({ id: 'pessoa-dora', householdId: HH, name: 'Dora Teste', isActive: false });
      return apply({ manual: [line({ personId: 'pessoa-dora' })] });
    })],
  ['a manual line of zero', 'ORGANIZE_LINE_AMOUNT_INVALID', 400, 'Manual line 1: amount must be at least 0.01', { position: 1 },
    withDinner(() => apply({ manual: [line({ amount: 0 })] }))],
  ['a manual line the selected proposal already covers', 'ORGANIZE_LINE_COVERED_BY_PROPOSAL', 400,
    'Manual line 1: the selected proposal for this transaction, person and direction already covers it; unselect the proposal to adjust the amount by hand',
    { position: 1 }, async () => {
      seedPerson({ id: 'pessoa-bia', householdId: HH, name: 'Bia Teste' });
      seedTransaction({ id: 'tx-nota', householdId: HH, type: 'EXPENSE', amount: 100, description: 'Compra', date: '2026-10-01', notes: '*Dividir com Bia Teste' } as never);
      const preview = await previewOrganize({ householdId: HH });
      return apply({ proposalIds: preview.proposals.map((p) => p.id), manual: [line({ transactionId: 'tx-nota', amount: 5 })] });
    }],
  ['the same person and direction twice', 'ORGANIZE_LINE_REPEATED', 400, 'Manual line 2: the same person and direction appear twice for this transaction', { position: 2 },
    withDinner(() => apply({ manual: [line(), line({ amount: 5 })] }))],
  ['manual lines above the amount', 'ORGANIZE_LINE_OVER_TOTAL', 400, 'Manual line 1: the parts of this transaction would add up to more than its amount', { position: 1 },
    withDinner(() => apply({ manual: [line({ amount: 100.01 })] }))],
];

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

describe('refusals of people, settlements and the organize assistant carry their own code (P49 ticket 08)', () => {
  it.each([...peopleCases, ...settlementCases, ...organizeCases])('%s: %s', async (_label, code, status, message, params, run) => {
    const error = await refusal(run);
    expect(error.code).toBe(code);
    expect(error.statusCode).toBe(status);
    expect(error.message).toBe(message);
    expect(error.params).toEqual(params);
    expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
    const declared = (ERROR_CODES[code as keyof typeof ERROR_CODES] as { params?: readonly string[] } | undefined)?.params ?? [];
    expect([...declared].sort()).toEqual(Object.keys(params ?? {}).sort());
  });
});
