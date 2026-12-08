import { describe, expect, it } from 'vitest';
import { createInstallmentPurchaseSchema } from './transactions.schema.js';

const base = { accountId: '5b0f2f3e-1c1a-4f6e-9a55-0a1b2c3d4e5f', categoryName: 'GROCERIES', amount: 100, installments: 3, date: '2026-12-07' };

describe('POST /transactions/installments body', () => {
  it('takes the total, the count and the purchase day as a local date', () => {
    const parsed = createInstallmentPurchaseSchema.parse(base);
    expect(parsed.amount).toBe(100);
    expect(parsed.installments).toBe(3);
    expect([parsed.date.getFullYear(), parsed.date.getMonth(), parsed.date.getDate()]).toEqual([2026, 11, 7]);
  });

  it.each([
    ['one installment', { installments: 1 }],
    ['too many installments', { installments: 121 }],
    ['zero total', { amount: 0 }],
    ['negative total', { amount: -10 }],
    ['a fraction of a cent', { amount: 10.005 }],
    ['a non-integer count', { installments: 2.5 }],
  ])('rejects %s', (_label, patch) => {
    expect(createInstallmentPurchaseSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });
});
