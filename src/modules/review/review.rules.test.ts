import { describe, expect, it } from 'vitest';
import {
  ANT_MAX_CENTS,
  ANT_MIN_COUNT,
  ANT_MIN_TOTAL_CENTS,
  DUPLICATE_MAX_DAYS,
  DUPLICATE_MIN_CENTS,
  INCREASE_MIN_CENTS,
  INCREASE_MIN_RATIO,
  NEW_MIN_CENTS,
  buildReview,
  categoryBaseline,
  reductionLimitCents,
  type ReviewCandidate,
  type ReviewInput,
  type ReviewRecurrence,
  type ReviewRow,
} from './review.rules.js';

// Every value below is invented.
let seq = 0;
function row(over: Partial<ReviewRow> & { date: string }): ReviewRow {
  seq += 1;
  return {
    id: `t${seq}`,
    type: 'EXPENSE',
    isRefund: false,
    accountId: 'acc-1',
    description: 'Loja Exemplo',
    categoryName: 'SHOPPING',
    amountCents: 1000,
    month: over.date.slice(0, 7),
    paid: true,
    installment: false,
    invoicePayment: false,
    hasPeople: false,
    theirShare: null,
    ...over,
  };
}

function input(over: Partial<ReviewInput>): ReviewInput {
  return {
    month: '2026-11',
    today: '2026-12-01',
    rows: [],
    recurrences: [],
    candidates: [],
    ownShareCategories: new Set(),
    hidden: new Set(),
    ...over,
  };
}

const kinds = (review: ReturnType<typeof buildReview>, kind: string) => review.suggestions.filter((s) => s.kind === kind);

describe('limits are the plan starting points (P26)', () => {
  it('keeps the FinAssist numbers as named constants', () => {
    expect(INCREASE_MIN_CENTS).toBe(5000);
    expect(INCREASE_MIN_RATIO).toBe(0.2);
    expect([ANT_MAX_CENTS, ANT_MIN_COUNT, ANT_MIN_TOTAL_CENTS]).toEqual([4000, 4, 8000]);
    expect([DUPLICATE_MIN_CENTS, DUPLICATE_MAX_DAYS]).toEqual([500, 3]);
    expect(NEW_MIN_CENTS).toBe(10000);
  });
});

describe('INCREASE: a category well above its recent average', () => {
  const history = (category: string, cents: number) => [
    row({ date: '2026-08-10', categoryName: category, amountCents: cents, description: 'Mercado A' }),
    row({ date: '2026-09-10', categoryName: category, amountCents: cents, description: 'Mercado A' }),
    row({ date: '2026-10-10', categoryName: category, amountCents: cents, description: 'Mercado A' }),
  ];

  it('average 200 and 300 in the month: an increase of 100 a month, 1200 a year', () => {
    const review = buildReview(input({
      rows: [...history('GROCERIES', 20000), row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 30000, description: 'Mercado A' })],
    }));
    const [s] = kinds(review, 'INCREASE');
    expect(s).toMatchObject({ key: 'GROCERIES@2026-11', categoryName: 'GROCERIES', monthlyCents: 10000, yearlyCents: 120000, oneOffCents: null });
    expect(s!.detail).toMatchObject({ baselineCents: 20000, currentCents: 30000, baselineMonths: ['2026-08', '2026-09', '2026-10'] });
  });

  it('230 over 200 is only 15%: no suggestion', () => {
    const review = buildReview(input({
      rows: [...history('GROCERIES', 20000), row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 23000 })],
    }));
    expect(kinds(review, 'INCREASE')).toEqual([]);
  });

  it('a big amount with a small ratio (1000 to 1100, 10%) is not enough: needs 20%', () => {
    const review = buildReview(input({
      rows: [...history('HOUSING', 100000), row({ date: '2026-11-10', categoryName: 'HOUSING', amountCents: 110000 })],
    }));
    expect(kinds(review, 'INCREASE')).toEqual([]);
  });

  it('a big ratio on a small amount (20 to 60) is not enough: needs 50 reais of difference', () => {
    const review = buildReview(input({
      rows: [...history('PETS', 2000), row({ date: '2026-11-10', categoryName: 'PETS', amountCents: 6000 })],
    }));
    expect(kinds(review, 'INCREASE')).toEqual([]);
  });

  it('a month of the household with no spending in the category counts as zero in the average', () => {
    const rows = [
      row({ date: '2026-08-10', categoryName: 'GROCERIES', amountCents: 30000 }),
      row({ date: '2026-09-10', categoryName: 'HEALTH', amountCents: 1000 }),
      row({ date: '2026-10-10', categoryName: 'GROCERIES', amountCents: 30000 }),
      row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 30000 }),
    ];
    const [s] = kinds(buildReview(input({ rows })), 'INCREASE');
    expect(s).toMatchObject({ key: 'GROCERIES@2026-11', monthlyCents: 10000 });
  });

  it('only months before the reviewed one, at most three, form the average', () => {
    const rows = [
      row({ date: '2026-07-10', categoryName: 'GROCERIES', amountCents: 90000 }),
      ...history('GROCERIES', 20000),
      row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 30000 }),
      row({ date: '2026-12-01', categoryName: 'GROCERIES', amountCents: 90000 }),
    ];
    const [s] = kinds(buildReview(input({ rows })), 'INCREASE');
    expect(s!.detail).toMatchObject({ baselineCents: 20000, currentCents: 30000 });
  });

  it('with no earlier month of data there is nothing to compare', () => {
    const review = buildReview(input({ rows: [row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 90000 })] }));
    expect(kinds(review, 'INCREASE')).toEqual([]);
  });

  it('a refund lowers the spending of its category, like the budget', () => {
    const rows = [
      ...history('GROCERIES', 20000),
      row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 30000 }),
      row({ date: '2026-11-12', categoryName: 'GROCERIES', amountCents: 6000, type: 'INCOME', isRefund: true }),
    ];
    expect(kinds(buildReview(input({ rows })), 'INCREASE')).toEqual([]);
  });

  it('the planning month (reference month) decides where a row counts, not its date', () => {
    const rows = [
      ...history('GROCERIES', 20000),
      row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-10-28', month: '2026-11', categoryName: 'GROCERIES', amountCents: 10000 }),
    ];
    const [s] = kinds(buildReview(input({ rows })), 'INCREASE');
    expect(s!.detail).toMatchObject({ currentCents: 30000 });
  });

  it('a category measured by the own share (its budget) leaves out what other people owe', () => {
    const shared = (date: string) =>
      row({ date, categoryName: 'HOUSING', amountCents: 40000, theirShare: { theirCents: 20000, amountCents: 40000 } });
    const rows = [shared('2026-08-05'), shared('2026-09-05'), shared('2026-10-05'), row({ date: '2026-11-05', categoryName: 'HOUSING', amountCents: 40000 })];
    // Whole: 400 → 400, no increase. Own share: 200 → 400, increase of 200.
    expect(kinds(buildReview(input({ rows })), 'INCREASE')).toEqual([]);
    const [s] = kinds(buildReview(input({ rows, ownShareCategories: new Set(['HOUSING']) })), 'INCREASE');
    expect(s).toMatchObject({ monthlyCents: 20000 });
  });
});

describe('what never enters the review (same rule as the budget, minus the aportes)', () => {
  it('transfers, aportes, card invoice payments and income are left out', () => {
    const big = (over: Partial<ReviewRow> & { date: string }) => row({ amountCents: 90000, categoryName: 'OTHER_EXPENSES', ...over });
    const rows = [
      row({ date: '2026-10-10', categoryName: 'OTHER_EXPENSES', amountCents: 1000 }),
      big({ date: '2026-11-03', type: 'TRANSFER', description: 'Aporte XP' }),
      big({ date: '2026-11-04', invoicePayment: true, description: 'Pagamento fatura' }),
      big({ date: '2026-11-05', type: 'INCOME', description: 'Salario' }),
    ];
    const review = buildReview(input({ rows }));
    expect(review.suggestions).toEqual([]);
  });
});

describe('FIXED: recurrences and detected monthly charges', () => {
  const rec = (over: Partial<ReviewRecurrence>): ReviewRecurrence => ({
    id: 'r1',
    description: 'Streaming Exemplo',
    categoryName: 'SUBSCRIPTIONS',
    amountCents: 3990,
    frequency: 'MONTHLY',
    accountName: 'Banco A',
    ...over,
  });

  it('a monthly subscription of 39.90 costs 478.80 a year', () => {
    const [s] = kinds(buildReview(input({ recurrences: [rec({})] })), 'FIXED');
    expect(s).toMatchObject({ key: 'streaming exemplo', label: 'Streaming Exemplo', monthlyCents: 3990, yearlyCents: 47880 });
    expect(s!.detail).toMatchObject({ source: 'recurrence', recurrenceId: 'r1', frequency: 'MONTHLY' });
  });

  it('a yearly charge counts its twelfth per month', () => {
    const [s] = kinds(buildReview(input({ recurrences: [rec({ frequency: 'YEARLY', amountCents: 120000 })] })), 'FIXED');
    expect(s).toMatchObject({ monthlyCents: 10000, yearlyCents: 120000 });
  });

  it('a weekly charge counts 52 times a year', () => {
    const [s] = kinds(buildReview(input({ recurrences: [rec({ frequency: 'WEEKLY', amountCents: 1000 })] })), 'FIXED');
    expect(s).toMatchObject({ yearlyCents: 52000, monthlyCents: 4333 });
  });

  it('two recurrences with the same description (two accounts) are two charges, not one', () => {
    const recurrences = [rec({ id: 'r1' }), rec({ id: 'r2', accountName: 'Banco B' })];
    const review = buildReview(input({ recurrences }));
    const fixed = kinds(review, 'FIXED');
    expect(fixed).toHaveLength(2);
    expect(new Set(fixed.map((s) => s.key)).size).toBe(2);
    expect(review.totals.yearlyCents).toBe(47880 * 2);
  });

  it('a detected charge (not registered) also shows, by its median', () => {
    const cand: ReviewCandidate = {
      key: 'academia exemplo',
      description: 'Academia Exemplo',
      categoryName: 'HEALTH',
      medianCents: 9990,
      accountName: 'Banco A',
      monthsSeen: 5,
      transactionIds: ['a', 'b'],
    };
    const [s] = kinds(buildReview(input({ candidates: [cand] })), 'FIXED');
    expect(s).toMatchObject({ key: 'academia exemplo', monthlyCents: 9990, yearlyCents: 119880, transactionIds: ['a', 'b'] });
    expect(s!.detail).toMatchObject({ source: 'detected', monthsSeen: 5 });
  });

  it('the same charge registered and detected shows once, as the recurrence', () => {
    const cand: ReviewCandidate = {
      key: 'streaming exemplo',
      description: 'STREAMING EXEMPLO',
      categoryName: 'SUBSCRIPTIONS',
      medianCents: 3990,
      accountName: 'Cartao',
      monthsSeen: 4,
      transactionIds: [],
    };
    const fixed = kinds(buildReview(input({ recurrences: [rec({})], candidates: [cand] })), 'FIXED');
    expect(fixed).toHaveLength(1);
    expect(fixed[0]!.detail).toMatchObject({ source: 'recurrence' });
  });
});

describe('ANT: many small purchases in the same place', () => {
  const bakery = (date: string, cents = 1200, over: Partial<ReviewRow> = {}) =>
    row({ date, amountCents: cents, description: `Padaria Exemplo ${date.slice(8)}/11`, categoryName: 'FOOD', ...over });

  it('five purchases of 12 at the same bakery: 60 in the month, 30 a month to save', () => {
    const rows = ['2026-11-02', '2026-11-05', '2026-11-09', '2026-11-12', '2026-11-20'].map((d) => bakery(d));
    const [s] = kinds(buildReview(input({ rows })), 'ANT');
    // 5 x 12 = 60 is below the 80 minimum: nothing
    expect(s).toBeUndefined();
    const more = ['2026-11-02', '2026-11-05', '2026-11-09', '2026-11-12', '2026-11-20'].map((d) => bakery(d, 1800));
    const [t] = kinds(buildReview(input({ rows: more })), 'ANT');
    expect(t).toMatchObject({ key: 'padaria exemplo', monthlyCents: 4500, yearlyCents: 54000, categoryName: 'FOOD' });
    expect(t!.transactionIds).toHaveLength(5);
    expect(t!.detail).toMatchObject({ count: 5, totalCents: 9000 });
  });

  it('three purchases are not enough, whatever the total', () => {
    const rows = ['2026-11-02', '2026-11-05', '2026-11-09'].map((d) => bakery(d, 3900));
    expect(kinds(buildReview(input({ rows })), 'ANT')).toEqual([]);
  });

  it('a purchase above 40 is not a small one', () => {
    const rows = ['2026-11-02', '2026-11-05', '2026-11-09', '2026-11-12'].map((d) => bakery(d, 4100));
    expect(kinds(buildReview(input({ rows })), 'ANT')).toEqual([]);
  });

  it('rows with a person (P19 shares) and installments are left out', () => {
    const rows = [
      bakery('2026-11-02', 2500),
      bakery('2026-11-05', 2500),
      bakery('2026-11-09', 2500),
      bakery('2026-11-12', 2500, { hasPeople: true }),
      bakery('2026-11-13', 2500, { installment: true }),
    ];
    expect(kinds(buildReview(input({ rows })), 'ANT')).toEqual([]);
  });

  it('only purchases of the reviewed month count', () => {
    const rows = [bakery('2026-10-28', 2500), bakery('2026-11-02', 2500), bakery('2026-11-05', 2500), bakery('2026-11-09', 2500)];
    expect(kinds(buildReview(input({ rows })), 'ANT')).toEqual([]);
  });
});

describe('DUPLICATE: same amount, same place, within three days', () => {
  const market = (date: string, over: Partial<ReviewRow> = {}) =>
    row({ date, amountCents: 5730, description: 'Mercado Exemplo', categoryName: 'GROCERIES', ...over });

  it('two of 57.30 two days apart: a possible duplicate of 57.30, not annualized', () => {
    const a = market('2026-11-10');
    const b = market('2026-11-12');
    const [s] = kinds(buildReview(input({ rows: [a, b] })), 'DUPLICATE');
    expect(s).toMatchObject({ oneOffCents: 5730, monthlyCents: null, yearlyCents: null, transactionIds: [a.id, b.id] });
    expect(s!.key).toBe([a.id, b.id].sort().join('+'));
  });

  it('five days apart: nothing', () => {
    expect(kinds(buildReview(input({ rows: [market('2026-11-10'), market('2026-11-15')] })), 'DUPLICATE')).toEqual([]);
  });

  it('different amounts or different places: nothing', () => {
    const rows = [market('2026-11-10'), market('2026-11-11', { amountCents: 5731 }), market('2026-11-11', { description: 'Outro Lugar' })];
    expect(kinds(buildReview(input({ rows })), 'DUPLICATE')).toEqual([]);
  });

  it('below 5 reais: nothing', () => {
    expect(kinds(buildReview(input({ rows: [market('2026-11-10', { amountCents: 450 }), market('2026-11-10', { amountCents: 450 })] })), 'DUPLICATE')).toEqual([]);
  });

  it('a pending row (a recurrence occurrence) and the paid capture of the same bill are a duplicate too', () => {
    const rows = [market('2026-11-10', { paid: false }), market('2026-11-11')];
    expect(kinds(buildReview(input({ rows })), 'DUPLICATE')).toHaveLength(1);
  });

  it('three equal rows in a row are one suggestion of two extra charges', () => {
    const rows = [market('2026-11-10'), market('2026-11-11'), market('2026-11-13')];
    const dup = kinds(buildReview(input({ rows })), 'DUPLICATE');
    expect(dup).toHaveLength(1);
    expect(dup[0]).toMatchObject({ oneOffCents: 11460 });
    expect(dup[0]!.transactionIds).toHaveLength(3);
  });

  it('a pair across the month turn belongs to the month of its last row', () => {
    const rows = [market('2026-10-31'), market('2026-11-01')];
    expect(kinds(buildReview(input({ rows })), 'DUPLICATE')).toHaveLength(1);
    expect(kinds(buildReview(input({ rows, month: '2026-10' })), 'DUPLICATE')).toEqual([]);
  });

  it('a place that is already an ANT habit (same price, many times) is not a duplicate', () => {
    const coffee = (date: string) => row({ date, amountCents: 2000, description: 'Cafe Exemplo', categoryName: 'FOOD' });
    const rows = ['2026-11-02', '2026-11-03', '2026-11-05', '2026-11-06', '2026-11-09'].map(coffee);
    const review = buildReview(input({ rows }));
    expect(kinds(review, 'ANT')).toHaveLength(1);
    expect(kinds(review, 'DUPLICATE')).toEqual([]);
  });

  it('installments are left out (same value every month is expected)', () => {
    const rows = [market('2026-11-10', { installment: true }), market('2026-11-11', { installment: true })];
    expect(kinds(buildReview(input({ rows })), 'DUPLICATE')).toEqual([]);
  });
});

describe('NEW: a place seen for the first time', () => {
  const old = [
    row({ date: '2026-09-10', description: 'Loja Antiga', amountCents: 1000 }),
    row({ date: '2026-10-10', description: 'Loja Antiga', amountCents: 1000 }),
  ];

  it('a new place of 120 in the month, with two earlier months of data', () => {
    const fresh = row({ date: '2026-11-08', description: 'Loja Nova 123', amountCents: 12000, categoryName: 'SHOPPING' });
    const [s] = kinds(buildReview(input({ rows: [...old, fresh] })), 'NEW');
    expect(s).toMatchObject({ key: 'loja nova', oneOffCents: 12000, monthlyCents: null, transactionIds: [fresh.id] });
  });

  it('below 100 reais: nothing', () => {
    const rows = [...old, row({ date: '2026-11-08', description: 'Loja Nova', amountCents: 9900 })];
    expect(kinds(buildReview(input({ rows })), 'NEW')).toEqual([]);
  });

  it('seen in an earlier month: not new', () => {
    const rows = [...old, row({ date: '2026-11-08', description: 'Loja Antiga', amountCents: 19000 })];
    expect(kinds(buildReview(input({ rows })), 'NEW')).toEqual([]);
  });

  it('with only one earlier month of data everything would look new: nothing', () => {
    const rows = [old[1]!, row({ date: '2026-11-08', description: 'Loja Nova', amountCents: 19000 })];
    expect(kinds(buildReview(input({ rows })), 'NEW')).toEqual([]);
  });

  it('installments are not a new habit', () => {
    const rows = [...old, row({ date: '2026-11-08', description: 'Loja Nova 1/10', amountCents: 19000, installment: true })];
    expect(kinds(buildReview(input({ rows })), 'NEW')).toEqual([]);
  });
});

describe('the review of a month', () => {
  it('the current month is partial; a closed one is not', () => {
    expect(buildReview(input({ month: '2026-12', today: '2026-12-10' })).partial).toBe(true);
    expect(buildReview(input({ month: '2026-11', today: '2026-12-10' })).partial).toBe(false);
  });

  it('totals: what can be saved per year (recurring kinds) and the one-off amounts apart', () => {
    const rows = [
      // 120 a month in the category before: 114.60 in November is no increase
      row({ date: '2026-09-10', description: 'Loja Antiga', amountCents: 12000 }),
      row({ date: '2026-10-10', description: 'Loja Antiga', amountCents: 12000 }),
      row({ date: '2026-11-10', description: 'Mercado Exemplo', amountCents: 5730 }),
      row({ date: '2026-11-11', description: 'Mercado Exemplo', amountCents: 5730 }),
    ];
    const recurrences: ReviewRecurrence[] = [
      { id: 'r1', description: 'Streaming', categoryName: 'SUBSCRIPTIONS', amountCents: 1000, frequency: 'MONTHLY', accountName: 'A' },
    ];
    const review = buildReview(input({ rows, recurrences }));
    // FIXED 120/year; DUPLICATE 57.30 one-off; NEW "mercado exemplo" (two rows of 57.30 = 114.60) one-off
    expect(review.totals).toEqual({ yearlyCents: 12000, oneOffCents: 5730 + 11460 });
  });

  it('suggestions come ordered by kind and then by the biggest saving', () => {
    const recurrences: ReviewRecurrence[] = [
      { id: 'r1', description: 'Barata', categoryName: 'SUBSCRIPTIONS', amountCents: 1000, frequency: 'MONTHLY', accountName: 'A' },
      { id: 'r2', description: 'Cara', categoryName: 'SUBSCRIPTIONS', amountCents: 5000, frequency: 'MONTHLY', accountName: 'A' },
    ];
    const review = buildReview(input({ recurrences }));
    expect(review.suggestions.map((s) => s.label)).toEqual(['Cara', 'Barata']);
  });
});

describe('hidden suggestions (dismissed or decided)', () => {
  const recurrences: ReviewRecurrence[] = [
    { id: 'r1', description: 'Streaming', categoryName: 'SUBSCRIPTIONS', amountCents: 1000, frequency: 'MONTHLY', accountName: 'A' },
    { id: 'r2', description: 'Academia', categoryName: 'HEALTH', amountCents: 9000, frequency: 'MONTHLY', accountName: 'A' },
  ];

  it('a hidden kind|key leaves the list and the totals; the same key of another kind stays', () => {
    const review = buildReview(input({ recurrences, hidden: new Set(['FIXED|academia', 'ANT|streaming']) }));
    expect(review.suggestions.map((s) => s.key)).toEqual(['streaming']);
    expect(review.totals.yearlyCents).toBe(12000);
    expect(review.hiddenCount).toBe(1);
  });

  it('an increase is hidden for its month only: next month it can show again', () => {
    const rows = [
      row({ date: '2026-08-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-09-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-10-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 30000 }),
      row({ date: '2026-12-10', categoryName: 'GROCERIES', amountCents: 40000 }),
    ];
    const hidden = new Set(['INCREASE|GROCERIES@2026-11']);
    expect(kinds(buildReview(input({ rows, hidden })), 'INCREASE')).toEqual([]);
    const [dec] = kinds(buildReview(input({ rows, hidden, month: '2026-12', today: '2026-12-20' })), 'INCREASE');
    expect(dec).toMatchObject({ key: 'GROCERIES@2026-12' });
  });
});

describe('categoryBaseline / reductionLimitCents (L4, reduce a category through its budget)', () => {
  const months = (category: string, cents: number[], over: Partial<ReviewRow> = {}) =>
    cents.map((c, i) => row({ date: `2026-${String(8 + i).padStart(2, '0')}-10`, categoryName: category, amountCents: c, ...over }));

  it('is the average of the up to 3 months before the reviewed one, the same number the INCREASE suggestion shows', () => {
    const rows = [...months('FOOD', [20000, 22000, 18000]), row({ date: '2026-11-05', categoryName: 'FOOD', amountCents: 40000 })];
    const i = input({ rows });
    expect(categoryBaseline(i, 'FOOD')).toEqual({ cents: 20000, months: ['2026-08', '2026-09', '2026-10'] });
    const [increase] = kinds(buildReview(i), 'INCREASE');
    expect((increase.detail as { baselineCents: number }).baselineCents).toBe(categoryBaseline(i, 'FOOD').cents);
  });

  it('a month without spending in the category counts as zero; another category does not count', () => {
    const rows = [row({ date: '2026-08-10', categoryName: 'FOOD', amountCents: 30000 }), row({ date: '2026-09-10', categoryName: 'SHOPPING', amountCents: 9000 }), row({ date: '2026-10-10', categoryName: 'SHOPPING', amountCents: 9000 })];
    expect(categoryBaseline(input({ rows }), 'FOOD')).toEqual({ cents: 10000, months: ['2026-08', '2026-09', '2026-10'] });
  });

  it('a category measured by the own share uses the own share, like its budget', () => {
    const rows = months('FOOD', [20000, 20000, 20000], { theirShare: { theirCents: 5000, amountCents: 20000 } });
    expect(categoryBaseline(input({ rows }), 'FOOD').cents).toBe(20000);
    expect(categoryBaseline(input({ rows, ownShareCategories: new Set(['FOOD']) }), 'FOOD').cents).toBe(15000);
  });

  it('no month before the reviewed one: nothing to start from', () => {
    expect(categoryBaseline(input({ rows: [row({ date: '2026-11-05', categoryName: 'FOOD' })] }), 'FOOD')).toEqual({ cents: 0, months: [] });
  });

  it('the limit is the average minus the percent, rounded to whole reais, never below R$ 1', () => {
    expect(reductionLimitCents(20000, 10)).toBe(18000);
    expect(reductionLimitCents(28743, 15)).toBe(24400); // 244,32 -> 244
    expect(reductionLimitCents(28790, 0)).toBe(28800);
    expect(reductionLimitCents(90, 50)).toBe(100);
  });
});

describe('essential categories stay out of "where to cut" (P39 L2)', () => {
  const rent: ReviewRecurrence = { id: 'rec-rent', description: 'Aluguel', categoryName: 'HOUSING', amountCents: 150000, frequency: 'MONTHLY', accountName: 'Banco A' };
  const streaming: ReviewRecurrence = { id: 'rec-tv', description: 'Streaming Exemplo', categoryName: 'SUBSCRIPTIONS', amountCents: 3740, frequency: 'MONTHLY', accountName: 'Banco A' };

  it('rent of 1500 and streaming of 39.90: the yearly saving is the streaming only', () => {
    const review = buildReview(input({ recurrences: [rent, streaming], essentialCategories: new Set(['HOUSING']) }));
    expect(review.totals.yearlyCents).toBe(3740 * 12);
  });

  it('the rent is still listed, as something to renegotiate: flagged essential, nothing to cancel', () => {
    const review = buildReview(input({ recurrences: [rent, streaming], essentialCategories: new Set(['HOUSING']) }));
    const byLabel = Object.fromEntries(review.suggestions.map((s) => [s.label, s]));
    expect(byLabel['Aluguel']).toMatchObject({ kind: 'FIXED', essential: true });
    expect(byLabel['Streaming Exemplo']).toMatchObject({ kind: 'FIXED', essential: false });
  });

  it('a category marked by hand counts the same way, by its CUSTOM:<id> name', () => {
    const plan: ReviewRecurrence = { id: 'rec-plan', description: 'Plano Exemplo', categoryName: 'CUSTOM:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', amountCents: 20000, frequency: 'MONTHLY', accountName: 'Banco A' };
    const marked = buildReview(input({ recurrences: [plan, streaming], essentialCategories: new Set(['CUSTOM:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']) }));
    expect(marked.totals.yearlyCents).toBe(3740 * 12);
    const unmarked = buildReview(input({ recurrences: [plan, streaming] }));
    expect(unmarked.totals.yearlyCents).toBe((20000 + 3740) * 12);
  });

  it('a detected monthly charge in an essential category is not counted either', () => {
    const detected: ReviewCandidate = { key: 'condominio exemplo', description: 'Condominio Exemplo', categoryName: 'HOUSING', medianCents: 80000, accountName: 'Banco A', monthsSeen: 4, transactionIds: ['a'] };
    const review = buildReview(input({ candidates: [detected], essentialCategories: new Set(['HOUSING']) }));
    expect(review.totals.yearlyCents).toBe(0);
    expect(review.suggestions).toHaveLength(1);
    expect(review.suggestions[0]).toMatchObject({ essential: true });
  });

  it('a category above its average, or a habit of small purchases, in an essential category: no cut suggested', () => {
    const rows = [
      row({ date: '2026-08-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-09-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-10-10', categoryName: 'GROCERIES', amountCents: 20000 }),
      row({ date: '2026-11-10', categoryName: 'GROCERIES', amountCents: 30000 }),
      ...[1, 2, 3, 4].map((d) => row({ date: `2026-11-0${d}`, categoryName: 'GROCERIES', amountCents: 3000, description: 'Padaria Exemplo' })),
    ];
    expect(buildReview(input({ rows })).suggestions.length).toBeGreaterThan(0);
    const review = buildReview(input({ rows, essentialCategories: new Set(['GROCERIES']) }));
    expect(review.suggestions).toEqual([]);
    expect(review.totals).toEqual({ yearlyCents: 0, oneOffCents: 0 });
  });

  it('without the set, nothing is essential and every suggestion is cuttable', () => {
    const review = buildReview(input({ recurrences: [rent, streaming] }));
    expect(review.suggestions.every((s) => s.essential === false)).toBe(true);
    expect(review.totals.yearlyCents).toBe((150000 + 3740) * 12);
  });
});
