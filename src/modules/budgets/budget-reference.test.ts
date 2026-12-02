import { beforeEach, describe, expect, it, vi } from 'vitest';

// P26 L4: the average a reduced budget started from (referenceAmount) is only meaningful while the budget is measured
// the same way and holds from the same month. A new limit keeps it: the average is still the one it was.
const { update } = vi.hoisted(() => ({
  update: vi.fn(async (args?: { data: Record<string, unknown> }) => ({ id: 'b-1', householdId: 'hh-1', month: new Date('2026-12-01T00:00:00Z'), ...(args?.data ?? {}), monthlyLimit: { toNumber: () => 180 } })),
}));
// P27 L6: the automatic income base reads the payroll; these scenarios have none, so only the typed values count
vi.mock('../payroll/payroll.links.js', () => ({ loadPayrollLinks: vi.fn(async () => []) }));
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    householdIncomeBase: { findMany: vi.fn(async () => []) },
    budget: {
      update,
      findUnique: vi.fn(async () => ({ type: 'EXPENSE', measure: 'WHOLE', month: new Date('2026-12-01T00:00:00Z') })),
    },
  },
}));

const { updateBudget } = await import('./budgets.service.js');

beforeEach(() => update.mockClear());
function sent(): Record<string, unknown> {
  const [args] = update.mock.calls[0] as unknown as [{ data: Record<string, unknown> }];
  return args.data;
}

describe('updateBudget and the reference of a reduced budget', () => {
  it('changing the measure drops the reference: the average was measured the other way', async () => {
    await updateBudget('b-1', { measure: 'OWN_SHARE' });
    expect(sent()).toMatchObject({ measure: 'OWN_SHARE', referenceAmount: null });
  });

  it('changing the first month drops the reference', async () => {
    await updateBudget('b-1', { month: new Date(2027, 0, 1) });
    expect(sent()).toMatchObject({ referenceAmount: null });
  });

  it('a new limit (or an end month) keeps the reference: the average is still the one it started from', async () => {
    await updateBudget('b-1', { monthlyLimit: 150 });
    expect(sent()).not.toHaveProperty('referenceAmount');
    update.mockClear();
    await updateBudget('b-1', { endMonth: new Date(2027, 5, 1) });
    expect(sent()).not.toHaveProperty('referenceAmount');
  });
});

// P27 L6: the fixed amount wins. Typing an amount takes the percentage off; typing a percentage puts the amount aside.
describe('updateBudget and the percentage of the income base', () => {
  it('a new fixed amount clears the percentage', async () => {
    await updateBudget('b-1', { monthlyLimit: 150 });
    expect(sent()).toMatchObject({ incomeSharePercent: null });
  });

  it('a percentage is stored and the amount is parked at 0 (the percentage is what counts)', async () => {
    await updateBudget('b-1', { incomeSharePercent: 12.5 });
    expect(sent()).toMatchObject({ incomeSharePercent: expect.anything(), monthlyLimit: expect.anything() });
    expect(String(sent().incomeSharePercent)).toBe('12.5');
    expect(String(sent().monthlyLimit)).toBe('0');
  });

  it('changing something else leaves both untouched', async () => {
    await updateBudget('b-1', { endMonth: new Date(2027, 5, 1) });
    expect(sent()).not.toHaveProperty('incomeSharePercent');
    expect(sent()).not.toHaveProperty('monthlyLimit');
  });
});
