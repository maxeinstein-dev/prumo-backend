import { execSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * A recurrence never generates an occurrence after its end date, whichever path asks for it: the daily job, the manual
 * execute, and the PATCH that sets the end date. Until now only the run AFTER the last one noticed the end, so an end
 * date set after the last run (nextRunAt 01/01, endDate 31/12) still produced the January occurrence.
 * Invented data only. Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 * Run with TZ=America/Sao_Paulo.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);

describe.skipIf(!adminUrl)('end date of a recurrence, on a real database', () => {
  const scratch = `prumo_test_recend_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./recurring-transactions.service.js');
  let job: typeof import('../../jobs/processRecurrences.js');

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const scratchUrl = new URL(adminUrl!);
    scratchUrl.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: scratchUrl.toString() } });
    process.env.DATABASE_URL = scratchUrl.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    service = await import('./recurring-transactions.service.js');
    job = await import('../../jobs/processRecurrences.js');
  }, 180_000);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** The Brazilian day the code reads as "today" (09:00 local, well inside the day). */
  const setToday = (y: number, m: number, d: number) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(y, m - 1, d, 9, 0));
  };

  async function recurrence(input: { nextRunAt: string; endDate: string | null; isActive?: boolean; frequency?: 'MONTHLY' | 'WEEKLY'; startDate?: string }) {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const account = await prisma.account.create({ data: { householdId: household.id, name: 'Conta', type: 'CHECKING', balance: 10000, availableBalance: 10000 } });
    const row = await prisma.recurringTransaction.create({
      data: {
        householdId: household.id,
        accountId: account.id,
        categoryName: 'HOUSING',
        amount: 100,
        description: 'Aluguel Teste',
        frequency: input.frequency ?? 'MONTHLY',
        startDate: utc(input.startDate ?? '2026-06-01'),
        nextRunAt: utc(input.nextRunAt),
        endDate: input.endDate ? utc(input.endDate) : null,
        isActive: input.isActive ?? true,
      },
    });
    return { householdId: household.id, id: row.id };
  }
  const occurrences = (id: string) => prisma.transaction.findMany({ where: { recurringTransactionId: id } });
  const stored = (id: string) => prisma.recurringTransaction.findUniqueOrThrow({ where: { id } });

  describe('the daily job', () => {
    it('creates nothing on 01/01 for a recurrence ended on 31/12, and deactivates it', async () => {
      const r = await recurrence({ nextRunAt: '2027-01-01', endDate: '2026-12-31' });
      setToday(2027, 1, 1);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await job.processDueRecurringTransactions();
      expect(await occurrences(r.id)).toHaveLength(0);
      expect(await stored(r.id)).toMatchObject({ isActive: false });
    });

    it('still creates the last occurrence when it falls ON the end date, and deactivates after it', async () => {
      const r = await recurrence({ nextRunAt: '2026-12-31', endDate: '2026-12-31', startDate: '2026-12-31' });
      setToday(2026, 12, 31);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await job.processDueRecurringTransactions();
      expect(await occurrences(r.id)).toHaveLength(1);
      expect(await stored(r.id)).toMatchObject({ isActive: false });
    });
  });

  describe('executeRecurringTransaction', () => {
    it('refuses (400) an occurrence dated after the end date and creates nothing', async () => {
      const r = await recurrence({ nextRunAt: '2027-01-01', endDate: '2026-12-31' });
      setToday(2027, 1, 1);
      await expect(service.executeRecurringTransaction(r.id, r.householdId, { date: utc('2027-01-01') })).rejects.toMatchObject({ statusCode: 400 });
      expect(await occurrences(r.id)).toHaveLength(0);
      expect(await stored(r.id)).toMatchObject({ nextRunAt: utc('2027-01-01') });
    });

    it('refuses a manual date after the end date even when the scheduled run is still inside it', async () => {
      const r = await recurrence({ nextRunAt: '2026-12-20', endDate: '2026-12-31' });
      setToday(2026, 12, 20);
      await expect(service.executeRecurringTransaction(r.id, r.householdId, { date: utc('2027-01-05') })).rejects.toMatchObject({ statusCode: 400 });
      expect(await occurrences(r.id)).toHaveLength(0);
    });

    it('still executes an occurrence inside the period', async () => {
      const r = await recurrence({ nextRunAt: '2026-12-20', endDate: '2026-12-31' });
      setToday(2026, 12, 20);
      const result = await service.executeRecurringTransaction(r.id, r.householdId, { date: utc('2026-12-20') });
      expect(result.skipped).toBe(false);
      expect(await occurrences(r.id)).toHaveLength(1);
    });
  });

  describe('PATCH of the recurrence', () => {
    it('deactivates at once when the new end date is before the next run', async () => {
      const r = await recurrence({ nextRunAt: '2027-01-01', endDate: null });
      setToday(2026, 12, 10);
      const updated = await service.updateRecurringTransaction(r.id, r.householdId, { endDate: utc('2026-12-31') });
      expect(updated).toMatchObject({ isActive: false });
      expect(await stored(r.id)).toMatchObject({ isActive: false });
    });

    it('keeps it active when the end date is on or after the next run', async () => {
      const r = await recurrence({ nextRunAt: '2027-01-01', endDate: null });
      setToday(2026, 12, 10);
      await service.updateRecurringTransaction(r.id, r.householdId, { endDate: utc('2027-01-01') });
      expect(await stored(r.id)).toMatchObject({ isActive: true });
    });

    it('does not run the immediate occurrence of an update that ends the recurrence', async () => {
      const r = await recurrence({ nextRunAt: '2026-12-10', endDate: null });
      setToday(2026, 12, 10);
      await service.updateRecurringTransaction(r.id, r.householdId, { endDate: utc('2026-12-09') });
      expect(await occurrences(r.id)).toHaveLength(0);
      expect(await stored(r.id)).toMatchObject({ isActive: false });
    });
  });

  describe('the list of due recurrences', () => {
    it('leaves out one whose end date is before its due date', async () => {
      const ended = await recurrence({ nextRunAt: '2027-01-01', endDate: '2026-12-31' });
      const live = await recurrence({ nextRunAt: '2027-01-01', endDate: '2027-06-30' });
      setToday(2027, 1, 1);
      const dueEnded = await service.getDueRecurringTransactions(ended.householdId);
      const dueLive = await service.getDueRecurringTransactions(live.householdId);
      expect(dueEnded.map((d) => d.id)).toEqual([]);
      expect(dueLive.map((d) => d.id)).toEqual([live.id]);
    });
  });
});
