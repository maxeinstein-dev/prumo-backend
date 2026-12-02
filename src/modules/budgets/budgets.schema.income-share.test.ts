import { describe, expect, it } from 'vitest';
import { budgetViewQuerySchema, createBudgetSchema, incomeBaseBodySchema, incomeBaseQuerySchema, listBudgetsQuerySchema, updateBudgetSchema } from './budgets.schema.js';

// P27 L6: a budget is a fixed amount OR a percentage of the income base, never both and never neither.
const base = { categoryName: 'GROCERIES', month: '2026-12-01', type: 'EXPENSE' };

describe('createBudgetSchema: amount or percentage', () => {
  it('accepts exactly one of them', () => {
    expect(createBudgetSchema.safeParse({ ...base, monthlyLimit: 300 }).success).toBe(true);
    const share = createBudgetSchema.safeParse({ ...base, incomeSharePercent: 12.5 });
    expect(share.success).toBe(true);
    expect(share.success && share.data.incomeSharePercent).toBe(12.5);
  });
  it('refuses both together and neither', () => {
    expect(createBudgetSchema.safeParse({ ...base, monthlyLimit: 300, incomeSharePercent: 12.5 }).success).toBe(false);
    expect(createBudgetSchema.safeParse({ ...base }).success).toBe(false);
  });
  it('the percentage is above 0 and at most 100', () => {
    for (const bad of [0, -1, 100.01, 150]) expect(createBudgetSchema.safeParse({ ...base, incomeSharePercent: bad }).success).toBe(false);
    for (const good of [0.01, 100]) expect(createBudgetSchema.safeParse({ ...base, incomeSharePercent: good }).success).toBe(true);
  });
});

describe('updateBudgetSchema', () => {
  it('refuses both together; either alone, or neither (changing something else), is fine', () => {
    expect(updateBudgetSchema.safeParse({ monthlyLimit: 300, incomeSharePercent: 12.5 }).success).toBe(false);
    expect(updateBudgetSchema.safeParse({ monthlyLimit: 300 }).success).toBe(true);
    expect(updateBudgetSchema.safeParse({ incomeSharePercent: 12.5 }).success).toBe(true);
    expect(updateBudgetSchema.safeParse({ measure: 'WHOLE' }).success).toBe(true);
  });
  it('the percentage is above 0 and at most 100', () => {
    for (const bad of [0, -1, 101]) expect(updateBudgetSchema.safeParse({ incomeSharePercent: bad }).success).toBe(false);
  });
});

describe('incomeBaseBodySchema', () => {
  it('a positive amount; the month is optional and YYYY-MM', () => {
    expect(incomeBaseBodySchema.safeParse({ amount: 4500 }).success).toBe(true);
    expect(incomeBaseBodySchema.safeParse({ amount: 4500, month: '2026-12' }).success).toBe(true);
    expect(incomeBaseBodySchema.safeParse({ amount: 0 }).success).toBe(false);
    expect(incomeBaseBodySchema.safeParse({ amount: 4500, month: '2026-13' }).success).toBe(false);
  });

  it('the amount has a safe maximum (R$ 10 million) and the month is not before 2000', () => {
    expect(incomeBaseBodySchema.safeParse({ amount: 10_000_000 }).success).toBe(true);
    expect(incomeBaseBodySchema.safeParse({ amount: 10_000_001 }).success).toBe(false);
    expect(incomeBaseBodySchema.safeParse({ amount: 4500, month: '1999-12' }).success).toBe(false);
    expect(incomeBaseBodySchema.safeParse({ amount: 4500, month: '0001-01' }).success).toBe(false);
    expect(incomeBaseBodySchema.safeParse({ amount: 4500, month: '2000-01' }).success).toBe(true);
    expect(incomeBaseQuerySchema.safeParse({ month: '1999-12' }).success).toBe(false);
  });
});

describe('the month of the list and of the single reads', () => {
  it('is optional and YYYY-MM', () => {
    expect(listBudgetsQuerySchema.safeParse({ month: '2026-12' }).success).toBe(true);
    expect(listBudgetsQuerySchema.safeParse({}).success).toBe(true);
    expect(listBudgetsQuerySchema.safeParse({ month: '2026-13' }).success).toBe(false);
    expect(budgetViewQuerySchema.safeParse({ month: '2026-12' }).success).toBe(true);
    expect(budgetViewQuerySchema.safeParse({ month: 'x' }).success).toBe(false);
  });
});
