import { describe, expect, it } from 'vitest';
import { listRecurringTransactionsQuerySchema } from './recurring-transactions.schema.js';

describe('listRecurringTransactionsQuerySchema: type filter (P34 L2)', () => {
  it('accepts INCOME and EXPENSE, and no type at all', () => {
    expect(listRecurringTransactionsQuerySchema.parse({ type: 'INCOME' }).type).toBe('INCOME');
    expect(listRecurringTransactionsQuerySchema.parse({ type: 'EXPENSE' }).type).toBe('EXPENSE');
    expect(listRecurringTransactionsQuerySchema.parse({}).type).toBeUndefined();
  });

  it('rejects any other value', () => {
    expect(listRecurringTransactionsQuerySchema.safeParse({ type: 'SALARY' }).success).toBe(false);
    expect(listRecurringTransactionsQuerySchema.safeParse({ type: 'income' }).success).toBe(false);
  });
});
