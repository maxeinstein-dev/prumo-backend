import { describe, expect, it, vi } from 'vitest';

// The spreadsheet mirror sums a calendar month: an entry only covers an occurrence of the recurrence when it counts for
// that occurrence's own month (P34). Invented data.
const recurrenceEvents = vi.fn(async (..._args: unknown[]) => [] as never[]);
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    account: { findMany: vi.fn(async () => [{ id: 'chk' }]) },
    recurringTransaction: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock('../dashboard/cash-flow.loader.js', () => ({ recurrenceEvents, payrollEvents: vi.fn(() => []) }));
vi.mock('../payroll/payroll.links.js', () => ({ loadPayrollLinks: vi.fn(async () => []) }));

const { prismaMaxFinExportDb } = await import('./maxfin-export.pending.js');

describe('mirror: pending occurrences ask the projection for month coverage', () => {
  it('passes monthCoverage so an entry of 28/11 does not hide December\'s occurrence', async () => {
    const db = prismaMaxFinExportDb() as unknown as { pendingOccurrences: (p: { householdId: string; month: string }) => Promise<unknown[]> };
    await db.pendingOccurrences({ householdId: 'hh', month: '2026-12' });
    expect(recurrenceEvents.mock.calls[0]![5]).toEqual({ monthCoverage: true });
  });
});
