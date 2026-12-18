import { describe, expect, it, vi } from 'vitest';
import { decide, dismiss, getReview, reduceCategory, undecide, undismiss, type ReviewDb } from './review.service.js';

// P27 L6: the automatic income base reads the payroll; these scenarios have none, so only the typed values count
vi.mock('../payroll/payroll.links.js', () => ({ loadPayrollLinks: vi.fn(async () => []) }));

// Every value below is invented.
const HH = 'hh-1';
const dec = (n: number) => ({ toNumber: () => n });
const utc = (day: string) => new Date(`${day}T00:00:00Z`);

function tx(over: Record<string, unknown> & { id: string; date: string }) {
  return {
    type: 'EXPENSE',
    isRefund: false,
    accountId: 'acc-1',
    description: 'Loja Exemplo',
    categoryName: 'SHOPPING',
    amount: dec(-10),
    competenceMonth: null,
    paid: true,
    installmentId: null,
    installmentNumber: null,
    totalInstallments: null,
    attachmentUrl: null,
    invoicePaymentAccountId: null,
    sourceRef: null,
    recurringTransactionId: null,
    _count: { shares: 0 },
    ...over,
    date: utc(over.date),
  };
}

function fakeDb(data: {
  transactions?: ReturnType<typeof tx>[];
  shares?: Array<{ transactionId: string; amount: ReturnType<typeof dec>; transaction: { amount: ReturnType<typeof dec>; categoryName: string; isRefund: boolean } }>;
  recurrences?: Array<Record<string, unknown>>;
  budgets?: Array<Record<string, unknown>>;
  incomeBases?: Array<Record<string, unknown>>;
  customCategories?: Array<{ id: string; type: string }>;
  dismissals?: Array<{ kind: string; key: string }>;
  decisions?: Array<Record<string, unknown>>;
  /** categoryNames the household marked essential. */
  essential?: string[];
  /** Has the household opened the spending groups (seeded)? Housing group members come from `housingGroup`. */
  groupsSeeded?: boolean;
  housingGroup?: string[];
}) {
  const transactionFind = vi.fn(async () => data.transactions ?? []);
  const db = {
    account: { findMany: vi.fn(async () => [{ id: 'acc-1', name: 'Banco A' }]) },
    transaction: { findMany: transactionFind },
    transactionShare: { findMany: vi.fn(async () => data.shares ?? []) },
    recurringTransaction: { findMany: vi.fn(async () => data.recurrences ?? []), updateMany: vi.fn(async () => ({ count: 1 })) },
    householdIncomeBase: { findMany: vi.fn(async () => data.incomeBases ?? []) },
    budget: {
      findMany: vi.fn(async () => data.budgets ?? []),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => ({ id: 'budget-new', ...create })),
    },
    category: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => (data.customCategories ?? []).find((c) => c.id === where.id) ?? null),
      findMany: vi.fn(async () => (data.customCategories ?? []).map((c) => ({ name: 'Categoria', ...c }))),
    },
    categoryEssential: { findMany: vi.fn(async () => (data.essential ?? []).map((categoryName) => ({ categoryName }))) },
    categoryGroupAssignment: { findMany: vi.fn(async () => (data.housingGroup ?? []).map((categoryName) => ({ categoryName }))) },
    household: { findUnique: vi.fn(async () => ({ categoryGroupsSeededAt: data.groupsSeeded ? new Date() : null })) },
    reviewDismissal: {
      findMany: vi.fn(async () => data.dismissals ?? []),
      upsert: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    reviewDecision: {
      findMany: vi.fn(async () => data.decisions ?? []),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => create),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    $transaction: vi.fn(),
  };
  db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
  return { db: db as unknown as ReviewDb, transactionFind, raw: db };
}

const NOW = new Date(2026, 11, 10, 12, 0, 0); // 10 Dec 2026, local

describe('getReview reads the household and feeds the rules', () => {
  it('defaults to the current month, which is partial', async () => {
    const { db } = fakeDb({});
    const review = await getReview(db, { householdId: HH }, NOW);
    expect(review).toMatchObject({ month: '2026-12', partial: true, suggestions: [] });
  });

  it('reads the 12 months before the reviewed one up to the current month (the decisions check it), by planning month, spending rows only', async () => {
    const { db, transactionFind } = fakeDb({});
    await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const calls = transactionFind.mock.calls as unknown as Array<[{ where: Record<string, unknown> }]>;
    const reviewCall = calls.find(([arg]) => JSON.stringify(arg.where).includes('competenceMonth'));
    expect(reviewCall).toBeDefined();
    const where = JSON.stringify(reviewCall![0].where);
    expect(where).toContain('"householdId":"hh-1"');
    expect(where).toContain('"gte":"2025-11","lte":"2026-12"');
    expect(where).toContain('"isRefund":true');
  });

  it('the Pix paid to a person to settle a debt is not read as spending, like the bill it settles already is (P44 L3)', async () => {
    const { db, transactionFind } = fakeDb({});
    await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const calls = transactionFind.mock.calls as unknown as Array<[{ where: { AND: unknown[] } }]>;
    const reviewCall = calls.find(([arg]) => JSON.stringify(arg.where).includes('competenceMonth'))!;
    expect(reviewCall[0].where.AND).toContainEqual({ NOT: { type: 'EXPENSE', settlement: { isNot: null } } });
  });

  it('a reference month moves a row; people and invoice payments are passed on', async () => {
    const rows = [
      tx({ id: 'a', date: '2026-08-10', amount: dec(-200), categoryName: 'GROCERIES' }),
      tx({ id: 'b', date: '2026-09-10', amount: dec(-200), categoryName: 'GROCERIES' }),
      tx({ id: 'c', date: '2026-10-10', amount: dec(-200), categoryName: 'GROCERIES' }),
      // dated October, counts in November
      tx({ id: 'd', date: '2026-10-30', competenceMonth: '2026-11', amount: dec(-300), categoryName: 'GROCERIES' }),
      // an invoice payment never counts
      tx({ id: 'e', date: '2026-11-05', amount: dec(-900), categoryName: 'GROCERIES', invoicePaymentAccountId: 'card-1' }),
    ];
    const { db } = fakeDb({ transactions: rows });
    const review = await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const inc = review.suggestions.find((s) => s.kind === 'INCREASE');
    expect(inc).toMatchObject({ key: 'GROCERIES@2026-11', monthlyCents: 10000, transactionIds: ['d'] });
  });

  it('a category with an OWN_SHARE budget in force is measured by the own share', async () => {
    const shared = (id: string, date: string) => tx({ id, date, amount: dec(-400), categoryName: 'GROCERIES', _count: { shares: 1 } });
    const rows = [shared('a', '2026-08-05'), shared('b', '2026-09-05'), shared('c', '2026-10-05'), tx({ id: 'd', date: '2026-11-05', amount: dec(-400), categoryName: 'GROCERIES' })];
    const shares = ['a', 'b', 'c'].map((id) => ({ transactionId: id, amount: dec(200), transaction: { amount: dec(-400), categoryName: 'GROCERIES', isRefund: false } }));
    const budget = { id: 'b1', householdId: HH, categoryName: 'GROCERIES', type: 'EXPENSE', measure: 'OWN_SHARE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(500) };

    const whole = await getReview(fakeDb({ transactions: rows, shares }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(whole.suggestions.filter((s) => s.kind === 'INCREASE')).toEqual([]);
    const own = await getReview(fakeDb({ transactions: rows, shares, budgets: [budget] }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(own.suggestions.find((s) => s.kind === 'INCREASE')).toMatchObject({ key: 'GROCERIES@2026-11', monthlyCents: 20000 });
  });

  it('rows with people are not ant purchases', async () => {
    const rows = ['02', '05', '09', '12'].map((d, i) =>
      tx({ id: `p${i}`, date: `2026-11-${d}`, amount: dec(-25), description: 'Padaria', categoryName: 'FOOD', _count: { shares: i === 0 ? 1 : 0 } }),
    );
    const review = await getReview(fakeDb({ transactions: rows }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(review.suggestions.filter((s) => s.kind === 'ANT')).toEqual([]);
  });

  it('only active expense recurrences become FIXED; an income or an ended one does not', async () => {
    const rec = (over: Record<string, unknown>) => ({
      id: 'r',
      description: 'Streaming',
      categoryName: 'SUBSCRIPTIONS',
      amount: dec(39.9),
      frequency: 'MONTHLY',
      endDate: null,
      account: { name: 'Banco A' },
      ...over,
    });
    const recurrences = [
      rec({ id: 'r1' }),
      rec({ id: 'r2', description: 'Salario', categoryName: 'SALARY', amount: dec(5000) }),
      rec({ id: 'r3', description: 'Academia', endDate: utc('2026-11-30') }),
      rec({ id: 'r4', description: 'Clube', categoryName: 'CUSTOM:cat-in' }),
    ];
    const { db } = fakeDb({ recurrences, customCategories: [{ id: 'cat-in', type: 'INCOME' }] });
    const review = await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const fixed = review.suggestions.filter((s) => s.kind === 'FIXED');
    expect(fixed.map((s) => s.label)).toEqual(['Streaming']);
    expect(fixed[0]).toMatchObject({ yearlyCents: 47880 });
  });
  it('a recurrence with an end date, even a future one, is already ending: not FIXED, not in the yearly total', async () => {
    const rec = (over: Record<string, unknown>) => ({
      id: 'r', description: 'Streaming', categoryName: 'SUBSCRIPTIONS', amount: dec(39.9), frequency: 'MONTHLY', endDate: null, account: { name: 'Banco A' }, ...over,
    });
    const recurrences = [rec({ id: 'r1' }), rec({ id: 'r6', description: 'Plano antigo', amount: dec(50), endDate: utc('2026-12-31') })];
    const { db } = fakeDb({ recurrences });
    const review = await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const fixed = review.suggestions.filter((s) => s.kind === 'FIXED');
    expect(fixed.map((s) => s.label)).toEqual(['Streaming']);
    expect(review.totals.yearlyCents).toBe(47880);
  });
});

const streaming = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  description: 'Streaming',
  categoryName: 'SUBSCRIPTIONS',
  amount: dec(40),
  frequency: 'MONTHLY',
  endDate: null,
  account: { name: 'Banco A' },
  ...over,
});

describe('dismissals and decisions', () => {
  it('dismissed and decided suggestions are hidden from the month', async () => {
    const recurrences = [streaming(), streaming({ id: 'r2', description: 'Academia', amount: dec(90) })];
    const { db } = fakeDb({
      recurrences,
      dismissals: [{ kind: 'FIXED', key: 'academia' }],
      decisions: [{ kind: 'FIXED', key: 'streaming', label: 'Streaming', categoryName: 'SUBSCRIPTIONS', decidedMonth: '2026-08', monthlyCents: 4000, recurrenceId: 'r1' }],
    });
    const review = await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    expect(review.suggestions).toEqual([]);
    expect(review.hiddenCount).toBe(2);
  });

  it('the review carries each decision with its check and the realized total', async () => {
    const rows = [tx({ id: 'x', date: '2026-10-10', description: 'Streaming', amount: dec(-40) })];
    const { db } = fakeDb({
      transactions: rows,
      decisions: [{ kind: 'FIXED', key: 'streaming', label: 'Streaming', categoryName: 'SUBSCRIPTIONS', decidedMonth: '2026-08', monthlyCents: 4000, recurrenceId: null }],
    });
    const review = await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    expect(review.decisions).toHaveLength(1);
    expect(review.decisions[0]).toMatchObject({ status: 'RETURNED', returnedMonth: '2026-10', confirmedMonths: 1, realizedCents: 4000 });
    expect(review.totals.realizedCents).toBe(4000);
  });

  it('a decision older than the 12-month window still reads its months', async () => {
    const { db, transactionFind } = fakeDb({
      decisions: [{ kind: 'FIXED', key: 'streaming', label: 'S', categoryName: null, decidedMonth: '2025-06', monthlyCents: 100, recurrenceId: null }],
    });
    await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const where = JSON.stringify((transactionFind.mock.calls as unknown as Array<[{ where: unknown }]>).map(([a]) => a.where));
    expect(where).toContain('"gte":"2025-06"');
  });

  it('dismiss and undismiss write only in the household', async () => {
    const { db, raw } = fakeDb({});
    await dismiss(db, { householdId: HH, kind: 'NEW', key: 'loja nova' });
    expect(raw.reviewDismissal.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { householdId_kind_key: { householdId: HH, kind: 'NEW', key: 'loja nova' } },
      create: { householdId: HH, kind: 'NEW', key: 'loja nova' },
    }));
    await undismiss(db, { householdId: HH, kind: 'NEW', key: 'loja nova' });
    expect(raw.reviewDismissal.deleteMany).toHaveBeenCalledWith({ where: { householdId: HH, kind: 'NEW', key: 'loja nova' } });
  });

  it('Cancelei on a recurrence: the decision takes the numbers of the suggestion and ends the recurrence, together', async () => {
    const { db, raw } = fakeDb({ recurrences: [streaming()] });
    const saved = await decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-11', endRecurrence: true }, NOW);
    expect(raw.$transaction).toHaveBeenCalledTimes(1);
    expect(raw.recurringTransaction.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', householdId: HH }, data: { isActive: false } });
    expect(raw.reviewDecision.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { householdId_kind_key: { householdId: HH, kind: 'FIXED', key: 'streaming' } },
      create: expect.objectContaining({ householdId: HH, label: 'Streaming', categoryName: 'SUBSCRIPTIONS', decidedMonth: '2026-12', monthlyCents: 4000, recurrenceId: 'r1' }),
    }));
    expect(saved).toMatchObject({ kind: 'FIXED', key: 'streaming', status: 'PENDING', endedRecurrence: true });
  });

  it('Cancelei without ending keeps the recurrence, but still remembers which one it was (for the check)', async () => {
    const { db, raw } = fakeDb({ recurrences: [streaming()] });
    const saved = await decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-11', endRecurrence: false }, NOW);
    expect(raw.recurringTransaction.updateMany).not.toHaveBeenCalled();
    expect(raw.reviewDecision.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ recurrenceId: 'r1' }) }));
    expect(saved).toMatchObject({ endedRecurrence: false });
  });

  it('the decided month is the current one, whatever month was reviewed: an old month cannot inflate the saving', async () => {
    const { db, raw } = fakeDb({ recurrences: [streaming()] });
    await decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-01', endRecurrence: false }, NOW);
    expect(raw.reviewDecision.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ decidedMonth: '2026-12' }) }));
  });

  it('a future month or one older than 12 months is refused', async () => {
    const { db, raw } = fakeDb({ recurrences: [streaming()] });
    await expect(decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2027-01', endRecurrence: false }, NOW)).rejects.toMatchObject({ statusCode: 400 });
    await expect(decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2025-11', endRecurrence: false }, NOW)).rejects.toMatchObject({ statusCode: 400 });
    expect(raw.reviewDecision.upsert).not.toHaveBeenCalled();
  });

  it('a second Cancelei on the same suggestion changes nothing and answers the stored decision', async () => {
    const stored = { kind: 'FIXED', key: 'streaming', label: 'Streaming', categoryName: 'SUBSCRIPTIONS', decidedMonth: '2026-09', monthlyCents: 4000, recurrenceId: 'r1' };
    const { db, raw } = fakeDb({ recurrences: [], decisions: [stored] });
    const saved = await decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-12', endRecurrence: true }, NOW);
    expect(raw.reviewDecision.upsert).not.toHaveBeenCalled();
    expect(raw.recurringTransaction.updateMany).not.toHaveBeenCalled();
    expect(saved).toMatchObject({ decidedMonth: '2026-09', status: 'CONFIRMED', confirmedMonths: 2, endedRecurrence: false });
  });

  it('a suggestion that costs nothing cannot be cancelled', async () => {
    const { db, raw } = fakeDb({ recurrences: [streaming({ amount: dec(0) })] });
    await expect(decide(db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-12', endRecurrence: false }, NOW)).rejects.toMatchObject({ statusCode: 400 });
    expect(raw.reviewDecision.upsert).not.toHaveBeenCalled();
  });

  it('Cancelei on an ANT habit stores the month total there as the monthly cost', async () => {
    const rows = ['02', '05', '09', '12'].map((d, i) =>
      tx({ id: `p${i}`, date: `2026-11-${d}`, amount: dec(-25), description: 'Padaria', categoryName: 'FOOD' }),
    );
    const { db, raw } = fakeDb({ transactions: rows });
    await decide(db, { householdId: HH, kind: 'ANT', key: 'padaria', month: '2026-11', endRecurrence: false }, NOW);
    expect(raw.reviewDecision.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ monthlyCents: 10000, label: 'Padaria' }) }));
  });

  it('Cancelei only on FIXED and ANT, and only on a suggestion that exists', async () => {
    const { db, raw } = fakeDb({});
    await expect(decide(db, { householdId: HH, kind: 'INCREASE', key: 'X@2026-11', month: '2026-11', endRecurrence: false }, NOW)).rejects.toMatchObject({ statusCode: 400 });
    await expect(decide(db, { householdId: HH, kind: 'FIXED', key: 'nada', month: '2026-11', endRecurrence: false }, NOW)).rejects.toMatchObject({ statusCode: 404 });
    expect(raw.reviewDecision.upsert).not.toHaveBeenCalled();
  });

  it('undoing a decision deletes it in the household and leaves the recurrence as it is', async () => {
    const { db, raw } = fakeDb({});
    await undecide(db, { householdId: HH, kind: 'FIXED', key: 'streaming' });
    expect(raw.reviewDecision.deleteMany).toHaveBeenCalledWith({ where: { householdId: HH, kind: 'FIXED', key: 'streaming' } });
    expect(raw.recurringTransaction.updateMany).not.toHaveBeenCalled();
  });
});

describe('reduceCategory (L4): a budget with a starting point', () => {
  // FOOD: R$ 200, 220 and 180 in Aug-Oct (average R$ 200), R$ 400 in November
  const food = () => [
    tx({ id: 'f1', date: '2026-08-10', categoryName: 'FOOD', amount: dec(-200) }),
    tx({ id: 'f2', date: '2026-09-10', categoryName: 'FOOD', amount: dec(-220) }),
    tx({ id: 'f3', date: '2026-10-10', categoryName: 'FOOD', amount: dec(-180) }),
    tx({ id: 'f4', date: '2026-11-10', categoryName: 'FOOD', amount: dec(-400) }),
  ];
  type Upsert = { where: { householdId_categoryName_month: { householdId: string; categoryName: string; month: Date } }; create: Record<string, unknown>; update: Record<string, unknown> };

  it('sets the budget of the category from the current month: average minus the percent, keeping the average as reference', async () => {
    const { db, raw } = fakeDb({ transactions: food() });
    const result = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10 }, NOW);
    expect(result).toMatchObject({ categoryName: 'FOOD', baselineCents: 20000, baselineMonths: ['2026-08', '2026-09', '2026-10'], limitCents: 18000, startMonth: '2026-12', percent: 10 });
    const [arg] = raw.budget.upsert.mock.calls[0] as unknown as [Upsert];
    expect(arg.where.householdId_categoryName_month).toEqual({ householdId: HH, categoryName: 'FOOD', month: utc('2026-12-01') });
    expect(arg.create).toMatchObject({ householdId: HH, categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', monthlyLimit: 180, referenceAmount: 200, month: utc('2026-12-01') });
    // P27 L6: a fixed amount wins, so the percentage of the budget being replaced is cleared
    expect(arg.update).toEqual({ monthlyLimit: 180, referenceAmount: 200, endMonth: null, incomeSharePercent: null });
    expect(arg.create).toMatchObject({ incomeSharePercent: null });
  });

  it('keeps the measure of the budget already in force for the category', async () => {
    const budgets = [{ id: 'b-old', categoryName: 'FOOD', type: 'EXPENSE', measure: 'OWN_SHARE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(500) }];
    const { db, raw } = fakeDb({ transactions: food(), budgets });
    await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 20 }, NOW);
    const [arg] = raw.budget.upsert.mock.calls[0] as unknown as [Upsert];
    expect(arg.create).toMatchObject({ measure: 'OWN_SHARE' });
  });

  it('P27 L6: reducing a category whose ceiling is a percentage writes a fixed amount and clears the percentage', async () => {
    const budgets = [{ id: 'b-share', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-12-01'), endMonth: null, monthlyLimit: dec(0), incomeSharePercent: dec(5) }];
    const incomeBases = [{ month: utc('2026-12-01'), amount: dec(5000) }]; // typed for the current month (December)
    const { db, raw } = fakeDb({ transactions: food(), budgets, incomeBases });
    await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10 }, NOW);
    const [arg] = raw.budget.upsert.mock.calls[0] as unknown as [Upsert];
    expect(arg.update).toMatchObject({ monthlyLimit: 180, incomeSharePercent: null });
  });

  it('P27 L6: the current limit it compares with is the one the percentage resolves to this month', async () => {
    // 5% of R$ 5.000 = R$ 250 in force; the reduction (R$ 180) is lower, so nothing needs confirming
    const budgets = [{ id: 'b-share', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(0), incomeSharePercent: dec(5) }];
    const incomeBases = [{ month: utc('2026-12-01'), amount: dec(5000) }]; // typed for the current month (December)
    const { db } = fakeDb({ transactions: food(), budgets, incomeBases });
    const preview = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(preview).toMatchObject({ currentLimitCents: 25000, higherThanCurrent: false });
    // without a base the current limit is unknown, never R$ 0
    const none = await reduceCategory(fakeDb({ transactions: food(), budgets }).db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(none).toMatchObject({ currentLimitCents: null, higherThanCurrent: false });
  });

  it('a new budget (the category had none) takes the measure the other budgets have (P39 L1)', async () => {
    const budgets = [{ id: 'b-1', categoryName: 'TRANSPORT', type: 'EXPENSE', measure: 'OWN_SHARE', month: utc('2026-10-01'), endMonth: null, monthlyLimit: dec(300) }];
    const { db, raw } = fakeDb({ transactions: food(), budgets });
    await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10 }, NOW);
    const [arg] = raw.budget.upsert.mock.calls[0] as unknown as [Upsert];
    expect(arg.create).toMatchObject({ categoryName: 'FOOD', measure: 'OWN_SHARE' });
    // and without any budget anywhere it stays WHOLE
    const none = fakeDb({ transactions: food() });
    await reduceCategory(none.db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10 }, NOW);
    expect((none.raw.budget.upsert.mock.calls[0] as unknown as [Upsert])[0].create).toMatchObject({ measure: 'WHOLE' });
  });

  it('hides the INCREASE suggestion of that category and month: it was acted on', async () => {
    const { db, raw } = fakeDb({ transactions: food() });
    await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10 }, NOW);
    expect(raw.reviewDismissal.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { householdId_kind_key: { householdId: HH, kind: 'INCREASE', key: 'FOOD@2026-11' } } }));
    expect(raw.$transaction).toHaveBeenCalled();
  });

  it('a budget in force with a LOWER limit is not raised without confirmation: the answer says so and nothing is written', async () => {
    const budgets = [{ id: 'b-old', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(150) }];
    const { db, raw } = fakeDb({ transactions: food(), budgets });
    await expect(reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10 }, NOW)).rejects.toThrow(/lower/i);
    expect(raw.budget.upsert).not.toHaveBeenCalled();
    const raised = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, confirmHigher: true }, NOW);
    expect(raised).toMatchObject({ limitCents: 18000, currentLimitCents: 15000, higherThanCurrent: true });
    expect(raw.budget.upsert).toHaveBeenCalledTimes(1);
  });

  it('the preview (dryRun) answers the numbers and the current limit without writing anything', async () => {
    const budgets = [{ id: 'b-old', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(150) }];
    const { db, raw } = fakeDb({ transactions: food(), budgets });
    const preview = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 30, dryRun: true }, NOW);
    expect(preview).toMatchObject({ baselineCents: 20000, limitCents: 14000, currentLimitCents: 15000, higherThanCurrent: false, budgetId: null });
    expect(raw.$transaction).not.toHaveBeenCalled();
    const none = await reduceCategory(fakeDb({ transactions: food() }).db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(none).toMatchObject({ currentLimitCents: null, higherThanCurrent: false });
  });

  it('a budget of the category already set for a LATER month would take over again: the preview says when, saving refuses', async () => {
    const budgets = [{ id: 'b-future', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2027-02-01'), endMonth: null, monthlyLimit: dec(800) }];
    const { db, raw } = fakeDb({ transactions: food(), budgets });
    const preview = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(preview).toMatchObject({ laterBudgetMonth: '2027-02' });
    await expect(reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, confirmHigher: true }, NOW)).rejects.toThrow(/2027-02/);
    expect(raw.budget.upsert).not.toHaveBeenCalled();
    const none = await reduceCategory(fakeDb({ transactions: food() }).db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(none).toMatchObject({ laterBudgetMonth: null });
  });

  it('the average is measured like the budget in force TODAY, even when the reviewed month had another measure', async () => {
    // FOOD measured by the whole amount until November, by the own share from December on; R$ 50 of each R$ 200 is owed back
    const rows = [
      tx({ id: 'f1', date: '2026-08-10', categoryName: 'FOOD', amount: dec(-200), _count: { shares: 1 } }),
      tx({ id: 'f2', date: '2026-09-10', categoryName: 'FOOD', amount: dec(-200), _count: { shares: 1 } }),
      tx({ id: 'f3', date: '2026-10-10', categoryName: 'FOOD', amount: dec(-200), _count: { shares: 1 } }),
    ];
    const shares = ['f1', 'f2', 'f3'].map((id) => ({ transactionId: id, amount: dec(50), transaction: { amount: dec(-200), categoryName: 'FOOD', isRefund: false } }));
    const budgets = [
      { id: 'b-1', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(900) },
      { id: 'b-2', categoryName: 'FOOD', type: 'EXPENSE', measure: 'OWN_SHARE', month: utc('2026-12-01'), endMonth: null, monthlyLimit: dec(900) },
    ];
    const { db } = fakeDb({ transactions: rows, shares, budgets });
    const preview = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 0, dryRun: true }, NOW);
    expect(preview.baselineCents).toBe(15000);
  });

  it('answers, not fails, for a category whose average is zero: the preview and the save say there is no starting point and write nothing (P39 L1)', async () => {
    // SHOPPING never had spending in Aug-Oct: "Reduzir" used to answer 400 and the screen said "Não foi possível salvar"
    const { db, raw } = fakeDb({ transactions: food() });
    const preview = await reduceCategory(db, { householdId: HH, categoryName: 'SHOPPING', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(preview).toMatchObject({ categoryName: 'SHOPPING', noBaseline: true, baselineCents: 0, baselineMonths: [], limitCents: 0, higherThanCurrent: false, budgetId: null });
    const saved = await reduceCategory(db, { householdId: HH, categoryName: 'SHOPPING', month: '2026-11', percent: 10 }, NOW);
    expect(saved).toMatchObject({ noBaseline: true, budgetId: null });
    expect(raw.budget.upsert).not.toHaveBeenCalled();
    expect(raw.reviewDismissal.upsert).not.toHaveBeenCalled();
    // a category with a starting point says so
    const ok = await reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true }, NOW);
    expect(ok.noBaseline).toBe(false);
  });

  it('refuses an income category, the general budget and a month out of range', async () => {
    const { db } = fakeDb({ transactions: food(), customCategories: [{ id: 'cat-income', type: 'INCOME' }] });
    await expect(reduceCategory(db, { householdId: HH, categoryName: 'SALARY', month: '2026-11', percent: 10 }, NOW)).rejects.toThrow(/expense/i);
    await expect(reduceCategory(db, { householdId: HH, categoryName: 'GENERAL', month: '2026-11', percent: 10 }, NOW)).rejects.toThrow(/expense/i);
    await expect(reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2027-01', percent: 10 }, NOW)).rejects.toThrow(/month/i);
    await expect(reduceCategory(db, { householdId: HH, categoryName: 'FOOD', month: '2025-10', percent: 10 }, NOW)).rejects.toThrow(/month/i);
  });
});

describe('essential categories (P39 L2): what "where to cut" reads from the household', () => {
  const rent = () => ({ id: 'r-rent', description: 'Aluguel', categoryName: 'HOUSING', amount: dec(1500), frequency: 'MONTHLY', endDate: null, account: { name: 'Banco A' } });

  it('a category marked essential leaves the yearly saving', async () => {
    const { db } = fakeDb({ recurrences: [rent(), streaming()], essential: ['HOUSING'] });
    const review = await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    expect(review.totals.yearlyCents).toBe(4000 * 12);
    expect(review.suggestions.find((s) => s.label === 'Aluguel')).toMatchObject({ essential: true });
  });

  it('a category of the housing group leaves it too, even unmarked', async () => {
    const { db } = fakeDb({ recurrences: [rent(), streaming()], groupsSeeded: true, housingGroup: ['HOUSING'] });
    expect((await getReview(db, { householdId: HH, month: '2026-11' }, NOW)).totals.yearlyCents).toBe(4000 * 12);
  });

  it('a household that never opened the groups still has housing out (the default Casa group stands in)', async () => {
    const { db, raw } = fakeDb({ recurrences: [rent(), streaming()] });
    expect((await getReview(db, { householdId: HH, month: '2026-11' }, NOW)).totals.yearlyCents).toBe(4000 * 12);
    expect(raw.categoryGroupAssignment.findMany).not.toHaveBeenCalled();
  });

  it('nothing is marked and the household has housing in no group: everything is cuttable', async () => {
    const { db } = fakeDb({ recurrences: [{ ...rent(), categoryName: 'SHOPPING' }, streaming()], groupsSeeded: true });
    expect((await getReview(db, { householdId: HH, month: '2026-11' }, NOW)).totals.yearlyCents).toBe((1500 * 100 + 4000) * 12);
  });

  it('"Cancelei" on an essential charge is refused: it can only be renegotiated', async () => {
    const { db, raw } = fakeDb({ recurrences: [rent()], essential: ['HOUSING'] });
    await expect(decide(db, { householdId: HH, kind: 'FIXED', key: 'aluguel', month: '2026-11', endRecurrence: true }, NOW)).rejects.toMatchObject({ statusCode: 400 });
    expect(raw.reviewDecision.upsert).not.toHaveBeenCalled();
    expect(raw.recurringTransaction.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * P49 ticket 13: every refusal of the review ("Cancelei" and "Reduzir") carries its own code, with the same English
 * sentence and the same status as before. A month the sentence names goes in `params`. Invented data only.
 */
describe('P49 ticket 13: the refusals of the review carry their own code', () => {
  const food = () => ['08', '09', '10'].map((m, i) => tx({ id: `f${i}`, date: `2026-${m}-10`, categoryName: 'FOOD', amount: dec(-200) }));
  const rent = () => ({ id: 'r-rent', description: 'Aluguel', categoryName: 'HOUSING', amount: dec(1500), frequency: 'MONTHLY', endDate: null, account: { name: 'Banco A' } });
  const decideIn = (data: Parameters<typeof fakeDb>[0], over: Record<string, unknown>) =>
    decide(fakeDb(data).db, { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-11', endRecurrence: false, ...over } as never, NOW);
  const reduceIn = (data: Parameters<typeof fakeDb>[0], over: Record<string, unknown>) =>
    reduceCategory(fakeDb(data).db, { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, ...over } as never, NOW);
  const RANGE = 'The reviewed month must be between 2025-12 and 2026-12';
  const cases: Array<[string, string, string, () => Promise<unknown>, Record<string, unknown>?]> = [
    ['Cancelei on a kind that is not FIXED or ANT', 'REVIEW_KIND_NOT_CANCELLABLE', 'Only FIXED and ANT suggestions can be marked as cancelled', () => decideIn({}, { kind: 'INCREASE', key: 'X@2026-11' })],
    ['Cancelei on a future month', 'REVIEW_MONTH_OUT_OF_RANGE', RANGE, () => decideIn({ recurrences: [streaming()] }, { month: '2027-01' }), { from: '2025-12', to: '2026-12' }],
    ['Cancelei on an essential charge', 'REVIEW_ESSENTIAL_NOT_CANCELLABLE', 'This is an essential category: it can be renegotiated, not marked as cancelled', () =>
      decideIn({ recurrences: [rent()], essential: ['HOUSING'] }, { key: 'aluguel', endRecurrence: true })],
    ['Cancelei on a suggestion that costs nothing', 'REVIEW_NOTHING_TO_CANCEL', 'This suggestion costs nothing: there is nothing to cancel', () =>
      decideIn({ recurrences: [streaming({ amount: dec(0) })] }, { month: '2026-12' })],
    ['Reduzir on a month older than 12 months', 'REVIEW_MONTH_OUT_OF_RANGE', RANGE, () => reduceIn({ transactions: food() }, { month: '2025-10' }), { from: '2025-12', to: '2026-12' }],
    ['Reduzir on an income category', 'REVIEW_REDUCE_ONLY_EXPENSE', 'Only an expense category can be reduced', () => reduceIn({ transactions: food() }, { categoryName: 'SALARY' })],
    ['Reduzir when a later budget would take over', 'REVIEW_LATER_BUDGET', 'A budget of this category already starts in 2027-02 and would take over from then on: change that one instead', () =>
      reduceIn({ transactions: food(), budgets: [{ id: 'b-future', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2027-02-01'), endMonth: null, monthlyLimit: dec(800) }] }, { confirmHigher: true }),
    { month: '2027-02' }],
    ['Reduzir above a lower budget without confirming', 'REVIEW_RAISE_NEEDS_CONFIRM', 'The budget in force has a lower limit than the reduction: confirm to raise it', () =>
      reduceIn({ transactions: food(), budgets: [{ id: 'b-old', categoryName: 'FOOD', type: 'EXPENSE', measure: 'WHOLE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(150) }] }, {})],
  ];

  it.each(cases)('%s: %s', async (_label, code, message, run, params) => {
    const error = await run().then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as Record<string, unknown>);
    expect(error).toMatchObject({ code, statusCode: 400, message });
    expect(error.params).toEqual(params);
  });
});
