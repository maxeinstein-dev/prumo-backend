import { describe, expect, it, vi } from 'vitest';
import { decide, dismiss, getReview, undecide, undismiss, type ReviewDb } from './review.service.js';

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
  customCategories?: Array<{ id: string; type: string }>;
  dismissals?: Array<{ kind: string; key: string }>;
  decisions?: Array<Record<string, unknown>>;
}) {
  const transactionFind = vi.fn(async () => data.transactions ?? []);
  const db = {
    account: { findMany: vi.fn(async () => [{ id: 'acc-1', name: 'Banco A' }]) },
    transaction: { findMany: transactionFind },
    transactionShare: { findMany: vi.fn(async () => data.shares ?? []) },
    recurringTransaction: { findMany: vi.fn(async () => data.recurrences ?? []), updateMany: vi.fn(async () => ({ count: 1 })) },
    budget: { findMany: vi.fn(async () => data.budgets ?? []) },
    category: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => (data.customCategories ?? []).find((c) => c.id === where.id) ?? null) },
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
    const shared = (id: string, date: string) => tx({ id, date, amount: dec(-400), categoryName: 'HOUSING', _count: { shares: 1 } });
    const rows = [shared('a', '2026-08-05'), shared('b', '2026-09-05'), shared('c', '2026-10-05'), tx({ id: 'd', date: '2026-11-05', amount: dec(-400), categoryName: 'HOUSING' })];
    const shares = ['a', 'b', 'c'].map((id) => ({ transactionId: id, amount: dec(200), transaction: { amount: dec(-400), categoryName: 'HOUSING', isRefund: false } }));
    const budget = { id: 'b1', householdId: HH, categoryName: 'HOUSING', type: 'EXPENSE', measure: 'OWN_SHARE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(500) };

    const whole = await getReview(fakeDb({ transactions: rows, shares }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(whole.suggestions.filter((s) => s.kind === 'INCREASE')).toEqual([]);
    const own = await getReview(fakeDb({ transactions: rows, shares, budgets: [budget] }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(own.suggestions.find((s) => s.kind === 'INCREASE')).toMatchObject({ key: 'HOUSING@2026-11', monthlyCents: 20000 });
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
