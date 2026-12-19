import { describe, expect, it, vi } from 'vitest';

// P48 09: the spreadsheet mirror lists the forecasts the app still expects. An event of a job already covered by an
// entry (13th, vacation, FGTS birthday withdrawal) is that entry in the sheet: its forecast does not come again as a
// pending row. The approximate match of the cash flow stays out of the export, as before. Invented data.
const vacation = {
  date: '2027-01-04', description: 'Férias', amountCents: 290000, source: 'payroll', sourceId: 'emp-1', accountId: 'chk',
  certainty: 'estimated',
  launch: { kind: 'payroll', employmentId: 'emp-1', eventKey: 'vacation:vac-1', dueDate: '2027-01-04', type: 'INCOME', categoryName: 'SALARY', accountId: 'chk', description: 'Férias', amount: 2900 },
};
const thirteenth = { ...vacation, date: '2026-12-20', description: '13º salário (2ª parcela)', amountCents: 150000, launch: { ...vacation.launch, eventKey: 'thirteenth:2026:2', dueDate: '2026-12-20', amount: 1500 } };
const covered = vi.fn(async (..._args: unknown[]) => [] as unknown[]);
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    account: { findMany: vi.fn(async () => [{ id: 'chk' }]) },
    recurringTransaction: { findMany: vi.fn(async () => []) },
    transaction: { findMany: covered },
  },
}));
vi.mock('../dashboard/cash-flow.loader.js', () => ({ recurrenceEvents: vi.fn(async () => []), payrollEvents: vi.fn(() => [thirteenth, vacation]) }));
vi.mock('../payroll/payroll.links.js', () => ({ loadPayrollLinks: vi.fn(async () => [{ data: { employmentId: 'emp-1' } }]) }));

const { prismaMaxFinExportDb } = await import('./maxfin-export.pending.js');
const pending = async () => {
  const db = prismaMaxFinExportDb() as unknown as { pendingOccurrences: (p: { householdId: string; month: string }) => Promise<Array<{ description: string }>> };
  return (await db.pendingOccurrences({ householdId: 'hh', month: '2026-12' })).map((r) => r.description);
};

describe('mirror: an event of a job covered by an entry is not a pending forecast', () => {
  it('nothing covered: both forecasts are pending', async () => {
    covered.mockResolvedValueOnce([]);
    expect(await pending()).toEqual(['13º salário (2ª parcela)', 'Férias']);
  });

  it('the vacation covered by an entry of 30/12 leaves; the 13th stays', async () => {
    covered.mockResolvedValueOnce([
      { id: 'tx-1', date: new Date('2026-12-30T00:00:00.000Z'), amount: { toNumber: () => 2750 }, competenceMonth: '2027-01', payrollEmploymentId: 'emp-1', payrollEventKey: 'vacation:vac-1' },
    ]);
    expect(await pending()).toEqual(['13º salário (2ª parcela)']);
  });
});
