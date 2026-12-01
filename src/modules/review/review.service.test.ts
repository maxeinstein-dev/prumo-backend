import { describe, expect, it, vi } from 'vitest';
import { getReview, type ReviewDb } from './review.service.js';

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
}) {
  const transactionFind = vi.fn(async () => data.transactions ?? []);
  const db = {
    account: { findMany: vi.fn(async () => [{ id: 'acc-1', name: 'Banco A' }]) },
    transaction: { findMany: transactionFind },
    transactionShare: { findMany: vi.fn(async () => data.shares ?? []) },
    recurringTransaction: { findMany: vi.fn(async () => data.recurrences ?? []) },
    budget: { findMany: vi.fn(async () => data.budgets ?? []) },
    category: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => (data.customCategories ?? []).find((c) => c.id === where.id) ?? null) },
  };
  return { db: db as unknown as ReviewDb, transactionFind };
}

const NOW = new Date(2026, 11, 10, 12, 0, 0); // 10 Dec 2026, local

describe('getReview reads the household and feeds the rules', () => {
  it('defaults to the current month, which is partial', async () => {
    const { db } = fakeDb({});
    const review = await getReview(db, { householdId: HH }, NOW);
    expect(review).toMatchObject({ month: '2026-12', partial: true, suggestions: [] });
  });

  it('reads the reviewed month and the 12 before it, by planning month, spending rows only', async () => {
    const { db, transactionFind } = fakeDb({});
    await getReview(db, { householdId: HH, month: '2026-11' }, NOW);
    const calls = transactionFind.mock.calls as unknown as Array<[{ where: Record<string, unknown> }]>;
    const reviewCall = calls.find(([arg]) => JSON.stringify(arg.where).includes('competenceMonth'));
    expect(reviewCall).toBeDefined();
    const where = JSON.stringify(reviewCall![0].where);
    expect(where).toContain('"householdId":"hh-1"');
    expect(where).toContain('"gte":"2025-11","lte":"2026-11"');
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
    expect(inc).toMatchObject({ key: 'GROCERIES', monthlyCents: 10000, transactionIds: ['d'] });
  });

  it('a category with an OWN_SHARE budget in force is measured by the own share', async () => {
    const shared = (id: string, date: string) => tx({ id, date, amount: dec(-400), categoryName: 'HOUSING', _count: { shares: 1 } });
    const rows = [shared('a', '2026-08-05'), shared('b', '2026-09-05'), shared('c', '2026-10-05'), tx({ id: 'd', date: '2026-11-05', amount: dec(-400), categoryName: 'HOUSING' })];
    const shares = ['a', 'b', 'c'].map((id) => ({ transactionId: id, amount: dec(200), transaction: { amount: dec(-400), categoryName: 'HOUSING', isRefund: false } }));
    const budget = { id: 'b1', householdId: HH, categoryName: 'HOUSING', type: 'EXPENSE', measure: 'OWN_SHARE', month: utc('2026-01-01'), endMonth: null, monthlyLimit: dec(500) };

    const whole = await getReview(fakeDb({ transactions: rows, shares }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(whole.suggestions.filter((s) => s.kind === 'INCREASE')).toEqual([]);
    const own = await getReview(fakeDb({ transactions: rows, shares, budgets: [budget] }).db, { householdId: HH, month: '2026-11' }, NOW);
    expect(own.suggestions.find((s) => s.kind === 'INCREASE')).toMatchObject({ key: 'HOUSING', monthlyCents: 20000 });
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
