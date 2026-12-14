import { describe, expect, it } from 'vitest';
import { matchesWhere } from '../../shared/__fixtures__/where-eval.js';
import { expenseDelta, incomeDelta } from '../budgets/budget-spending.js';
import { NOT_PAID_SETTLEMENT_WHERE, NOT_SETTLEMENT_INCOME_WHERE, isPaidSettlement, isSettlement } from './settlement-income.js';

const settled = { id: 's1' };

describe('isSettlement: the one rule of a settlement that is not income (P37 L1)', () => {
  it('an income linked to a settlement is one; an income without link, an expense and an unread link are not', () => {
    expect(isSettlement({ type: 'INCOME', settlement: settled })).toBe(true);
    expect(isSettlement({ type: 'INCOME', settlement: null })).toBe(false);
    expect(isSettlement({ type: 'INCOME' })).toBe(false);
    // what I paid a person stays an expense
    expect(isSettlement({ type: 'EXPENSE', settlement: settled })).toBe(false);
  });

  it('adds nothing to the income of the month, and the database filter drops it', () => {
    expect(incomeDelta({ type: 'INCOME', amount: 50, settlement: settled })).toBe(0);
    expect(incomeDelta({ type: 'INCOME', amount: 50, settlement: null })).toBe(50);
    expect(matchesWhere({ type: 'INCOME', settlement: settled }, NOT_SETTLEMENT_INCOME_WHERE as never)).toBe(false);
    expect(matchesWhere({ type: 'INCOME', settlement: null }, NOT_SETTLEMENT_INCOME_WHERE as never)).toBe(true);
    expect(matchesWhere({ type: 'EXPENSE', settlement: settled }, NOT_SETTLEMENT_INCOME_WHERE as never)).toBe(true);
  });
});

describe('isPaidSettlement: the Pix I paid a person is not spending (P44 L3)', () => {
  it('an expense linked to a settlement is one; an expense without link, an income and an unread link are not', () => {
    expect(isPaidSettlement({ type: 'EXPENSE', settlement: settled })).toBe(true);
    expect(isPaidSettlement({ type: 'EXPENSE', settlement: null })).toBe(false);
    expect(isPaidSettlement({ type: 'EXPENSE' })).toBe(false);
    // what a person paid me back is the income side of the rule
    expect(isPaidSettlement({ type: 'INCOME', settlement: settled })).toBe(false);
  });

  it('adds nothing to the expense of the month, and the database filter drops it', () => {
    expect(expenseDelta({ type: 'EXPENSE', amount: -50, settlement: settled })).toBe(0);
    expect(expenseDelta({ type: 'EXPENSE', amount: -50, settlement: null })).toBe(50);
    expect(matchesWhere({ type: 'EXPENSE', settlement: settled }, NOT_PAID_SETTLEMENT_WHERE as never)).toBe(false);
    expect(matchesWhere({ type: 'EXPENSE', settlement: null }, NOT_PAID_SETTLEMENT_WHERE as never)).toBe(true);
    expect(matchesWhere({ type: 'INCOME', settlement: settled }, NOT_PAID_SETTLEMENT_WHERE as never)).toBe(true);
  });
});
