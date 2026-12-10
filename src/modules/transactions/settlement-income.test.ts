import { describe, expect, it } from 'vitest';
import { matchesWhere } from '../../shared/__fixtures__/where-eval.js';
import { incomeDelta } from '../budgets/budget-spending.js';
import { NOT_SETTLEMENT_INCOME_WHERE, isSettlement } from './settlement-income.js';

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
