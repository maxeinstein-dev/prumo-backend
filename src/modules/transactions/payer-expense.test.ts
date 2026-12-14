import { describe, expect, it } from 'vitest';
import { assertPayerExpenseCreate, assertPayerExpenseUpdate, PAYER_SHARE_SOURCE } from './payer-expense.js';

function thrown(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** P44 L1: the rules of an expense paid by another person, pure part. Invented data only. */
const base = { type: 'EXPENSE', accountId: undefined, isSplit: false } as const;

describe('assertPayerExpenseCreate', () => {
  it('accepts an expense with no account, no split, no installment', () => {
    expect(() => assertPayerExpenseCreate({ ...base })).not.toThrow();
    expect(() => assertPayerExpenseCreate({ ...base, paid: false })).not.toThrow(); // pending is valid (decision 2)
  });

  it.each([
    ['an income', { type: 'INCOME' }, /expense/i],
    ['an account', { accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, /account/i],
    ['a split with other people', { isSplit: true }, /split/i],
    ['an installment', { installmentId: 'abc' }, /installment/i],
    ['an installment number', { totalInstallments: 3 }, /installment/i],
    ['a card invoice mark', { attachmentUrl: 'invoice-payment:x' }, /invoice|attachment/i],
    ['a refund mark', { isRefund: true }, /refund/i],
  ])('refuses %s with a message', (_name, patch, message) => {
    const run = () => assertPayerExpenseCreate({ ...base, ...patch } as never);
    expect(thrown(run)).toMatchObject({ statusCode: 400, message: expect.stringMatching(message) });
  });

  it('marks the share it keeps as written by the server', () => {
    expect(PAYER_SHARE_SOURCE).toBe('payer');
  });
});

describe('assertPayerExpenseUpdate', () => {
  const paidByPerson = { paidByPersonId: '22222222-2222-4222-8222-222222222222', type: 'EXPENSE' };

  it('lets an ordinary edit through (amount, description, paid, category)', () => {
    expect(() => assertPayerExpenseUpdate(paidByPerson, { amount: 80, description: 'x', paid: false, categoryName: 'UTILITIES' })).not.toThrow();
    expect(() => assertPayerExpenseUpdate(paidByPerson, { type: 'EXPENSE', paid: true })).not.toThrow();
  });

  it.each([
    ['turning into an income', { type: 'INCOME' }, /income|expense/i],
    ['setting an account', { accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, /account/i],
    ['an installment', { installmentId: 'abc' }, /installment/i],
  ])('refuses %s', (_name, change, message) => {
    const run = () => assertPayerExpenseUpdate(paidByPerson, change as never);
    expect(thrown(run)).toMatchObject({ statusCode: 400, message: expect.stringMatching(message) });
  });

  it('does not touch an ordinary transaction', () => {
    expect(() => assertPayerExpenseUpdate({ paidByPersonId: null, type: 'EXPENSE' }, { type: 'INCOME', accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).not.toThrow();
    expect(() => assertPayerExpenseUpdate({ type: 'EXPENSE' }, { paid: false })).not.toThrow();
  });
});
