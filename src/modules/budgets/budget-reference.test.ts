import { beforeEach, describe, expect, it, vi } from 'vitest';

// P26 L4: the average a reduced budget started from (referenceAmount) is only meaningful while the budget is measured
// the same way and holds from the same month. A new limit keeps it: the average is still the one it was.
const { update } = vi.hoisted(() => ({
  update: vi.fn(async (args?: { data: Record<string, unknown> }) => ({ id: 'b-1', ...(args?.data ?? {}), monthlyLimit: { toNumber: () => 180 } })),
}));
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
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
