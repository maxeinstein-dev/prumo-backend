import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  resetStore,
  seedAccount,
  seedPerson,
  seedRecurrence,
  seedTransaction,
} from './__fixtures__/recurring-fake-db.js';

/**
 * P49 ticket 11: every refusal of the recurrences (create and edit, the early-payment discount, the per-business-day
 * strategy, the default split, generating and paying an occurrence, skipping, undoing a skip, linking an entry that
 * already exists) carries its own code, with the same English sentence and the same status as before. A value the
 * sentence is about goes in `params`. The in-memory database of the module stands in for Prisma (the races that need a
 * real lock are in recurring-occurrence.db.test.ts). Invented data only.
 */
vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/recurring-fake-db.js')).fakePrisma,
}));
vi.mock('../../shared/services/balance.service.js', () => ({
  updateBalanceForNormalTransaction: vi.fn(async () => undefined),
  recalculateCreditCardLimit: vi.fn(async () => undefined),
}));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(async () => 'hh-teste'),
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'usuario-teste' })),
}));

const service = await import('./recurring-transactions.service.js');
const occurrence = await import('./recurring-occurrence.js');
const { assertEarlyDiscountConsistent, assertForecastConsistent } = await import('./recurring-forecast.js');
const { assertDefaultSharesUsable } = await import('./recurring-default-shares.js');
const { fakePrisma } = await import('./__fixtures__/recurring-fake-db.js');
const { recurringTransactionRoutes } = await import('./recurring-transactions.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'hh-teste';
const ACC = 'conta-teste';
const ANA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BIA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GONE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MISSING_CATEGORY = 'CUSTOM:dddddddd-dddd-4ddd-8ddd-dddddddddddd';

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
  seedAccount({ id: ACC, householdId: HH, name: 'Conta Teste', balance: 900 });
  seedPerson({ id: ANA, householdId: HH, name: 'Ana Teste' });
  seedPerson({ id: BIA, householdId: HH, name: 'Bia Teste' });
  seedPerson({ id: GONE, householdId: HH, name: 'Pessoa Inativa Teste', isActive: false });
});
afterEach(() => vi.useRealTimers());

const at = (y: number, m: number, d: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(y, m - 1, d, 14));
};

type Refusal = { code?: unknown; statusCode?: unknown; message?: unknown; params?: unknown };

async function refusal(run: () => unknown): Promise<Refusal> {
  try {
    await run();
  } catch (error) {
    const e = error as Refusal;
    return { code: e.code, statusCode: e.statusCode, message: e.message, params: e.params };
  }
  throw new Error('expected a refusal, but the call went through');
}

/** The code, its status (the one the refusal already had, and the catalog's), the same sentence and the params. */
async function expectRefusal(run: () => unknown, code: string, status: number, message: string, params?: Record<string, unknown>) {
  const got = await refusal(run);
  expect(got).toEqual({ code, statusCode: status, message, params });
  expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status).toBe(status);
}

const bill = (extra: Record<string, unknown> = {}) =>
  seedRecurrence({ householdId: HH, accountId: ACC, description: 'Conta Teste', amount: 120, nextRunAt: '2026-12-10', startDate: '2026-01-10', ...extra } as never);

describe('create and edit a recurrence', () => {
  const base = { accountId: ACC, categoryName: 'UTILITIES', amount: 120, frequency: 'MONTHLY', startDate: '2099-01-10', nextRunAt: '2099-01-10', forecastStrategy: 'LAST' };

  it('without the household: REQUEST_INCOMPLETE', async () => {
    await expectRefusal(() => service.createRecurringTransaction({ ...base } as never), 'REQUEST_INCOMPLETE', 400, 'householdId is required');
  });

  it('a custom category that is not in the household: CATEGORY_UNAVAILABLE, on create and on edit', async () => {
    const sentence = 'Custom category not found or does not belong to this household';
    await expectRefusal(() => service.createRecurringTransaction({ ...base, householdId: HH, categoryName: MISSING_CATEGORY } as never), 'CATEGORY_UNAVAILABLE', 400, sentence);
    const rec = bill();
    await expectRefusal(() => service.updateRecurringTransaction(rec.id, HH, { categoryName: MISSING_CATEGORY } as never), 'CATEGORY_UNAVAILABLE', 400, sentence);
  });
});

describe('the early-payment discount, on the merged recurrence', () => {
  const merged = (patch: Record<string, unknown>) => ({ amount: 120, day: 5, type: 'FIXED' as const, value: 10, ...patch });

  it('only part of the three fields: RECURRING_DISCOUNT_INCOMPLETE', async () => {
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ type: null, value: null })), 'RECURRING_DISCOUNT_INCOMPLETE', 400,
      'The discount day, type and value must be set together (or all cleared)');
  });

  it('one code per problem of the discount', async () => {
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ day: 32 })), 'RECURRING_DISCOUNT_DAY_INVALID', 400, 'The discount day must be a whole number from 1 to 31');
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ amount: 0 })), 'RECURRING_DISCOUNT_NEEDS_AMOUNT', 400, 'A discount needs a recurrence amount greater than zero');
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ type: 'PERCENT', value: 100 })), 'RECURRING_DISCOUNT_PERCENT_INVALID', 400, 'The discount percentage must be between 0 and 100 (exclusive)');
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ value: 0 })), 'RECURRING_DISCOUNT_FIXED_INVALID', 400, 'The fixed discount must be greater than zero');
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ value: 120 })), 'RECURRING_DISCOUNT_OVER_AMOUNT', 400, 'The fixed discount must be less than the amount');
    await expectRefusal(() => assertEarlyDiscountConsistent(merged({ amount: 0.01, type: 'PERCENT', value: 10 })), 'RECURRING_DISCOUNT_NO_EFFECT', 400,
      'The discount must leave an amount above zero and less than the amount (a percentage is rounded up to the cent)');
  });

  it('through the edit of a stored recurrence', async () => {
    const rec = bill();
    await expectRefusal(() => service.updateRecurringTransaction(rec.id, HH, { earlyDiscountDay: 5 } as never), 'RECURRING_DISCOUNT_INCOMPLETE', 400,
      'The discount day, type and value must be set together (or all cleared)');
  });
});

describe('the per-business-day strategy', () => {
  it('without a daily rate: RECURRING_DAILY_RATE_REQUIRED', async () => {
    await expectRefusal(() => assertForecastConsistent({ forecastStrategy: 'PER_BUSINESS_DAY', dailyRate: null, frequency: 'MONTHLY' }), 'RECURRING_DAILY_RATE_REQUIRED', 400,
      'dailyRate is required (greater than zero) for the PER_BUSINESS_DAY strategy');
  });

  it('on a recurrence that is not monthly: RECURRING_DAILY_RATE_MONTHLY_ONLY', async () => {
    await expectRefusal(() => assertForecastConsistent({ forecastStrategy: 'PER_BUSINESS_DAY', dailyRate: 30, frequency: 'WEEKLY' }), 'RECURRING_DAILY_RATE_MONTHLY_ONLY', 400,
      'The PER_BUSINESS_DAY strategy needs a MONTHLY recurrence');
  });
});

describe('the default split of a recurrence', () => {
  const usable = (entries: unknown[]) => () => assertDefaultSharesUsable(fakePrisma as never, HH, entries as never, undefined);

  it('reuses the codes of the split of a transaction (ticket 07) where the reason is the same', async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ personId: `pessoa-${i}`, percent: 1 }));
    await expectRefusal(usable(many), 'SPLIT_TOO_MANY_PEOPLE', 400, 'A default split takes at most 20 people', { max: 20 });
    await expectRefusal(usable([{ personId: ANA, percent: 10 }, { personId: ANA, percent: 20 }]), 'SPLIT_PERSON_REPEATED', 400,
      'A person appears more than once in the default split', { personId: ANA });
    await expectRefusal(usable([{ personId: ANA, percent: 10 }, { personId: BIA, percent: 101 }]), 'SPLIT_PERCENT_OUT_OF_RANGE', 400,
      'The percent must be greater than 0 and at most 100', { position: 2, personId: BIA });
    await expectRefusal(usable([{ personId: ANA, percent: 10.123 }]), 'SPLIT_PERCENT_DECIMALS', 400, 'The percent must have at most 2 decimal places', { position: 1, personId: ANA });
    await expectRefusal(usable([{ personId: ANA, amount: 10.123 }]), 'AMOUNT_TOO_MANY_DECIMALS', 400, 'The amount must have at most 2 decimal places');
    await expectRefusal(usable([{ personId: ANA, percent: 60 }, { personId: BIA, percent: 50 }]), 'SPLIT_PERCENT_OVER_100', 400, 'The percents add up to more than 100%');
    await expectRefusal(usable([{ personId: GONE, percent: 50 }]), 'SPLIT_PERSON_INACTIVE', 400,
      'Pessoa Inativa Teste is inactive: reactivate the person before sharing with them', { name: 'Pessoa Inativa Teste' });
  });

  it('its own codes where the default split has a rule of its own', async () => {
    await expectRefusal(usable([{ personId: ANA, percent: 10, amount: 5 }]), 'RECURRING_SPLIT_PERCENT_OR_AMOUNT', 400,
      'Each person of the default split takes a percent or an amount (one of the two)', { position: 1, personId: ANA });
    await expectRefusal(usable([{ personId: ANA, amount: 10 }, { personId: BIA, amount: 0 }]), 'RECURRING_SPLIT_AMOUNT_INVALID', 400,
      'The amount must be greater than 0', { position: 2, personId: BIA });
    await expectRefusal(usable([{ personId: ANA, percent: 10 }, { personId: BIA, amount: 5 }]), 'RECURRING_SPLIT_MIXED_KINDS', 400,
      'Every person of the default split must use the same kind (all percent or all amount)');
  });
});

describe('generating and paying an occurrence', () => {
  it('a recurrence that already ended: RECURRING_ENDED', async () => {
    const rec = bill({ endDate: '2026-11-30' });
    await expectRefusal(() => service.executeRecurringTransaction(rec.id, HH, {}), 'RECURRING_ENDED', 400, 'The recurring transaction has ended: there is no occurrence left');
  });

  it('paying ahead a recurrence paid by a person, with an account: PAYER_NO_ACCOUNT (ticket 03)', async () => {
    at(2026, 12, 5);
    const rec = bill({ paidByPersonId: ANA });
    await expectRefusal(() => service.payNextOccurrence(rec.id, HH, { accountId: ACC }), 'PAYER_NO_ACCOUNT', 400,
      'A recurrence paid by a person leaves no account: do not send an account to pay it ahead');
  });

  it('paying ahead a month that already has its occurrence: RECURRING_OCCURRENCE_HELD (P48 07)', async () => {
    at(2026, 12, 5);
    const rec = bill();
    seedTransaction({ householdId: HH, accountId: ACC, description: 'Conta Teste', amount: 120, date: '2026-12-02', recurringTransactionId: rec.id });
    await expectRefusal(() => service.payNextOccurrence(rec.id, HH, {}), 'RECURRING_OCCURRENCE_HELD', 409, 'This month already has an occurrence of the recurrence');
  });

  it('the job read a date that moved meanwhile: RECURRING_OCCURRENCE_MOVED (P48 07), still a 409 for the job', async () => {
    const rec = bill();
    await expectRefusal(() => service.executeRecurringTransaction(rec.id, HH, { expectedNextRunAt: new Date(2026, 10, 10) }), 'RECURRING_OCCURRENCE_MOVED', 409,
      'This occurrence was already generated, paid or skipped');
  });

  it('pay-next on an inactive or ended recurrence: RECURRING_INACTIVE and RECURRING_ENDED', async () => {
    at(2026, 12, 5);
    const inactive = bill({ isActive: false });
    await expectRefusal(() => service.payNextOccurrence(inactive.id, HH, {}), 'RECURRING_INACTIVE', 400, 'The recurring transaction is inactive');
    const ended = bill({ endDate: '2026-11-30' });
    await expectRefusal(() => service.payNextOccurrence(ended.id, HH, {}), 'RECURRING_ENDED', 400, 'The recurring transaction has ended: there is no occurrence left to pay');
  });

  it('"Já paguei" twice: the second would pay the next month, RECURRING_NEXT_TOO_FAR', async () => {
    at(2026, 12, 5);
    const rec = bill();
    await service.payNextOccurrence(rec.id, HH, {});
    await expectRefusal(() => service.payNextOccurrence(rec.id, HH, {}), 'RECURRING_NEXT_TOO_FAR', 409, 'The next occurrence is more than a month ahead of the payment date');
  });
});

describe('skipping, undoing a skip and linking an entry (one occurrence)', () => {
  it('skip on an inactive or ended recurrence: RECURRING_INACTIVE and RECURRING_ENDED', async () => {
    const inactive = bill({ isActive: false });
    await expectRefusal(() => occurrence.skipNextOccurrence(inactive.id, HH), 'RECURRING_INACTIVE', 400, 'The recurring transaction is inactive');
    const ended = bill({ endDate: '2026-11-30' });
    await expectRefusal(() => occurrence.skipNextOccurrence(ended.id, HH), 'RECURRING_ENDED', 400, 'The recurring transaction has ended: there is no occurrence left');
  });

  it('skip a date that is no longer the next one: RECURRING_OCCURRENCE_MOVED', async () => {
    const rec = bill();
    await expectRefusal(() => occurrence.skipNextOccurrence(rec.id, HH, { dueDate: '2026-11-10' }), 'RECURRING_OCCURRENCE_MOVED', 409, 'This occurrence was already generated, paid or skipped');
  });

  it('skip a month that already has its entry: RECURRING_OCCURRENCE_HELD', async () => {
    const rec = bill();
    seedTransaction({ householdId: HH, accountId: ACC, description: 'Conta Teste', amount: 120, date: '2026-12-03', recurringTransactionId: rec.id });
    await expectRefusal(() => occurrence.skipNextOccurrence(rec.id, HH), 'RECURRING_OCCURRENCE_HELD', 409, 'This occurrence was already entered: there is nothing to skip');
  });

  it('undo a skip when the recurrence already moved past it: RECURRING_SKIP_NOT_LATEST', async () => {
    const rec = bill();
    await occurrence.skipNextOccurrence(rec.id, HH);
    await occurrence.skipNextOccurrence(rec.id, HH);
    await expectRefusal(() => occurrence.undoSkippedOccurrence(rec.id, HH, { dueDate: '2026-12-10' }), 'RECURRING_SKIP_NOT_LATEST', 409,
      'The recurrence already moved past this month: only the latest skip can be undone');
  });

  it('undo a skip of a month that got its entry meanwhile: RECURRING_OCCURRENCE_HELD', async () => {
    const rec = bill();
    await occurrence.skipNextOccurrence(rec.id, HH);
    seedTransaction({ householdId: HH, accountId: ACC, description: 'Conta Teste', amount: 120, date: '2026-12-04', recurringTransactionId: rec.id });
    await expectRefusal(() => occurrence.undoSkippedOccurrence(rec.id, HH, { dueDate: '2026-12-10' }), 'RECURRING_OCCURRENCE_HELD', 409, 'This occurrence was already entered');
  });

  const entry = (extra: Record<string, unknown> = {}) =>
    seedTransaction({ householdId: HH, accountId: ACC, description: 'Conta Teste', amount: 120, date: '2026-12-09', categoryName: 'UTILITIES', ...extra } as never);

  it('link an entry of another recurrence: RECURRING_LINK_TAKEN', async () => {
    const rec = bill();
    const other = bill({ description: 'Outra Conta Teste' });
    const taken = entry({ recurringTransactionId: other.id });
    await expectRefusal(() => occurrence.linkExistingToOccurrence(rec.id, HH, { transactionId: taken.id }), 'RECURRING_LINK_TAKEN', 409, 'This transaction already belongs to a recurrence');
  });

  it('link an income to an expense recurrence: RECURRING_LINK_KIND_MISMATCH', async () => {
    const rec = bill();
    const income = entry({ type: 'INCOME', categoryName: 'SALARY' });
    await expectRefusal(() => occurrence.linkExistingToOccurrence(rec.id, HH, { transactionId: income.id }), 'RECURRING_LINK_KIND_MISMATCH', 400, 'The transaction is not the same kind as the recurrence');
  });

  it('link an installment: RECURRING_LINK_NOT_ALLOWED', async () => {
    const rec = bill();
    const installment = entry({ installmentId: 'parcelas-teste', installmentNumber: 1, totalInstallments: 3 });
    await expectRefusal(() => occurrence.linkExistingToOccurrence(rec.id, HH, { transactionId: installment.id }), 'RECURRING_LINK_NOT_ALLOWED', 400,
      'A refund, an installment or an invoice payment cannot be an occurrence of a recurrence');
  });

  it('link an entry with another payer: RECURRING_LINK_PAYER_MISMATCH', async () => {
    const rec = bill({ paidByPersonId: ANA });
    const mine = entry();
    await expectRefusal(() => occurrence.linkExistingToOccurrence(rec.id, HH, { transactionId: mine.id }), 'RECURRING_LINK_PAYER_MISMATCH', 409,
      'The payer of this entry is not the payer of the recurrence: they cannot be linked');
  });

  it('link an entry dated far from the due date: RECURRING_LINK_TOO_FAR', async () => {
    const rec = bill();
    const far = entry({ date: '2026-08-01' });
    await expectRefusal(() => occurrence.linkExistingToOccurrence(rec.id, HH, { transactionId: far.id }), 'RECURRING_LINK_TOO_FAR', 400,
      'The entry is dated too far from the due date: it is not this occurrence');
  });

  it('link into a month that already has its occurrence: RECURRING_OCCURRENCE_HELD', async () => {
    const rec = bill();
    seedTransaction({ householdId: HH, accountId: ACC, description: 'Conta Teste', amount: 120, date: '2026-12-02', recurringTransactionId: rec.id });
    const second = entry();
    await expectRefusal(() => occurrence.linkExistingToOccurrence(rec.id, HH, { transactionId: second.id }), 'RECURRING_OCCURRENCE_HELD', 409, 'This month already has an occurrence of the recurrence');
  });
});

describe('the answer of the route carries the code (P49)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(recurringTransactionRoutes, { prefix: '/recurring-transactions' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('"Já paguei" (pay-next) twice: the second is a 409 RECURRING_NEXT_TOO_FAR, same sentence, nothing else in the body', async () => {
    at(2026, 12, 5);
    const rec = bill({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
    const pay = () => app.inject({ method: 'POST', url: `/recurring-transactions/${rec.id}/pay-next`, headers: { authorization: 'Bearer teste' }, payload: {} });
    const first = await pay();
    expect(first.statusCode, first.body).toBe(200);
    const again = await pay();
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toEqual({ success: false, error: { code: 'RECURRING_NEXT_TOO_FAR', message: 'The next occurrence is more than a month ahead of the payment date' } });
  });
});
