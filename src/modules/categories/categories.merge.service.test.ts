import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const db: { category: Row[]; transaction: Row[]; recurringTransaction: Row[]; budget: Row[]; categoryGroupAssignment: Row[]; categoryEssential: Row[]; householdIncomeBase: Row[]; locks: string[] } = {
  category: [], transaction: [], recurringTransaction: [], budget: [], categoryGroupAssignment: [], categoryEssential: [], householdIncomeBase: [], locks: [],
};
const data = () => JSON.stringify({ ...db, locks: [] });
const match = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).some((x) => (x instanceof Date ? x.getTime() === row[k].getTime() : x === row[k]));
    if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
    return row[k] === v;
  });
const table = (name: 'category' | 'transaction' | 'recurringTransaction' | 'budget' | 'categoryGroupAssignment' | 'categoryEssential' | 'householdIncomeBase') => ({
  createMany: async ({ data: rows }: { data: Row[] }) => {
    for (const row of rows) if (!db[name].some((r) => match(r, row))) db[name].push({ ...row });
    return { count: rows.length };
  },
  findFirst: async ({ where }: { where: Row }) => db[name].find((r) => match(r, where)) ?? null,
  findUnique: async ({ where }: { where: Row }) => db[name].find((r) => match(r, where)) ?? null,
  findMany: async ({ where }: { where: Row }) => db[name].filter((r) => match(r, where)),
  count: async ({ where }: { where: Row }) => db[name].filter((r) => match(r, where)).length,
  updateMany: async ({ where, data }: { where: Row; data: Row }) => {
    const rows = db[name].filter((r) => match(r, where));
    rows.forEach((r) => Object.assign(r, data));
    return { count: rows.length };
  },
  update: async ({ where, data }: { where: Row; data: Row }) => {
    const row = db[name].find((r) => match(r, where))!;
    for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + Number(v.increment) : v;
    return row;
  },
  delete: async ({ where }: { where: Row }) => {
    db[name] = db[name].filter((r) => !match(r, where));
  },
  deleteMany: async ({ where }: { where: Row }) => {
    const before = db[name].length;
    db[name] = db[name].filter((r) => !match(r, where));
    return { count: before - db[name].length };
  },
});

// P27 L6: the automatic income base reads the payroll; these scenarios have none, so only the typed values count
vi.mock('../payroll/payroll.links.js', () => ({ loadPayrollLinks: vi.fn(async () => []) }));
vi.mock('../../shared/db/prisma.js', () => {
  const client: Row = {
    category: table('category'), transaction: table('transaction'), recurringTransaction: table('recurringTransaction'), budget: table('budget'),
    categoryGroupAssignment: table('categoryGroupAssignment'), categoryEssential: table('categoryEssential'), householdIncomeBase: table('householdIncomeBase'),
    $queryRaw: async (strings: TemplateStringsArray, id: string) => {
      if (!strings.join('?').includes('FOR UPDATE')) throw new Error('unexpected raw query');
      db.locks.push(id);
      return [{ id }];
    },
  };
  client.$transaction = async (fn: (tx: Row) => unknown) => fn(client);
  return { prisma: client };
});

const { mergeCategory } = await import('./categories.merge.service.js');

const HOUSEHOLD = '11111111-1111-4111-8111-111111111111';
const OTHER_HOUSEHOLD = '22222222-2222-4222-8222-222222222222';
const SRC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EXP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FOREIGN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

beforeEach(() => {
  db.locks = [];
  db.category = [
    { id: SRC, householdId: HOUSEHOLD, name: 'Teste Origem', type: 'INCOME' },
    { id: DST, householdId: HOUSEHOLD, name: 'Teste Destino', type: 'INCOME' },
    { id: EXP, householdId: HOUSEHOLD, name: 'Teste Despesa', type: 'EXPENSE' },
    { id: FOREIGN, householdId: OTHER_HOUSEHOLD, name: 'Teste Alheia', type: 'INCOME' },
  ];
  db.transaction = [
    { id: 't1', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}` },
    { id: 't2', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}` },
    { id: 't3', householdId: HOUSEHOLD, categoryName: `CUSTOM:${DST}` },
    { id: 't4', householdId: OTHER_HOUSEHOLD, categoryName: `CUSTOM:${SRC}` },
  ];
  db.categoryGroupAssignment = [];
  db.categoryEssential = [];
  db.householdIncomeBase = [];
  db.recurringTransaction = [{ id: 'r1', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}` }];
  db.budget = [
    { id: 'b1', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}`, month: new Date('2026-01-01'), monthlyLimit: 100 },
    { id: 'b2', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}`, month: new Date('2026-02-01'), monthlyLimit: 50 },
    { id: 'b3', householdId: HOUSEHOLD, categoryName: `CUSTOM:${DST}`, month: new Date('2026-01-01'), monthlyLimit: 30 },
  ];
});

describe('mergeCategory', () => {
  it('moves transactions, recurrences and budgets to a custom target and deletes the source', async () => {
    const result = await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    expect(result.counts).toEqual({ transactions: 2, recurringTransactions: 1, budgets: 1, budgetsCombined: 1 });
    expect(result.preview).toBe(false);
    expect(db.category.map((c) => c.id)).not.toContain(SRC);
    expect(db.transaction.filter((t) => t.categoryName === `CUSTOM:${DST}`).map((t) => t.id).sort()).toEqual(['t1', 't2', 't3']);
    expect(db.transaction.find((t) => t.id === 't4')!.categoryName).toBe(`CUSTOM:${SRC}`); // other household untouched
    expect(db.recurringTransaction[0].categoryName).toBe(`CUSTOM:${DST}`);
    expect(db.budget.find((b) => b.id === 'b3')!.monthlyLimit).toBe(130); // limits of a shared month are added
    expect(db.budget.find((b) => b.id === 'b2')!.categoryName).toBe(`CUSTOM:${DST}`);
    expect(db.budget.find((b) => b.id === 'b1')).toBeUndefined();
  });

  it('hands the source group to a target without one, and drops it when the target already has a group', async () => {
    db.categoryGroupAssignment = [
      { id: 'g1', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}`, groupId: 'casa' },
      { id: 'g2', householdId: OTHER_HOUSEHOLD, categoryName: `CUSTOM:${SRC}`, groupId: 'alheio' },
    ];
    await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    expect(db.categoryGroupAssignment.filter((a) => a.householdId === HOUSEHOLD)).toEqual([
      { id: 'g1', householdId: HOUSEHOLD, categoryName: `CUSTOM:${DST}`, groupId: 'casa' },
    ]);
    expect(db.categoryGroupAssignment.find((a) => a.id === 'g2')!.categoryName).toBe(`CUSTOM:${SRC}`); // other household untouched

    db.category.push({ id: SRC, householdId: HOUSEHOLD, name: 'Teste Origem', type: 'INCOME' });
    db.categoryGroupAssignment.push({ id: 'g3', householdId: HOUSEHOLD, categoryName: `CUSTOM:${SRC}`, groupId: 'pessoal' });
    await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    expect(db.categoryGroupAssignment.filter((a) => a.householdId === HOUSEHOLD).map((a) => [a.categoryName, a.groupId])).toEqual([[`CUSTOM:${DST}`, 'casa']]);
  });

  it('locks source and target in id order', async () => {
    await mergeCategory(HOUSEHOLD, { sourceId: DST, targetCategoryId: SRC, preview: false });
    expect(db.locks).toEqual([SRC, DST]);
  });

  it('moves to a system category by enum value', async () => {
    const result = await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetSystemName: 'INVESTMENTS' as never, preview: false });
    expect(result.target).toEqual({ id: 'INVESTMENTS', name: 'Investimentos', isSystem: true });
    expect(db.transaction.filter((t) => t.categoryName === 'INVESTMENTS')).toHaveLength(2);
    expect(db.recurringTransaction[0].categoryName).toBe('INVESTMENTS');
  });

  it('preview returns the counts and writes nothing', async () => {
    const before = data();
    const result = await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: true });
    expect(result.preview).toBe(true);
    expect(result.counts).toEqual({ transactions: 2, recurringTransactions: 1, budgets: 1, budgetsCombined: 1 });
    expect(data()).toBe(before);
    expect(db.locks).toEqual([]);
  });

  it('a second merge of the same source is a 404 and moves nothing', async () => {
    await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    const snapshot = data();
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false })).rejects.toMatchObject({ statusCode: 404 });
    expect(data()).toBe(snapshot);
  });

  it('refuses a self merge', async () => {
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: SRC, preview: false })).rejects.toMatchObject({ code: 'CATEGORY_MERGE_SELF' });
  });

  it('refuses another type, custom or system, without changing anything', async () => {
    const snapshot = data();
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: EXP, preview: false })).rejects.toMatchObject({ code: 'CATEGORY_MERGE_TYPE_MISMATCH' });
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetSystemName: 'FOOD' as never, preview: false })).rejects.toMatchObject({ code: 'CATEGORY_MERGE_TYPE_MISMATCH' });
    expect(data()).toBe(snapshot);
  });

  it('refuses the movement markers as a target', async () => {
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetSystemName: 'TRANSFER' as never, preview: false })).rejects.toMatchObject({ code: 'CATEGORY_MERGE_TARGET_INVALID' });
  });

  it('a target of another household does not exist', async () => {
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: FOREIGN, preview: false })).rejects.toMatchObject({ statusCode: 404 });
    expect(db.category.map((c) => c.id)).toContain(SRC);
  });
});

// P27 L6: two budgets of the same month are added into one; with a percentage involved the sum keeps meaning.
describe('mergeCategory and the percentage of the income base', () => {
  const budgetOf = (id: string, name: string, month: string, over: Row) => ({ id, householdId: HOUSEHOLD, categoryName: name, month: new Date(month), monthlyLimit: 0, incomeSharePercent: null, ...over });

  it('two percentages of the same month are added', async () => {
    db.budget = [
      budgetOf('b1', `CUSTOM:${SRC}`, '2026-01-01', { incomeSharePercent: 4 }),
      budgetOf('b3', `CUSTOM:${DST}`, '2026-01-01', { incomeSharePercent: 6 }),
    ];
    await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    expect(db.budget).toHaveLength(1);
    expect(Number(db.budget[0]!.incomeSharePercent)).toBe(10);
    expect(db.budget[0]!.monthlyLimit).toBe(0);
  });

  it('a percentage and a fixed amount are added in reais with the base of the month, and the result is a fixed amount', async () => {
    db.householdIncomeBase = [{ householdId: HOUSEHOLD, month: new Date('2026-01-01'), amount: { toNumber: () => 5000 } }];
    db.budget = [
      budgetOf('b1', `CUSTOM:${SRC}`, '2026-01-01', { incomeSharePercent: 4 }), // R$ 200
      budgetOf('b3', `CUSTOM:${DST}`, '2026-01-01', { monthlyLimit: 30 }),
    ];
    await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    expect(db.budget).toHaveLength(1);
    expect(db.budget[0]!.monthlyLimit).toBe(230);
    expect(db.budget[0]!.incomeSharePercent).toBeNull();
  });

  it('a percentage and a fixed amount with no base in force cannot be added: the merge is refused and nothing changes', async () => {
    db.budget = [
      budgetOf('b1', `CUSTOM:${SRC}`, '2026-01-01', { incomeSharePercent: 4 }),
      budgetOf('b3', `CUSTOM:${DST}`, '2026-01-01', { monthlyLimit: 30 }),
    ];
    await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false })).rejects.toMatchObject({ code: 'CATEGORY_MERGE_BUDGET_UNRESOLVABLE' });
    expect(db.budget).toHaveLength(2);
  });

  it('two percentages that add up to more than 100% are refused, preview and merge, with nothing changed', async () => {
    db.budget = [
      budgetOf('b1', `CUSTOM:${SRC}`, '2026-01-01', { incomeSharePercent: 60 }),
      budgetOf('b3', `CUSTOM:${DST}`, '2026-01-01', { incomeSharePercent: 50 }),
    ];
    for (const preview of [true, false]) {
      await expect(mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview })).rejects.toMatchObject({ code: 'CATEGORY_MERGE_SHARE_OVER_LIMIT' });
    }
    expect(db.budget).toHaveLength(2);
    expect(db.transaction.find((t) => t.id === 't1')!.categoryName).toBe(`CUSTOM:${SRC}`);
  });

  it('exactly 100% is accepted', async () => {
    db.budget = [
      budgetOf('b1', `CUSTOM:${SRC}`, '2026-01-01', { incomeSharePercent: 60 }),
      budgetOf('b3', `CUSTOM:${DST}`, '2026-01-01', { incomeSharePercent: 40 }),
    ];
    await mergeCategory(HOUSEHOLD, { sourceId: SRC, targetCategoryId: DST, preview: false });
    expect(Number(db.budget[0]!.incomeSharePercent)).toBe(100);
  });
});
