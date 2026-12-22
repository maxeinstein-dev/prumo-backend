import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  fakePrisma,
  fakeServices,
  resetStore,
  rowsOf,
  seedAccount,
  seedCategory,
  seedPerson,
  seedSettlement,
  seedEmployment,
  seedDefaultShareRule,
  seedShare,
  seedTransaction,
} from './__fixtures__/people-fake-db.js';
import { createPerson, deletePerson, getLedger, listBalances, listMonths, listPeople, updatePerson } from './people.service.js';
import { aliasList, createSettlementSchema, type PutSharesInput } from './people.schema.js';
import { createSettlement, deleteSettlement, listSettlements, updateSettlement } from './settlements.service.js';
import { getTransactionShares, previewTransactionShares, putTransactionShares } from './shares.service.js';

vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/people-fake-db.js')).fakePrisma,
}));
vi.mock('../transactions/transactions.service.js', async () => {
  const { fakeServices: s } = await import('./__fixtures__/people-fake-db.js');
  return { createTransaction: s.createTransaction, deleteTransaction: s.deleteTransaction };
});

// Invented data only: names, amounts and ids below are fictitious.

const HH = 'hh-1';
const OTHER = 'hh-2';

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

function error(statusCode: number, message?: string | RegExp) {
  return expect.objectContaining({
    statusCode,
    ...(message ? { message: typeof message === 'string' ? expect.stringContaining(message) : expect.stringMatching(message) } : {}),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------------------------------

describe('people: create, list, update, delete', () => {
  it('creates a person with aliases and lists it', async () => {
    const created = await createPerson({ householdId: HH, name: 'Bia Arvoredo', aliases: ['Biazinha', 'B.'] });

    expect(created).toEqual({
      id: expect.any(String),
      householdId: HH,
      name: 'Bia Arvoredo',
      aliases: ['Biazinha', 'B.'],
      userId: null,
      isActive: true,
      isMe: false,
    });
    expect(await listPeople(HH)).toEqual([created]);
  });

  it('drops an alias that repeats the name or another alias under normalization', async () => {
    const created = await createPerson({ householdId: HH, name: 'Ana', aliases: ['ANA', ' Aninha ', 'aninha', 'Ánia'] });
    expect(created.aliases).toEqual(['Aninha', 'Ánia']);
  });

  it('lists active people by name, and inactive ones only when asked', async () => {
    await createPerson({ householdId: HH, name: 'Zeca' });
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const caio = await createPerson({ householdId: HH, name: 'Caio' });
    await updatePerson(HH, caio.id, { isActive: false });

    expect((await listPeople(HH)).map((p) => p.name)).toEqual(['Bia', 'Zeca']);
    expect((await listPeople(HH, true)).map((p) => p.name)).toEqual(['Bia', 'Caio', 'Zeca']);
    expect(bia.isActive).toBe(true);
  });

  it('keeps households apart: another household lists none and can reuse a name', async () => {
    await createPerson({ householdId: HH, name: 'Bia' });
    expect(await listPeople(OTHER)).toEqual([]);
    await expect(createPerson({ householdId: OTHER, name: 'Bia' })).resolves.toMatchObject({ name: 'Bia' });
  });

  it('answers 409 for a name or alias already used, whatever the case or accents', async () => {
    await createPerson({ householdId: HH, name: 'João Lima', aliases: ['Jota'] });

    await expect(createPerson({ householdId: HH, name: 'joao lima' })).rejects.toEqual(error(409, 'João Lima'));
    await expect(createPerson({ householdId: HH, name: 'Outro', aliases: ['JOTA'] })).rejects.toEqual(error(409, 'Jota'));
    await expect(createPerson({ householdId: HH, name: 'Jota' })).rejects.toEqual(error(409));
    // nothing was left half created
    expect((await listPeople(HH)).map((p) => p.name)).toEqual(['João Lima']);
    expect(rowsOf('person')).toHaveLength(1);
  });

  it('answers 409 when the unique key is lost in a race (P2002)', async () => {
    fakePrisma.personAlias.createMany.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(createPerson({ householdId: HH, name: 'Bia' })).rejects.toEqual(error(409));
    expect(rowsOf('person')).toHaveLength(0);
  });

  it('renames, replaces the aliases and keeps the rest', async () => {
    const person = await createPerson({ householdId: HH, name: 'Bia', aliases: ['Biazinha'] });

    const renamed = await updatePerson(HH, person.id, { name: 'Beatriz' });
    // the old name keeps answering
    expect(renamed).toMatchObject({ name: 'Beatriz', aliases: ['Biazinha', 'Bia'] });

    const replaced = await updatePerson(HH, person.id, { aliases: ['Bê'] });
    expect(replaced).toMatchObject({ name: 'Beatriz', aliases: ['Bê'] });

    // the replaced aliases are free again
    await expect(createPerson({ householdId: HH, name: 'Biazinha' })).resolves.toMatchObject({ name: 'Biazinha' });
    await expect(createPerson({ householdId: HH, name: 'Bê' })).rejects.toEqual(error(409));
  });

  it('lets a person keep its own name and aliases on update, but not take another person\'s', async () => {
    const ana = await createPerson({ householdId: HH, name: 'Ana', aliases: ['Aninha'] });
    await createPerson({ householdId: HH, name: 'Bia', aliases: ['Biazinha'] });

    await expect(updatePerson(HH, ana.id, { name: 'Ana', aliases: ['Aninha', 'Ana Paula'] })).resolves.toMatchObject({ aliases: ['Aninha', 'Ana Paula'] });
    await expect(updatePerson(HH, ana.id, { aliases: ['biazinha'] })).rejects.toEqual(error(409));
    await expect(updatePerson(HH, ana.id, { name: 'BIA' })).rejects.toEqual(error(409));
    // a failed update changes nothing
    expect((await listPeople(HH)).find((p) => p.id === ana.id)).toMatchObject({ name: 'Ana', aliases: ['Aninha', 'Ana Paula'] });
  });

  it('deactivates and reactivates', async () => {
    const person = await createPerson({ householdId: HH, name: 'Bia' });
    expect(await updatePerson(HH, person.id, { isActive: false })).toMatchObject({ isActive: false });
    expect(await updatePerson(HH, person.id, { isActive: true })).toMatchObject({ isActive: true });
  });

  it('does not read or change a person of another household (404)', async () => {
    const person = await createPerson({ householdId: HH, name: 'Bia' });
    await expect(updatePerson(OTHER, person.id, { name: 'X' })).rejects.toEqual(error(404));
    await expect(deletePerson(OTHER, person.id)).rejects.toEqual(error(404));
    expect(rowsOf('person')).toHaveLength(1);
  });

  it('deletes a person without data', async () => {
    const person = await createPerson({ householdId: HH, name: 'Bia', aliases: ['B'] });
    expect(await deletePerson(HH, person.id)).toEqual({ deleted: true });
    expect(rowsOf('person')).toHaveLength(0);
    expect(rowsOf('personAlias')).toHaveLength(0);
  });

  it('refuses to delete a person who owns an employment (409), and still allows deactivating them', async () => {
    const owner = await createPerson({ householdId: HH, name: 'Bia' });
    seedEmployment({ householdId: HH, personId: owner.id });

    await expect(deletePerson(HH, owner.id)).rejects.toEqual(error(409, 'employment'));
    expect(rowsOf('person')).toHaveLength(1);
    expect(await updatePerson(HH, owner.id, { isActive: false })).toMatchObject({ isActive: false });

    // An employment of somebody else does not block this person
    const free = await createPerson({ householdId: HH, name: 'Caio' });
    expect(await deletePerson(HH, free.id)).toEqual({ deleted: true });
  });

  it('only deactivates a person that has shares or settlements', async () => {
    const withShare = await createPerson({ householdId: HH, name: 'Bia' });
    const withSettlement = await createPerson({ householdId: HH, name: 'Caio' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    seedShare({ householdId: HH, transactionId: tx.id, personId: withShare.id, amount: 50 });
    seedSettlement({ householdId: HH, personId: withSettlement.id, amount: 10 });

    expect(await deletePerson(HH, withShare.id)).toEqual({ deleted: false, person: expect.objectContaining({ id: withShare.id, isActive: false }) });
    expect(await deletePerson(HH, withSettlement.id)).toMatchObject({ deleted: false });
    expect(rowsOf('person')).toHaveLength(2);
    expect(rowsOf('transactionShare')).toHaveLength(1);
    expect(rowsOf('settlement')).toHaveLength(1);
  });

  it('only deactivates a person who is in the default split of a recurrence (the rule is not cascaded away) (P19)', async () => {
    const mae = await createPerson({ householdId: HH, name: 'Mae Teste' });
    seedDefaultShareRule({ householdId: HH, recurringTransactionId: 'rec-1', personId: mae.id, percent: 100 });

    expect(await deletePerson(HH, mae.id)).toEqual({ deleted: false, person: expect.objectContaining({ id: mae.id, isActive: false }) });
    expect(rowsOf('person')).toHaveLength(1);
    expect(rowsOf('recurringTransactionShare')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Shares of a transaction
// ---------------------------------------------------------------------------------------------------------------

describe('transaction shares', () => {
  async function setup() {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const caio = await createPerson({ householdId: HH, name: 'Caio' });
    const tx = seedTransaction({ householdId: HH, amount: 100, description: 'Jantar', date: '2026-10-03' });
    return { bia, caio, tx };
  }

  it('stores an exact split and reports my part', async () => {
    const { bia, caio, tx } = await setup();

    const result = await putTransactionShares(HH, tx.id, {
      direction: 'THEY_OWE_ME',
      strategy: 'exact',
      entries: [{ personId: bia.id, amount: 30.5, note: 'entrada' }, { personId: caio.id, amount: 20 }],
    });

    expect(result).toMatchObject({ transactionId: tx.id, transactionAmount: 100, myPart: 49.5 });
    expect(result.shares).toEqual([
      { id: expect.any(String), transactionId: tx.id, personId: bia.id, personName: 'Bia', direction: 'THEY_OWE_ME', amount: 30.5, note: 'entrada', source: 'manual' },
      { id: expect.any(String), transactionId: tx.id, personId: caio.id, personName: 'Caio', direction: 'THEY_OWE_ME', amount: 20, note: null, source: 'manual' },
    ]);
    expect(await getTransactionShares(HH, tx.id)).toEqual(result);
  });

  describe('the later installments of the same purchase (nextInstallments)', () => {
    function series() {
      const parcel = (n: number, date: string, amount: number) =>
        seedTransaction({ householdId: HH, amount, description: `Loja Ficticia ${n}/4`, date, installmentId: 'inst-1', installmentNumber: n, totalInstallments: 4 } as never);
      return [parcel(1, '2026-10-05', 40.03), parcel(2, '2026-11-05', 40.01), parcel(3, '2026-12-05', 40.01), parcel(4, '2027-01-05', 40.01)];
    }

    it('applies the split to this installment and every later one, each by its own amount; earlier ones stay', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const [first, second, third, fourth] = series();
      const other = seedTransaction({ householdId: HH, amount: 40.01, description: 'Outra compra', date: '2026-12-05' });

      const result = await putTransactionShares(HH, second!.id, { direction: 'THEY_OWE_ME', strategy: 'percent', entries: [{ personId: bia.id, percent: 100 }], nextInstallments: true });

      expect(result.installmentsUpdated).toBe(2);
      const theirs = (id: string) => rowsOf('transactionShare').filter((r) => r.transactionId === id).map((r) => Number(r.amount));
      expect(theirs(second!.id)).toEqual([40.01]);
      expect(theirs(third!.id)).toEqual([40.01]);
      expect(theirs(fourth!.id)).toEqual([40.01]);
      expect(theirs(first!.id)).toEqual([]);
      expect(theirs(other.id)).toEqual([]);
    });

    it('an exact split goes to the later installments in the same proportion (their amounts may differ by a cent)', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const [first, second] = series();

      await putTransactionShares(HH, first!.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 40.03 }], nextInstallments: true });

      const theirs = (id: string) => rowsOf('transactionShare').filter((r) => r.transactionId === id).map((r) => Number(r.amount));
      expect(theirs(first!.id)).toEqual([40.03]);
      expect(theirs(second!.id)).toEqual([40.01]);
    });

    it('no entries removes the split from the later installments too; without the flag only this one changes', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const [, second, third] = series();
      await putTransactionShares(HH, second!.id, { direction: 'THEY_OWE_ME', strategy: 'percent', entries: [{ personId: bia.id, percent: 100 }], nextInstallments: true });

      const single = await putTransactionShares(HH, third!.id, { direction: 'THEY_OWE_ME', strategy: 'percent', entries: [] });
      expect(single.installmentsUpdated).toBeUndefined();
      expect(rowsOf('transactionShare').filter((r) => r.personId === bia.id)).toHaveLength(2);

      await putTransactionShares(HH, second!.id, { direction: 'THEY_OWE_ME', strategy: 'percent', entries: [], nextInstallments: true });
      expect(rowsOf('transactionShare').filter((r) => r.personId === bia.id)).toHaveLength(0);
    });
  });

  it('computes percent, shares and equal splits on the server, remainder to the first person', async () => {
    const { bia, caio, tx } = await setup();
    const entries = [{ personId: bia.id }, { personId: caio.id }];

    const equal = await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries });
    expect(equal.shares.map((s) => s.amount)).toEqual([33.34, 33.33]);
    expect(equal.myPart).toBe(33.33);

    const percent = await putTransactionShares(HH, tx.id, {
      direction: 'THEY_OWE_ME',
      strategy: 'percent',
      entries: [{ personId: bia.id, percent: 25 }, { personId: caio.id, percent: 10 }],
    });
    expect(percent.shares.map((s) => s.amount)).toEqual([25, 10]);
    expect(percent.myPart).toBe(65);

    const cotas = await putTransactionShares(HH, tx.id, {
      direction: 'THEY_OWE_ME',
      strategy: 'shares',
      myShares: 2,
      entries: [{ personId: bia.id, shares: 1 }, { personId: caio.id, shares: 2 }],
    });
    expect(cotas.shares.map((s) => s.amount)).toEqual([20, 40]);
    expect(cotas.myPart).toBe(40);
  });

  it('replaces only the shares of the same direction', async () => {
    const { bia, caio, tx } = await setup();
    await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 40 }] });
    await putTransactionShares(HH, tx.id, { direction: 'I_OWE_THEM', strategy: 'exact', entries: [{ personId: caio.id, amount: 10 }] });

    const replaced = await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 25 }] });

    expect(replaced.shares.map((s) => [s.personName, s.direction, s.amount])).toEqual([
      ['Caio', 'I_OWE_THEM', 10],
      ['Bia', 'THEY_OWE_ME', 25],
    ]);
    // my part only counts what they owe me
    expect(replaced.myPart).toBe(75);
  });

  it('removes the shares of a direction with an empty list, and only that direction', async () => {
    const { bia, caio, tx } = await setup();
    await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 40 }] });
    await putTransactionShares(HH, tx.id, { direction: 'I_OWE_THEM', strategy: 'exact', entries: [{ personId: caio.id, amount: 10 }] });

    const result = await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [] });

    expect(result.shares.map((s) => s.direction)).toEqual(['I_OWE_THEM']);
    expect(result.myPart).toBe(100);
  });

  it('the preview and the stored shares report the same my part, in both directions', async () => {
    const { bia, caio, tx } = await setup();
    await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 40 }] });

    // What I owe them does not reduce my part: previewing it leaves 100 - 40 = 60, as the save does
    const owe: PutSharesInput = { direction: 'I_OWE_THEM', strategy: 'exact', entries: [{ personId: caio.id, amount: 10 }] };
    expect((await previewTransactionShares(HH, tx.id, owe)).myPart).toBe(60);
    expect((await putTransactionShares(HH, tx.id, owe)).myPart).toBe(60);
    expect((await getTransactionShares(HH, tx.id)).myPart).toBe(60);

    // The same direction replaces what they owe me: the preview counts the new parts, not the stored ones
    const theirs: PutSharesInput = { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 25 }] };
    expect((await previewTransactionShares(HH, tx.id, theirs)).myPart).toBe(75);
    expect((await putTransactionShares(HH, tx.id, theirs)).myPart).toBe(75);
    // and an empty list in the other direction changes nothing about it
    expect((await previewTransactionShares(HH, tx.id, { direction: 'I_OWE_THEM', strategy: 'exact', entries: [] })).myPart).toBe(75);
  });

  it('previews without writing anything', async () => {
    const { bia, tx } = await setup();
    const preview = await previewTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] });

    expect(preview).toEqual({ shares: [{ personId: bia.id, amount: 50 }], myPart: 50 });
    expect(rowsOf('transactionShare')).toHaveLength(0);
    expect(fakePrisma.transactionShare.createMany).not.toHaveBeenCalled();
  });

  it('rejects parts above the transaction amount and leaves the previous shares untouched', async () => {
    const { bia, caio, tx } = await setup();
    await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 40 }] });

    await expect(
      putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 60 }, { personId: caio.id, amount: 40.01 }] }),
    ).rejects.toEqual(error(400, /more than the transaction amount/));
    expect((await getTransactionShares(HH, tx.id)).shares.map((s) => s.amount)).toEqual([40]);
  });

  it('rejects a person twice, and transfers/allocations', async () => {
    const { bia, tx } = await setup();
    await expect(
      putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }, { personId: bia.id }] }),
    ).rejects.toEqual(error(400, /more than once/));

    const transfer = seedTransaction({ householdId: HH, amount: 10, type: 'TRANSFER' });
    await expect(putTransactionShares(HH, transfer.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] })).rejects.toEqual(
      error(400, /income and expense/),
    );
  });

  it('rejects an inactive person and a person or transaction of another household', async () => {
    const { bia, tx } = await setup();
    const stranger = await createPerson({ householdId: OTHER, name: 'Estranha' });
    const foreignTx = seedTransaction({ householdId: OTHER, amount: 50 });
    const inactive = await createPerson({ householdId: HH, name: 'Dora' });
    await updatePerson(HH, inactive.id, { isActive: false });

    await expect(putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: stranger.id }] })).rejects.toEqual(error(404));
    await expect(putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: inactive.id }] })).rejects.toEqual(error(400, /inactive/));
    await expect(putTransactionShares(HH, foreignTx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] })).rejects.toEqual(error(404));
    await expect(getTransactionShares(HH, foreignTx.id)).rejects.toEqual(error(404));
    await expect(previewTransactionShares(HH, foreignTx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [] })).rejects.toEqual(error(404));
    expect(rowsOf('transactionShare')).toHaveLength(0);
  });

  it('answers 409 when a concurrent write wins the unique key', async () => {
    const { bia, tx } = await setup();
    fakePrisma.transactionShare.createMany.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(
      putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] }),
    ).rejects.toEqual(error(409));
  });

  it('a shared income works the same way (the other side of a refund)', async () => {
    const { bia } = await setup();
    const income = seedTransaction({ householdId: HH, amount: 200, type: 'INCOME' });
    const result = await putTransactionShares(HH, income.id, { direction: 'I_OWE_THEM', strategy: 'percent', entries: [{ personId: bia.id, percent: 50 }] });
    expect(result.shares[0]).toMatchObject({ amount: 100, direction: 'I_OWE_THEM' });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Settlements
// ---------------------------------------------------------------------------------------------------------------

describe('settlements', () => {
  async function setup() {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    seedAccount({ id: 'acc-1', householdId: HH, balance: 1000 });
    return { bia };
  }
  const base = { householdId: HH, amount: 80, date: '2026-10-05' } as const;

  it('records only the settlement when no transaction is given', async () => {
    const { bia } = await setup();
    const settlement = await createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', note: 'pix' });

    expect(settlement).toEqual({ id: expect.any(String), personId: bia.id, direction: 'RECEIVED', amount: 80, date: '2026-10-05', competenceMonth: null, transactionId: null, transactionOrigin: null, note: 'pix' });
    expect(fakeServices.createTransaction).not.toHaveBeenCalled();
    expect(rowsOf('transaction')).toHaveLength(0);
  });

  it('creates the income on the account when I receive, and the balance follows', async () => {
    const { bia } = await setup();
    const settlement = await createSettlement(HH, bia.id, {
      ...base,
      direction: 'RECEIVED',
      createTransaction: { accountId: 'acc-1' },
    });

    expect(fakeServices.createTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ householdId: HH, accountId: 'acc-1', type: 'INCOME', categoryName: 'OTHER_INCOME', amount: 80, paid: true, description: 'Acerto recebido de Bia' }),
    );
    expect(settlement.transactionId).toEqual(expect.any(String));
    expect(rowsOf('account')[0]!.balance).toBe(1080);
    expect(rowsOf('transaction')).toHaveLength(1);
  });

  it('creates the expense on the account when I pay, with a custom description and category', async () => {
    const { bia } = await setup();
    seedCategory({ id: 'cat-1', householdId: HH, name: 'Rateios', type: 'EXPENSE' });
    const settlement = await createSettlement(HH, bia.id, {
      ...base,
      direction: 'PAID',
      createTransaction: { accountId: 'acc-1', description: 'Pix para Bia', categoryName: 'CUSTOM:cat-1' },
    });

    expect(fakeServices.createTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'EXPENSE', categoryName: 'CUSTOM:cat-1', description: 'Pix para Bia' }),
    );
    expect(settlement.transactionId).not.toBeNull();
    expect(rowsOf('account')[0]!.balance).toBe(920);
  });

  it('rejects a category that does not fit the direction or does not exist', async () => {
    const { bia } = await setup();
    await expect(
      createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', createTransaction: { accountId: 'acc-1', categoryName: 'FOOD' } }),
    ).rejects.toEqual(error(400, /not an income category/));
    await expect(
      createSettlement(HH, bia.id, { ...base, direction: 'PAID', createTransaction: { accountId: 'acc-1', categoryName: 'CUSTOM:nope' } }),
    ).rejects.toEqual(error(400, /Custom category/));
    expect(rowsOf('transaction')).toHaveLength(0);
    expect(rowsOf('account')[0]!.balance).toBe(1000);
  });

  it('does not touch the balance or leave a settlement when the account is not usable', async () => {
    const { bia } = await setup();
    await expect(
      createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', createTransaction: { accountId: 'acc-elsewhere' } }),
    ).rejects.toEqual(error(404));
    expect(rowsOf('settlement')).toHaveLength(0);
    expect(rowsOf('account')[0]!.balance).toBe(1000);
  });

  it('removes the transaction it created (and its balance effect) when the settlement cannot be saved', async () => {
    const { bia } = await setup();
    fakePrisma.settlement.create.mockRejectedValueOnce(new Error('database went away'));

    await expect(
      createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', createTransaction: { accountId: 'acc-1' } }),
    ).rejects.toThrow('database went away');

    expect(fakeServices.deleteTransaction).toHaveBeenCalledTimes(1);
    expect(rowsOf('transaction')).toHaveLength(0);
    expect(rowsOf('account')[0]!.balance).toBe(1000);
  });

  it('links an existing income (RECEIVED) or expense (PAID), once', async () => {
    const { bia } = await setup();
    const income = seedTransaction({ householdId: HH, type: 'INCOME', amount: 80, description: 'Bia' });
    const expense = seedTransaction({ householdId: HH, type: 'EXPENSE', amount: 80 });

    const received = await createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', transactionId: income.id });
    expect(received.transactionId).toBe(income.id);
    const paid = await createSettlement(HH, bia.id, { ...base, direction: 'PAID', transactionId: expense.id });
    expect(paid.transactionId).toBe(expense.id);
    expect(fakeServices.createTransaction).not.toHaveBeenCalled();

    await expect(createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', transactionId: income.id })).rejects.toEqual(error(409, /already linked/));
  });

  it('answers 409 when a concurrent settlement links the same transaction first', async () => {
    const { bia } = await setup();
    const income = seedTransaction({ householdId: HH, type: 'INCOME', amount: 80 });
    fakePrisma.settlement.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', transactionId: income.id })).rejects.toEqual(error(409));
  });

  it('links under the row lock of the transaction, and checks the type it finds there', async () => {
    const { bia } = await setup();
    const income = seedTransaction({ householdId: HH, type: 'INCOME', amount: 80 });
    // An update changed the type after the first read and before the lock was granted
    fakePrisma.$queryRaw.mockImplementationOnce(async () => {
      rowsOf('transaction').find((t) => t.id === income.id)!.type = 'EXPENSE';
      return [{ type: 'EXPENSE', paid_by_person_id: null }] as never;
    });

    await expect(createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', transactionId: income.id })).rejects.toEqual(error(400, /income transaction/));
    expect(rowsOf('settlement')).toHaveLength(0);

    const sql = (fakePrisma.$queryRaw.mock.calls[0]![0] as unknown as string[]).join('?');
    expect(sql).toMatch(/FROM transactions WHERE id = \?::uuid AND household_id = \?::uuid FOR UPDATE/);
    // taken inside the database transaction that writes the settlement
    const orders = fakePrisma.$transaction.mock.invocationCallOrder;
    expect(orders[orders.length - 1]!).toBeLessThan(fakePrisma.$queryRaw.mock.invocationCallOrder[0]!);
  });

  it('rejects a linked transaction of the wrong type or of another household', async () => {
    const { bia } = await setup();
    const expense = seedTransaction({ householdId: HH, type: 'EXPENSE', amount: 80 });
    const foreign = seedTransaction({ householdId: OTHER, type: 'INCOME', amount: 80 });

    await expect(createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', transactionId: expense.id })).rejects.toEqual(error(400, /income transaction/));
    await expect(createSettlement(HH, bia.id, { ...base, direction: 'PAID', transactionId: seedTransaction({ householdId: HH, type: 'INCOME', amount: 5 }).id })).rejects.toEqual(error(400, /expense transaction/));
    await expect(createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', transactionId: foreign.id })).rejects.toEqual(error(404));
    expect(rowsOf('settlement')).toHaveLength(0);
  });

  it('rejects a person of another household', async () => {
    const stranger = await createPerson({ householdId: OTHER, name: 'Estranha' });
    await expect(createSettlement(HH, stranger.id, { ...base, direction: 'RECEIVED' })).rejects.toEqual(error(404));
    await expect(listSettlements(HH, stranger.id)).rejects.toEqual(error(404));
  });

  it('rejects an amount with sub-cent precision', async () => {
    const { bia } = await setup();
    await expect(createSettlement(HH, bia.id, { ...base, amount: 10.005, direction: 'RECEIVED' })).rejects.toEqual(error(400, /2 decimal/));
  });

  it('refuses both a linked and a created transaction at the schema level', () => {
    const parsed = createSettlementSchema.safeParse({
      householdId: '11111111-1111-4111-8111-111111111111',
      direction: 'RECEIVED',
      amount: 10,
      date: '2026-10-05',
      transactionId: '22222222-2222-4222-8222-222222222222',
      createTransaction: { accountId: '33333333-3333-4333-8333-333333333333' },
    });
    expect(parsed.success).toBe(false);
  });

  it('deletes the settlement and keeps the transaction (and the account balance)', async () => {
    const { bia } = await setup();
    const settlement = await createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', createTransaction: { accountId: 'acc-1' } });

    await deleteSettlement(HH, settlement.id);

    expect(rowsOf('settlement')).toHaveLength(0);
    expect(rowsOf('transaction')).toHaveLength(1);
    expect(fakeServices.deleteTransaction).not.toHaveBeenCalled();
    expect(rowsOf('account')[0]!.balance).toBe(1080);
    await expect(deleteSettlement(HH, settlement.id)).rejects.toEqual(error(404));
  });

  it('does not delete a settlement of another household', async () => {
    const stranger = await createPerson({ householdId: OTHER, name: 'Estranha' });
    const settlement = await createSettlement(OTHER, stranger.id, { ...base, householdId: OTHER, direction: 'RECEIVED' });
    await expect(deleteSettlement(HH, settlement.id)).rejects.toEqual(error(404));
    expect(rowsOf('settlement')).toHaveLength(1);
  });

  it('unlinks the settlement when its transaction is deleted (the settlement stays)', async () => {
    const { bia } = await setup();
    const settlement = await createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', createTransaction: { accountId: 'acc-1' } });
    await fakeServices.deleteTransaction(settlement.transactionId!, HH);

    expect((await listSettlements(HH, bia.id))[0]).toMatchObject({ id: settlement.id, transactionId: null });
  });

  it('lists the settlements of a person newest first', async () => {
    const { bia } = await setup();
    await createSettlement(HH, bia.id, { ...base, direction: 'RECEIVED', date: '2026-09-01', amount: 10 });
    await createSettlement(HH, bia.id, { ...base, direction: 'PAID', date: '2026-10-01', amount: 20 });
    expect((await listSettlements(HH, bia.id)).map((s) => s.amount)).toEqual([20, 10]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Balances and ledger
// ---------------------------------------------------------------------------------------------------------------

describe('balances', () => {
  it('sums shares and settlements per person, in reais', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const caio = await createPerson({ householdId: HH, name: 'Caio' });
    const a = seedTransaction({ householdId: HH, amount: 100 });
    const b = seedTransaction({ householdId: HH, amount: 60 });
    seedShare({ householdId: HH, transactionId: a.id, personId: bia.id, amount: 50.25 });
    seedShare({ householdId: HH, transactionId: b.id, personId: bia.id, amount: 20, direction: 'I_OWE_THEM' });
    seedSettlement({ householdId: HH, personId: bia.id, amount: 10.1, direction: 'RECEIVED' });
    seedSettlement({ householdId: HH, personId: bia.id, amount: 3, direction: 'PAID' });
    seedShare({ householdId: HH, transactionId: a.id, personId: caio.id, amount: 5 });

    const balances = await listBalances(HH);

    expect(balances.map((b2) => b2.person.name)).toEqual(['Bia', 'Caio']);
    expect(balances[0]).toMatchObject({ owedToMe: 50.25, iOwe: 20, received: 10.1, paid: 3, balance: 23.15, openShares: 2 });
    expect(balances[1]).toMatchObject({ owedToMe: 5, balance: 5, openShares: 1 });
  });

  it('keeps cents exact where doubles drift', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 10 });
    for (let i = 0; i < 3; i++) seedShare({ householdId: HH, transactionId: seedTransaction({ householdId: HH, amount: 1 }).id, personId: bia.id, amount: 0.1 });
    seedShare({ householdId: HH, transactionId: tx.id, personId: bia.id, amount: 0.2 });
    expect((await listBalances(HH))[0]!.balance).toBe(0.5);
  });

  it('includes an inactive person only while the balance is not zero, and always the active ones', async () => {
    const zero = await createPerson({ householdId: HH, name: 'Zero' });
    const owing = await createPerson({ householdId: HH, name: 'Devendo' });
    const settled = await createPerson({ householdId: HH, name: 'Quitada' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    seedShare({ householdId: HH, transactionId: tx.id, personId: owing.id, amount: 40 });
    seedShare({ householdId: HH, transactionId: tx.id, personId: settled.id, amount: 40 });
    seedSettlement({ householdId: HH, personId: settled.id, amount: 40 });
    await updatePerson(HH, owing.id, { isActive: false });
    await updatePerson(HH, settled.id, { isActive: false });

    const names = (await listBalances(HH)).map((b) => b.person.name);
    expect(names).toEqual(['Devendo', 'Zero']);
    expect(zero.isActive).toBe(true);
  });

  it('is scoped to the household', async () => {
    const stranger = await createPerson({ householdId: OTHER, name: 'Estranha' });
    const tx = seedTransaction({ householdId: OTHER, amount: 100 });
    seedShare({ householdId: OTHER, transactionId: tx.id, personId: stranger.id, amount: 40 });
    expect(await listBalances(HH)).toEqual([]);
  });

  it('goes negative when I owe them', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    seedShare({ householdId: HH, transactionId: tx.id, personId: bia.id, amount: 100, direction: 'I_OWE_THEM' });
    expect((await listBalances(HH))[0]!.balance).toBe(-100);
  });

  describe('up to a month', () => {
    // Closes on the 20th, due on the 27th: a purchase from the 20th on is paid in the next month
    async function world() {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const card = seedAccount({ householdId: HH, type: 'CREDIT', closingDay: 20, dueDay: 27 });
      const checking = seedAccount({ householdId: HH });
      for (const [i, date] of ['2026-10-21', '2026-11-21', '2026-12-21'].entries()) {
        const part = seedTransaction({ householdId: HH, accountId: card.id, amount: 100, date, installmentNumber: i + 1, totalInstallments: 3 });
        seedShare({ householdId: HH, transactionId: part.id, personId: bia.id, amount: 50 });
      }
      const market = seedTransaction({ householdId: HH, accountId: checking.id, amount: 40, date: '2026-10-31', competenceMonth: '2026-11' });
      seedShare({ householdId: HH, transactionId: market.id, personId: bia.id, amount: 20 });
      const paidByBia = seedTransaction({ householdId: HH, amount: 12, date: '2026-11-08' });
      seedShare({ householdId: HH, transactionId: paidByBia.id, personId: bia.id, amount: 12, direction: 'I_OWE_THEM' });
      seedSettlement({ householdId: HH, personId: bia.id, amount: 30, date: '2026-11-30' });
      return bia;
    }

    it('leaves the installments of the next invoices out, and the two parts add up to the balance', async () => {
      await world();
      const [november] = await listBalances(HH, undefined, '2026-11');
      expect(november).toMatchObject({
        balance: 128,
        upToMonth: { month: '2026-11', owedToMe: 70, iOwe: 12, received: 30, paid: 0, balance: 28 },
        futureBalance: 100,
      });

      const [october] = await listBalances(HH, undefined, '2026-10');
      expect(october).toMatchObject({ balance: 128, upToMonth: { month: '2026-10', balance: 0 }, futureBalance: 128 });
      const [january] = await listBalances(HH, undefined, '2027-01');
      expect(january).toMatchObject({ upToMonth: { balance: 128 }, futureBalance: 0 });
    });

    it('says nothing about months when none is asked', async () => {
      await world();
      const [bia] = await listBalances(HH);
      expect(bia).not.toHaveProperty('upToMonth');
      expect(bia).not.toHaveProperty('futureBalance');
    });

    it('keeps an inactive person whose whole balance is zero while something is owed up to the month', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const tx = seedTransaction({ householdId: HH, amount: 80, date: '2026-10-05' });
      seedShare({ householdId: HH, transactionId: tx.id, personId: bia.id, amount: 40 });
      seedSettlement({ householdId: HH, personId: bia.id, amount: 40, date: '2026-11-05' });
      await updatePerson(HH, bia.id, { isActive: false });
      expect(await listBalances(HH, undefined, '2026-10')).toMatchObject([{ balance: 0, upToMonth: { balance: 40 }, futureBalance: -40 }]);
      expect(await listBalances(HH, undefined, '2026-11')).toEqual([]);
    });
  });

  // Ticket 18: what is owed of the month alone, with the settlement in the month it is about
  describe('of one month', () => {
    /** 60 of December and 25 of January, and 60 paid on January 5th. */
    async function twoMonths(competenceMonth: string | null) {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      for (const [date, amount] of [['2026-12-10', 60], ['2027-01-12', 25]] as const) {
        const tx = seedTransaction({ householdId: HH, amount: amount * 2, date });
        seedShare({ householdId: HH, transactionId: tx.id, personId: bia.id, amount });
      }
      const paid = seedSettlement({ householdId: HH, personId: bia.id, amount: 60, date: '2027-01-05', competenceMonth });
      return { bia, paid };
    }
    const at = async (month: string) => (await listBalances(HH, undefined, month))[0]!;

    it('a settlement paid in January about December clears December and leaves January alone', async () => {
      await twoMonths('2026-12');
      expect(await at('2026-12')).toMatchObject({
        inMonth: { month: '2026-12', owedToMe: 60, iOwe: 0, received: 60, paid: 0, balance: 0 },
        previousBalance: 0,
        futureBalance: 25,
        balance: 25,
      });
      expect(await at('2027-01')).toMatchObject({ inMonth: { month: '2027-01', received: 0, balance: 25 }, previousBalance: 0, futureBalance: 0 });
    });

    it('a settlement without a month counts in the month of its date', async () => {
      await twoMonths(null);
      expect(await at('2026-12')).toMatchObject({ inMonth: { balance: 60 }, previousBalance: 0, futureBalance: -35 });
      expect(await at('2027-01')).toMatchObject({ inMonth: { balance: -35 }, previousBalance: 60, futureBalance: 0 });
    });

    it('previous + month + future = balance, in every month, and up to the month is the first two', async () => {
      await twoMonths('2026-12');
      const bia = (await listPeople(HH))[0]!;
      const card = seedAccount({ householdId: HH, type: 'CREDIT', closingDay: 20, dueDay: 27 });
      for (const [i, date] of ['2026-11-21', '2026-12-21', '2027-01-21'].entries()) {
        const part = seedTransaction({ householdId: HH, accountId: card.id, amount: 20.02, date, installmentNumber: i + 1, totalInstallments: 3 });
        seedShare({ householdId: HH, transactionId: part.id, personId: bia.id, amount: 10.01 });
      }
      for (const month of ['2026-10', '2026-12', '2027-01', '2027-02', '2027-05']) {
        const b = await at(month);
        const cents = (n: number) => Math.round(n * 100);
        expect(cents(b.previousBalance!) + cents(b.inMonth!.balance) + cents(b.futureBalance!)).toBe(cents(b.balance));
        expect(cents(b.previousBalance!) + cents(b.inMonth!.balance)).toBe(cents(b.upToMonth!.balance));
      }
    });

    it('a refund split like the purchase lowers the debt, in the month its invoice is due', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const card = seedAccount({ householdId: HH, type: 'CREDIT', closingDay: 20, dueDay: 27 });
      const bought = seedTransaction({ householdId: HH, accountId: card.id, amount: 90, date: '2026-12-10' });
      // Given back after the closing: on the invoice due in January
      const refund = seedTransaction({ householdId: HH, accountId: card.id, type: 'INCOME', isRefund: true, amount: 30, date: '2026-12-22' });
      seedShare({ householdId: HH, transactionId: bought.id, personId: bia.id, amount: 45 });
      seedShare({ householdId: HH, transactionId: refund.id, personId: bia.id, amount: 15 });

      expect((await listBalances(HH))[0]).toMatchObject({ owedToMe: 30, balance: 30 });
      expect(await at('2026-12')).toMatchObject({ inMonth: { balance: 45 }, futureBalance: -15 });
      expect(await at('2027-01')).toMatchObject({ inMonth: { owedToMe: -15, balance: -15 }, previousBalance: 45 });
      const page = await getLedger(HH, bia.id, { limit: 50, order: 'asc' });
      expect(page.data.map((e) => [e.signed, e.balanceAfter])).toEqual([[45, 45], [-15, 30]]);
    });

    it('a refund kept as "I owe them" lowers the debt too, once', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const refund = seedTransaction({ householdId: HH, type: 'INCOME', isRefund: true, amount: 30, date: '2026-12-22' });
      seedShare({ householdId: HH, transactionId: refund.id, personId: bia.id, amount: 15, direction: 'I_OWE_THEM' });
      expect((await listBalances(HH))[0]).toMatchObject({ iOwe: 15, balance: -15 });
    });

    it('lists the months with something in them, newest first, each with the rows that add up to it', async () => {
      const { bia, paid } = await twoMonths('2026-12');
      const months = await listMonths(HH, bia.id);
      expect(months.map((m) => [m.month, m.balance, m.received])).toEqual([['2027-01', 25, 0], ['2026-12', 0, 60]]);
      expect(months[1]!.entries.map((e) => [e.kind, e.date, e.signed])).toEqual([['settlement', '2027-01-05', -60], ['share', '2026-12-10', 60]]);
      expect(months[1]!.entries[0]).toMatchObject({ id: paid.id, competenceMonth: '2026-12' });
      expect(months[0]!.entries[0]).toMatchObject({ competenceMonth: null });
      for (const m of months) expect(m.entries.reduce((sum, e) => sum + e.signed, 0)).toBe(m.balance);
      await expect(listMonths(OTHER, bia.id)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('records the month of a settlement, corrects it later and clears it', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const made = await createSettlement(HH, bia.id, { householdId: HH, direction: 'RECEIVED', amount: 60, date: '2027-01-05', competenceMonth: '2026-12' });
      expect(made).toMatchObject({ date: '2027-01-05', competenceMonth: '2026-12' });
      expect(await updateSettlement(HH, made.id, { competenceMonth: '2026-11' })).toMatchObject({ id: made.id, amount: 60, date: '2027-01-05', competenceMonth: '2026-11' });
      expect(await updateSettlement(HH, made.id, { competenceMonth: null })).toMatchObject({ competenceMonth: null });
      expect((await listSettlements(HH, bia.id))[0]).toMatchObject({ competenceMonth: null });
      await expect(updateSettlement(OTHER, made.id, { competenceMonth: '2026-11' })).rejects.toMatchObject({ statusCode: 404 });
    });

    it('refuses a month more than 24 months away from the date, and records nothing', async () => {
      const bia = await createPerson({ householdId: HH, name: 'Bia' });
      const input = { householdId: HH, direction: 'RECEIVED', amount: 60, date: '2027-01-05' } as const;
      await expect(createSettlement(HH, bia.id, { ...input, competenceMonth: '2024-12' })).rejects.toMatchObject({ code: 'TRANSACTION_COMPETENCE_OUT_OF_RANGE' });
      expect(rowsOf('settlement')).toEqual([]);
      const made = await createSettlement(HH, bia.id, input);
      await expect(updateSettlement(HH, made.id, { competenceMonth: '2029-02' })).rejects.toMatchObject({ code: 'TRANSACTION_COMPETENCE_OUT_OF_RANGE' });
    });
  });
});

function cursorOf(entry: { date: string; id: string }): string {
  // The cursor is the sort key of a row: day, creation time (the fake projects its sequence onto a fixed epoch) and id
  const row = rowsOf('transactionShare').concat(rowsOf('settlement')).find((r) => r.id === entry.id)!;
  return `${entry.date}|${1_700_000_000_000 + (row.createdAt as number)}|${entry.id}`;
}

describe('ledger', () => {
  async function history() {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const t1 = seedTransaction({ householdId: HH, amount: 100, description: 'Mercado', date: '2026-10-01' });
    const t2 = seedTransaction({ householdId: HH, amount: 60, description: 'Padaria', date: '2026-10-01' });
    const t3 = seedTransaction({ householdId: HH, amount: 80, description: 'Luz', date: '2026-10-04' });
    const income = seedTransaction({ householdId: HH, type: 'INCOME', amount: 70, description: 'Bia', date: '2026-10-03' });
    seedShare({ householdId: HH, transactionId: t1.id, personId: bia.id, amount: 50, source: 'import', note: '*Dividir com Bia' });
    seedShare({ householdId: HH, transactionId: t2.id, personId: bia.id, amount: 30 });
    seedSettlement({ householdId: HH, personId: bia.id, amount: 70, date: '2026-10-03', transactionId: income.id });
    seedShare({ householdId: HH, transactionId: t3.id, personId: bia.id, amount: 80, direction: 'I_OWE_THEM' });
    seedSettlement({ householdId: HH, personId: bia.id, amount: 5, date: '2026-10-06', direction: 'PAID' });
    return { bia };
  }

  it('returns the timeline newest first with the running balance computed over the whole history', async () => {
    const { bia } = await history();
    const page = await getLedger(HH, bia.id, { limit: 50, order: 'desc' });

    expect(page.pagination).toEqual({ nextCursor: null, hasMore: false, total: 5 });
    expect(page.data.map((e) => [e.date, e.description, e.signed, e.balanceAfter])).toEqual([
      ['2026-10-06', 'Acerto pago', 5, 5 + (50 + 30 - 70 - 80)],
      ['2026-10-04', 'Luz', -80, 50 + 30 - 70 - 80],
      ['2026-10-03', 'Bia', -70, 50 + 30 - 70],
      ['2026-10-01', 'Padaria', 30, 80],
      ['2026-10-01', 'Mercado', 50, 50],
    ]);
  });

  it('tells the installment number and the total of a purchase in installments, and nothing for the rest', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const parcela = seedTransaction({ householdId: HH, amount: 33.34, description: 'Loja Teste', date: '2026-10-01', installmentId: 'inst:x', installmentNumber: 2, totalInstallments: 3 });
    const avista = seedTransaction({ householdId: HH, amount: 20, description: 'Padaria', date: '2026-10-02' });
    seedShare({ householdId: HH, transactionId: parcela.id, personId: bia.id, amount: 10 });
    seedShare({ householdId: HH, transactionId: avista.id, personId: bia.id, amount: 5 });
    seedSettlement({ householdId: HH, personId: bia.id, amount: 3, date: '2026-10-03' });
    const page = await getLedger(HH, bia.id, { limit: 50, order: 'asc' });
    expect(page.data.map((e) => [e.description, e.installmentNumber ?? null, e.totalInstallments ?? null])).toEqual([
      ['Loja Teste', 2, 3],
      ['Padaria', null, null],
      ['Acerto recebido', null, null],
    ]);
  });

  it('describes each entry: link to the transaction, its amount, note and source', async () => {
    const { bia } = await history();
    const page = await getLedger(HH, bia.id, { limit: 50, order: 'asc' });

    const market = page.data[0]!;
    expect(market).toMatchObject({
      kind: 'share',
      direction: 'THEY_OWE_ME',
      amount: 50,
      transactionAmount: 100,
      note: '*Dividir com Bia',
      source: 'import',
    });
    expect(market.transactionId).toEqual(expect.any(String));
    const settlement = page.data.find((e) => e.kind === 'settlement' && e.direction === 'RECEIVED')!;
    expect(settlement).toMatchObject({ amount: 70, transactionAmount: 70, source: null });
    const bare = page.data.find((e) => e.kind === 'settlement' && e.direction === 'PAID')!;
    expect(bare).toMatchObject({ transactionId: null, transactionAmount: null });
  });

  it('pages with a cursor in a total order, without skipping or repeating rows that share a day', async () => {
    const { bia } = await history();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await getLedger(HH, bia.id, { limit: 2, order: 'desc', cursor });
      expect(page.pagination.total).toBe(5);
      seen.push(...page.data.map((e) => e.id));
      if (!page.pagination.hasMore) {
        expect(page.pagination.nextCursor).toBeNull();
        break;
      }
      cursor = page.pagination.nextCursor!;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);

    const all = await getLedger(HH, bia.id, { limit: 50, order: 'desc' });
    expect(seen).toEqual(all.data.map((e) => e.id));
  });

  it('the running balance does not depend on the page or the direction', async () => {
    const { bia } = await history();
    const desc = await getLedger(HH, bia.id, { limit: 50, order: 'desc' });
    const asc = await getLedger(HH, bia.id, { limit: 50, order: 'asc' });
    expect(asc.data.map((e) => e.id)).toEqual([...desc.data].reverse().map((e) => e.id));
    const second = await getLedger(HH, bia.id, { limit: 2, order: 'asc', cursor: cursorOf(asc.data[1]!) });
    expect(second.data.map((e) => e.balanceAfter)).toEqual(asc.data.slice(2, 4).map((e) => e.balanceAfter));
    // the last chronological balance is the person's balance
    const balance = (await listBalances(HH))[0]!.balance;
    expect(asc.data[asc.data.length - 1]!.balanceAfter).toBe(balance);
  });

  it('rejects a cursor that is not in the ledger, and a person of another household', async () => {
    const { bia } = await history();
    await expect(getLedger(HH, bia.id, { limit: 5, order: 'desc', cursor: 'nope' })).rejects.toEqual(error(400, /cursor/));
    await expect(getLedger(OTHER, bia.id, { limit: 5, order: 'desc' })).rejects.toEqual(error(404));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Round 2: keys, caps, scoping, races, rename, cursor
// ---------------------------------------------------------------------------------------------------------------

describe('names and keys', () => {
  const COMBINING = '́';

  it('rejects a name made only of combining marks (400, nothing written) on create and update', async () => {
    await expect(createPerson({ householdId: HH, name: COMBINING })).rejects.toEqual(error(400, /letter or digit/));
    await expect(createPerson({ householdId: HH, name: `${COMBINING}${COMBINING}`, aliases: ['Ok'] })).rejects.toEqual(error(400));
    expect(rowsOf('person')).toHaveLength(0);
    expect(rowsOf('personAlias')).toHaveLength(0);

    const person = await createPerson({ householdId: HH, name: 'Bia' });
    await expect(updatePerson(HH, person.id, { name: COMBINING })).rejects.toEqual(error(400, /letter or digit/));
    expect((await listPeople(HH))[0]).toMatchObject({ name: 'Bia' });
  });

  it('skips an alias that normalizes to nothing instead of failing', async () => {
    const person = await createPerson({ householdId: HH, name: 'Bia', aliases: [COMBINING, 'Bi'] });
    expect(person.aliases).toEqual(['Bi']);
  });

  it('rejects a name or alias whose normalized key exceeds the column (Hangul triples in NFD), without writing', async () => {
    const long = '각'.repeat(40); // 40 characters, 120 once decomposed
    await expect(createPerson({ householdId: HH, name: long })).rejects.toEqual(error(400, /too long once normalized/));
    await expect(createPerson({ householdId: HH, name: 'Bia', aliases: [long] })).rejects.toEqual(error(400, /too long once normalized/));
    expect(rowsOf('person')).toHaveLength(0);

    const person = await createPerson({ householdId: HH, name: 'Bia' });
    await expect(updatePerson(HH, person.id, { aliases: [long] })).rejects.toEqual(error(400));
    expect((await listPeople(HH))[0]!.aliases).toEqual([]);
    // 33 syllables = 99 characters of key still fit
    await expect(createPerson({ householdId: HH, name: '각'.repeat(33) })).resolves.toMatchObject({ isActive: true });
  });

  it('caps the people of a household', async () => {
    for (let i = 0; i < 500; i++) seedPerson({ householdId: HH, name: `Pessoa ${i}` });
    await expect(createPerson({ householdId: HH, name: 'A mais' })).rejects.toEqual(error(400, /at most 500/));
    await expect(createPerson({ householdId: OTHER, name: 'A mais' })).resolves.toMatchObject({ name: 'A mais' });
  });

  it('many renames keep at most 20 aliases, the most recent ones, without repeating, oldest dropped first', async () => {
    const person = await createPerson({ householdId: HH, name: 'Nome 0' });
    let last = person;
    for (let i = 1; i <= 25; i += 1) last = await updatePerson(HH, person.id, { name: `Nome ${i}` });
    expect(last.name).toBe('Nome 25');
    expect(last.aliases).toEqual(Array.from({ length: 20 }, (_, i) => `Nome ${i + 5}`));
    // what the list shows is what is stored, and an update that sends it back is within the body's limit
    expect((await listPeople(HH))[0]!.aliases).toEqual(last.aliases);
    expect(aliasList.safeParse(last.aliases).success).toBe(true);
    await expect(updatePerson(HH, person.id, { aliases: last.aliases })).resolves.toMatchObject({ aliases: last.aliases });
    // going back to a name it already answers to does not repeat it
    const back = await updatePerson(HH, person.id, { name: 'Nome 10' });
    expect(back.aliases.filter((a) => a === 'Nome 10')).toEqual([]);
    expect(back.aliases).toHaveLength(20);
    expect(new Set(back.aliases).size).toBe(20);
    // a dropped name is free again
    await expect(createPerson({ householdId: HH, name: 'Nome 0' })).resolves.toMatchObject({ name: 'Nome 0' });
  });

  it('a rename keeps the old name as an alias, unless only the case or accents change', async () => {
    const person = await createPerson({ householdId: HH, name: 'Bia', aliases: ['Biazinha'] });
    const renamed = await updatePerson(HH, person.id, { name: 'Beatriz', aliases: ['Bê'] });
    expect(renamed.aliases).toEqual(['Bê', 'Bia']);
    // the old name still resolves, and it cannot be taken by somebody else
    await expect(createPerson({ householdId: HH, name: 'bia' })).rejects.toEqual(error(409));

    const same = await updatePerson(HH, person.id, { name: 'BEATRIZ' });
    expect(same.aliases).toEqual(['Bê', 'Bia']);
    expect(same.name).toBe('BEATRIZ');
  });
});

describe('race guards', () => {
  it('PUT shares locks the transaction row and splits the amount as it is under the lock', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    const rows = rowsOf('transaction');
    // An update lands after the early checks and before the lock is taken
    fakePrisma.$queryRaw.mockImplementationOnce(async () => {
      rows.find((t) => t.id === tx.id)!.amount = 50;
      return [{ amount: { toString: () => '50' }, type: 'EXPENSE' }];
    });

    await expect(
      putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'exact', entries: [{ personId: bia.id, amount: 80 }] }),
    ).rejects.toEqual(error(400, /more than the transaction amount/));
    expect(rowsOf('transactionShare')).toHaveLength(0);

    const sql = fakePrisma.$queryRaw.mock.calls[0]![0] as unknown as string[];
    expect(sql.join('?')).toMatch(/FROM transactions WHERE id = \?::uuid FOR UPDATE/);
    // taken inside the database transaction, before the shares are written
    const orders = fakePrisma.$transaction.mock.invocationCallOrder;
    expect(orders[orders.length - 1]!).toBeLessThan(fakePrisma.$queryRaw.mock.invocationCallOrder[0]!);
  });

  it('PUT shares answers with the amount it split, not the one it first read', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    fakePrisma.$queryRaw.mockImplementationOnce(async () => {
      rowsOf('transaction').find((t) => t.id === tx.id)!.amount = 200;
      return [{ amount: { toString: () => '200' }, type: 'EXPENSE' }];
    });
    const result = await putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] });
    expect(result.shares[0]!.amount).toBe(100);
    expect(result.transactionAmount).toBe(200);
  });

  it('deleting a person locks the row first, so a share committed meanwhile deactivates instead of cascading away', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    // the share lands while the delete waits for the lock
    fakePrisma.$queryRaw.mockImplementationOnce(async () => {
      seedShare({ householdId: HH, transactionId: tx.id, personId: bia.id, amount: 10 });
      return [{ id: bia.id }];
    });

    const result = await deletePerson(HH, bia.id);

    expect(result).toMatchObject({ deleted: false });
    expect(rowsOf('person')).toHaveLength(1);
    expect(rowsOf('transactionShare')).toHaveLength(1);
    expect((fakePrisma.$queryRaw.mock.calls[0]![0] as unknown as string[]).join('?')).toMatch(/FROM people WHERE id = \?::uuid FOR UPDATE/);
  });
});

describe('household scoping of every read (inconsistent rows of another household are ignored)', () => {
  // The foreign key does not tie a row to its household, so each query filters by it; these rows would only
  // exist through a bug, and must still never count here.
  it('balances ignore shares and settlements stamped with another household', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    seedShare({ householdId: HH, transactionId: tx.id, personId: bia.id, amount: 10 });
    seedShare({ householdId: OTHER, transactionId: tx.id, personId: bia.id, amount: 70, direction: 'I_OWE_THEM' });
    seedSettlement({ householdId: OTHER, personId: bia.id, amount: 5 });

    expect((await listBalances(HH))[0]).toMatchObject({ owedToMe: 10, iOwe: 0, received: 0, balance: 10, openShares: 1 });
  });

  it('the ledger ignores shares and settlements of another household, and transactions of another household', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const mine = seedTransaction({ householdId: HH, amount: 100, description: 'Minha' });
    const foreign = seedTransaction({ householdId: OTHER, amount: 100, description: 'De fora' });
    seedShare({ householdId: HH, transactionId: mine.id, personId: bia.id, amount: 10 });
    seedShare({ householdId: HH, transactionId: foreign.id, personId: bia.id, amount: 30 }); // transaction of another household
    seedShare({ householdId: OTHER, transactionId: mine.id, personId: bia.id, amount: 40 }); // stamped with another household
    seedSettlement({ householdId: OTHER, personId: bia.id, amount: 5 });

    const page = await getLedger(HH, bia.id, { limit: 50, order: 'asc' });

    expect(page.data.map((e) => [e.description, e.amount])).toEqual([['Minha', 10]]);
    expect(page.pagination.total).toBe(1);
  });
});

describe('ledger cursor', () => {
  it('continues from the position when the row it names was deleted', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'];
    const shares = days.map((date) => seedShare({ householdId: HH, transactionId: seedTransaction({ householdId: HH, amount: 100, date }).id, personId: bia.id, amount: 10 }));
    const first = await getLedger(HH, bia.id, { limit: 2, order: 'asc' });
    expect(first.data.map((e) => e.date)).toEqual(['2026-10-01', '2026-10-02']);

    // the last row of the first page is removed before the next page is asked for
    const doomed = shares[1]!;
    await fakePrisma.transaction.delete({ where: { id: doomed.transactionId as string } });
    const second = await getLedger(HH, bia.id, { limit: 2, order: 'asc', cursor: first.pagination.nextCursor! });

    expect(second.data.map((e) => e.date)).toEqual(['2026-10-03', '2026-10-04']);
    expect(second.pagination.hasMore).toBe(false);
  });

  it('works the same newest first, and a cursor past the end gives an empty page', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    for (const date of ['2026-10-01', '2026-10-02', '2026-10-03']) {
      seedShare({ householdId: HH, transactionId: seedTransaction({ householdId: HH, amount: 100, date }).id, personId: bia.id, amount: 10 });
    }
    const first = await getLedger(HH, bia.id, { limit: 2, order: 'desc' });
    const second = await getLedger(HH, bia.id, { limit: 2, order: 'desc', cursor: first.pagination.nextCursor! });
    expect(second.data.map((e) => e.date)).toEqual(['2026-10-01']);
    const past = await getLedger(HH, bia.id, { limit: 2, order: 'desc', cursor: `2000-01-01|1|zzz` });
    expect(past.data).toEqual([]);
    expect(past.pagination).toEqual({ nextCursor: null, hasMore: false, total: 3 });
  });

  it('rejects a cursor that is not a position', async () => {
    const bia = await createPerson({ householdId: HH, name: 'Bia' });
    for (const cursor of ['share:abc', '2026-10-01|x|y', '|1|2', '']) {
      await expect(getLedger(HH, bia.id, { limit: 5, order: 'asc', cursor })).rejects.toEqual(error(400, /cursor/));
    }
  });
});

describe('race errors become 404/409, not 500', () => {
  it('PUT shares answers 409 when the person is deleted after the lock (foreign key)', async () => {
    const bia = seedPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    const real = fakePrisma.transactionShare.createMany.getMockImplementation()!;
    fakePrisma.transactionShare.createMany.mockImplementationOnce(async (args) => {
      rowsOf('person').splice(rowsOf('person').findIndex((x) => x.id === bia.id), 1); // deleted by somebody else
      return real(args);
    });

    await expect(
      putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] }),
    ).rejects.toEqual(error(409, /changed meanwhile/));
    expect(rowsOf('transactionShare')).toHaveLength(0);
  });

  it('PUT shares answers 404 when the person is gone by the time the lock is taken', async () => {
    const bia = seedPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    fakePrisma.$queryRaw.mockImplementationOnce(async () => {
      rowsOf('person').splice(0, 1);
      return [{ amount: { toString: () => '100' }, type: 'EXPENSE' }];
    });
    await expect(
      putTransactionShares(HH, tx.id, { direction: 'THEY_OWE_ME', strategy: 'equal', entries: [{ personId: bia.id }] }),
    ).rejects.toEqual(error(404));
  });

  it('deleting a person already deleted by somebody else is a 404, at the lock or at the write', async () => {
    const a = seedPerson({ householdId: HH, name: 'Bia' });
    fakePrisma.$queryRaw.mockImplementationOnce(async () => []);
    await expect(deletePerson(HH, a.id)).rejects.toEqual(error(404));

    const b = seedPerson({ householdId: HH, name: 'Caio' });
    fakePrisma.person.delete.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'P2025' }));
    await expect(deletePerson(HH, b.id)).rejects.toEqual(error(404));
  });

  it('a settlement for a person deleted meanwhile is a 409 and removes the transaction it created', async () => {
    const bia = seedPerson({ householdId: HH, name: 'Bia' });
    seedAccount({ id: 'acc-1', householdId: HH, balance: 100 });
    const real = fakePrisma.settlement.create.getMockImplementation()!;
    fakePrisma.settlement.create.mockImplementationOnce(async (args) => {
      rowsOf('person').splice(0, 1);
      return real(args);
    });
    await expect(
      createSettlement(HH, bia.id, { householdId: HH, direction: 'RECEIVED', amount: 10, date: '2026-10-05', createTransaction: { accountId: 'acc-1' } }),
    ).rejects.toEqual(error(409, /removed meanwhile/));
    expect(rowsOf('transaction')).toHaveLength(0);
    expect(rowsOf('account')[0]!.balance).toBe(100);
  });
});

describe('cleanPersonName', () => {
  it('cuts by code points, never inside a surrogate pair', async () => {
    const { cleanPersonName } = await import('./people.common.js');
    const name = `a${'😀'.repeat(150)}`;
    const cleaned = cleanPersonName(name);
    expect(Array.from(cleaned)).toHaveLength(100);
    expect(cleaned.endsWith('😀')).toBe(true);
    expect(cleaned.includes('\uFFFD')).toBe(false);
    // no lone surrogate survives
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cleaned)).toBe(false);
    expect(cleanPersonName('**  Ana   Zelinda ')).toBe('Ana Zelinda');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// "This is me": the person who stands for the requesting user (owns the salary, never appears as someone to split with)
// ---------------------------------------------------------------------------------------------------------------

describe('person is me', () => {
  const ME = 'user-me';
  const PARTNER = 'user-partner';
  const selfError = expect.objectContaining({ statusCode: 400, code: 'PERSON_IS_SELF' });

  it('isMe is true only for the person linked to the user asking, and userId is kept', async () => {
    const me = seedPerson({ householdId: HH, name: 'Eu Teste', userId: ME });
    const partner = seedPerson({ householdId: HH, name: 'Parceira Teste', userId: PARTNER });
    const loose = seedPerson({ householdId: HH, name: 'Sem Vinculo' });

    const mine = await listPeople(HH, false, ME);
    expect(mine.map((p) => [p.name, p.isMe, p.userId])).toEqual([
      ['Eu Teste', true, ME],
      ['Parceira Teste', false, PARTNER],
      ['Sem Vinculo', false, null],
    ]);
    const hers = await listPeople(HH, false, PARTNER);
    expect(hers.find((p) => p.id === partner.id)!.isMe).toBe(true);
    expect(hers.find((p) => p.id === me.id)!.isMe).toBe(false);
    expect(hers.find((p) => p.id === loose.id)!.isMe).toBe(false);
    // Nobody is "me" when the viewer is unknown: a null userId never matches
    expect((await listPeople(HH)).every((p) => !p.isMe)).toBe(true);
  });

  it('isMe: true links the person to the requester and the update answers isMe', async () => {
    const eu = seedPerson({ householdId: HH, name: 'Eu Teste' });
    const updated = await updatePerson(HH, eu.id as string, { isMe: true }, ME);
    expect(updated).toMatchObject({ id: eu.id, userId: ME, isMe: true });
    expect(rowsOf('person').find((p) => p.id === eu.id)!.userId).toBe(ME);
  });

  it('linking another person unlinks the previous one of the same household, and leaves other households alone', async () => {
    const first = seedPerson({ householdId: HH, name: 'Primeira', userId: ME });
    const second = seedPerson({ householdId: HH, name: 'Segunda' });
    const elsewhere = seedPerson({ householdId: OTHER, name: 'Outra Casa', userId: ME });
    const partner = seedPerson({ householdId: HH, name: 'Parceira', userId: PARTNER });

    await updatePerson(HH, second.id as string, { isMe: true }, ME);

    const byId = (id: unknown) => rowsOf('person').find((p) => p.id === id)!;
    expect(byId(second.id).userId).toBe(ME);
    expect(byId(first.id).userId).toBeNull();
    expect(byId(elsewhere.id).userId).toBe(ME);
    expect(byId(partner.id).userId).toBe(PARTNER);
  });

  it('refuses to take over a person linked to another user (409) and changes nothing', async () => {
    const hers = seedPerson({ householdId: HH, name: 'Parceira', userId: PARTNER });
    const mine = seedPerson({ householdId: HH, name: 'Eu Teste', userId: ME });
    await expect(updatePerson(HH, hers.id as string, { isMe: true }, ME)).rejects.toEqual(error(409));
    expect(rowsOf('person').find((p) => p.id === hers.id)!.userId).toBe(PARTNER);
    expect(rowsOf('person').find((p) => p.id === mine.id)!.userId).toBe(ME);
  });

  it('isMe: false unlinks only a person linked to the requester; a person of another user stays as it is', async () => {
    const mine = seedPerson({ householdId: HH, name: 'Eu Teste', userId: ME });
    const hers = seedPerson({ householdId: HH, name: 'Parceira', userId: PARTNER });

    expect(await updatePerson(HH, mine.id as string, { isMe: false }, ME)).toMatchObject({ userId: null, isMe: false });
    const untouched = await updatePerson(HH, hers.id as string, { isMe: false }, ME);
    expect(untouched).toMatchObject({ userId: PARTNER, isMe: false });
    expect(rowsOf('person').find((p) => p.id === hers.id)!.userId).toBe(PARTNER);
  });

  it('isMe can come together with a rename, and a person of another household is still a 404', async () => {
    const eu = seedPerson({ householdId: HH, name: 'Eu Teste' });
    const updated = await updatePerson(HH, eu.id as string, { name: 'Eu Renomeado', isMe: true }, ME);
    expect(updated).toMatchObject({ name: 'Eu Renomeado', isMe: true });
    const foreign = seedPerson({ householdId: OTHER, name: 'Alheia' });
    await expect(updatePerson(HH, foreign.id as string, { isMe: true }, ME)).rejects.toEqual(error(404));
  });

  it('balances leave "you" out, even with shares on it, and keep the others', async () => {
    const eu = seedPerson({ householdId: HH, name: 'Eu Teste', userId: ME });
    const bia = seedPerson({ householdId: HH, name: 'Bia' });
    const tx = seedTransaction({ householdId: HH, amount: 100 });
    seedShare({ householdId: HH, transactionId: tx.id as string, personId: eu.id as string, amount: 10 });
    seedShare({ householdId: HH, transactionId: tx.id as string, personId: bia.id as string, amount: 20 });

    const mine = await listBalances(HH, ME);
    expect(mine.map((b) => b.person.name)).toEqual(['Bia']);
    // For the partner's session the same person is just somebody else
    expect((await listBalances(HH, PARTNER)).map((b) => b.person.name)).toEqual(['Bia', 'Eu Teste']);
  });

  it('shares of a transaction refuse "you" (400 PERSON_IS_SELF), on put and on preview, and accept a person of another user', async () => {
    const eu = seedPerson({ householdId: HH, name: 'Eu Teste', userId: ME });
    const hers = seedPerson({ householdId: HH, name: 'Parceira', userId: PARTNER });
    const tx = seedTransaction({ householdId: HH, amount: 100, description: 'Jantar', date: '2026-10-03' });
    const input = (personId: unknown) => ({ direction: 'THEY_OWE_ME' as const, strategy: 'equal' as const, entries: [{ personId: personId as string }] });

    await expect(putTransactionShares(HH, tx.id as string, input(eu.id), ME)).rejects.toEqual(selfError);
    await expect(previewTransactionShares(HH, tx.id as string, input(eu.id), ME)).rejects.toEqual(selfError);
    expect(rowsOf('transactionShare')).toHaveLength(0);

    const saved = await putTransactionShares(HH, tx.id as string, input(hers.id), ME);
    expect(saved.shares).toEqual([expect.objectContaining({ personId: hers.id, amount: 50 })]);
    // ...and the roles swap for the partner's session
    await expect(putTransactionShares(HH, tx.id as string, input(hers.id), PARTNER)).rejects.toEqual(selfError);
  });

  it('a settlement refuses "you" (400 PERSON_IS_SELF), and accepts a person of another user', async () => {
    const eu = seedPerson({ householdId: HH, name: 'Eu Teste', userId: ME });
    const hers = seedPerson({ householdId: HH, name: 'Parceira', userId: PARTNER });
    const body = { householdId: HH, direction: 'RECEIVED' as const, amount: 10, date: '2026-10-05' };

    await expect(createSettlement(HH, eu.id as string, body, ME)).rejects.toEqual(selfError);
    expect(rowsOf('settlement')).toHaveLength(0);
    await expect(createSettlement(HH, hers.id as string, body, ME)).resolves.toMatchObject({ personId: hers.id });
  });
});
