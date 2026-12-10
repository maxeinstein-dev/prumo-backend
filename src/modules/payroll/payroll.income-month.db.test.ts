import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P40 L2 on a real PostgreSQL: one value for a month of income and one FGTS balance, whichever screen asks.
 * - December has the same total in the Renda overview (`months` of GET /payroll/events), in the yearly calendar (the sum
 *   of its entries) and in Economias (expectedIncomeByMonth).
 * - A bond that started in December has no 13th in June.
 * - The accumulated FGTS is the same on the employment detail, in the net worth (Patrimônio) and in Economias.
 * Today is 2026-12-10. Invented data only.
 *
 * Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL, a throwaway server).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

const TODAY = '2026-12-10';

describe.skipIf(!adminUrl)('P40 L2: one value for the month and one FGTS balance', () => {
  const scratch = `prumo_test_p40l2_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let payroll: typeof import('./payroll.service.js');
  let commitment: typeof import('../transactions/credit-card-commitment.js');
  let netWorth: typeof import('../dashboard/net-worth.loader.js');
  let savings: typeof import('../dashboard/savings-summary.loader.js');
  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const cents = (reais: number) => Math.round(reais * 100);

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    payroll = await import('./payroll.service.js');
    commitment = await import('../transactions/credit-card-commitment.js');
    netWorth = await import('../dashboard/net-worth.loader.js');
    savings = await import('../dashboard/savings-summary.loader.js');
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" `).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** A household with one account and one CLT employment (gross 4000) feeding an active monthly salary recurrence. */
  async function scenario(admission: string, opts: { endDate?: string; recurrenceEnd?: string; vale?: boolean; fgtsBalance?: { asOf: string; amount: number }; recurrence?: boolean } = {}) {
    const householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    const account = await prisma.account.create({ data: { householdId, name: 'Conta Alfa', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 } });
    const recurrence =
      opts.recurrence === false
        ? null
        : await prisma.recurringTransaction.create({
            data: { householdId, accountId: account.id, categoryName: 'SALARY', description: 'Salario Teste', amount: 3000, frequency: 'MONTHLY', startDate: day(admission), nextRunAt: day('2027-01-05'), ...(opts.recurrenceEnd ? { endDate: day(opts.recurrenceEnd) } : {}) },
          });
    const employment = await prisma.employment.create({
      data: { householdId, employer: 'Empresa Teste', admissionDate: day(admission), payDay: 5, accountId: account.id, recurringTransactionId: recurrence?.id ?? null, ...(opts.endDate ? { endDate: day(opts.endDate) } : {}) },
    });
    await prisma.employmentSalary.create({ data: { employmentId: employment.id, amount: 4000, startDate: day(admission) } });
    if (opts.vale) {
      const item = await prisma.employmentItem.create({ data: { employmentId: employment.id, name: 'Vale Teste', kind: 'EARNING' } });
      await prisma.employmentItemValue.create({ data: { itemId: item.id, amount: 600, startDate: day(admission) } });
    }
    if (opts.fgtsBalance) await prisma.employmentFgtsBalance.create({ data: { employmentId: employment.id, amount: opts.fgtsBalance.amount, asOfDate: day(opts.fgtsBalance.asOf) } });
    return { householdId, employmentId: employment.id };
  }

  /** What the yearly calendar sums for a month: every entry of the events, by payment date (cash benefits only). */
  const calendarTotalCents = (set: { salary: Array<{ paymentDate: string; net: number }>; thirteenth: Array<{ date: string; net: number }>; vacations: Array<{ paymentDate: string; net: number }>; birthdayWithdrawals: Array<{ date: string; amount: number }>; benefits: Array<{ paymentDate: string; amount: number; isAvailableCash: boolean }> }, month: string) =>
    [
      ...set.salary.filter((e) => e.paymentDate.startsWith(month)).map((e) => cents(e.net)),
      ...set.thirteenth.filter((e) => e.date.startsWith(month)).map((e) => cents(e.net)),
      ...set.vacations.filter((e) => e.paymentDate.startsWith(month)).map((e) => cents(e.net)),
      ...set.birthdayWithdrawals.filter((e) => e.date.startsWith(month)).map((e) => cents(e.amount)),
      ...set.benefits.filter((e) => e.paymentDate.startsWith(month) && e.isAvailableCash).map((e) => cents(e.amount)),
    ].reduce((a, b) => a + b, 0);

  it('December has the same total in the overview, the calendar and Economias, with the 13th and the voucher labelled', async () => {
    const { householdId } = await scenario('2026-01-01', { vale: true });
    const res = (await payroll.getHouseholdEvents(householdId, { from: '2026-01-01', to: '2026-12-31', includePast: true }, TODAY)) as never as {
      employments: Array<Parameters<typeof calendarTotalCents>[0] & { months: Array<{ month: string; total: number; salary: number; benefits: number; thirteenth: number }> }>;
    };
    const set = res.employments[0]!;
    const calendar = calendarTotalCents(set, '2026-12');
    const economias = (await commitment.expectedIncomeByMonth(householdId, ['2026-12'])).get('2026-12');
    const overview = set.months?.find((m) => m.month === '2026-12');

    expect(calendar).toBeGreaterThan(0);
    expect(economias).toBe(calendar);
    expect(overview).toBeDefined();
    expect(cents(overview!.total)).toBe(calendar);
    // The 13th is its own labelled part; the voucher is a benefit and is not in the net salary
    expect(overview!.thirteenth).toBeGreaterThan(0);
    expect(cents(overview!.benefits)).toBe(60000);
    expect(cents(overview!.total)).toBe(cents(overview!.salary) + cents(overview!.benefits) + cents(overview!.thirteenth));
  });

  it('a bond that ended in November: the last salary, paid in December, is expected income even though the recurrence ended in November', async () => {
    const { householdId } = await scenario('2026-01-01', { endDate: '2026-11-15', recurrenceEnd: '2026-11-30' });
    const res = (await payroll.getHouseholdEvents(householdId, { from: '2026-01-01', to: '2026-12-31', includePast: true }, TODAY)) as never as { employments: Array<Parameters<typeof calendarTotalCents>[0]> };
    const calendar = calendarTotalCents(res.employments[0]!, '2026-12');
    expect(calendar).toBeGreaterThan(0);
    expect((await commitment.expectedIncomeByMonth(householdId, ['2026-12'])).get('2026-12')).toBe(calendar);
    expect((await commitment.expectedIncomeByMonth(householdId, ['2027-01'])).get('2027-01')).toBe(0);
  });

  it('a bond that started in December has no 13th in June (nor anything before it started)', async () => {
    const { householdId } = await scenario('2026-12-01');
    const res = (await payroll.getHouseholdEvents(householdId, { from: '2026-01-01', to: '2026-12-31', includePast: true }, TODAY)) as never as {
      employments: Array<{ thirteenth: Array<{ date: string; installment: number; net: number }> }>;
    };
    const dates = res.employments[0]!.thirteenth.map((t) => t.date);
    expect(dates.filter((d) => d < '2026-12-01')).toEqual([]);
    // The whole 13th of the 1/12 comes in the second installment, in December
    expect(res.employments[0]!.thirteenth.map((t) => [t.installment, t.date])).toEqual([[2, '2026-12-20']]);
    expect(res.employments[0]!.thirteenth[0]!.net).toBeGreaterThan(0);
  });

  it('the accumulated FGTS is the same on the employment, in the net worth and in Economias', async () => {
    const { householdId, employmentId } = await scenario('2026-12-01', { fgtsBalance: { asOf: '2026-11-30', amount: 5000 } });
    const detail = (await payroll.getEmploymentEvents(householdId, employmentId, { from: '2026-10-01', to: '2027-12-31' }, TODAY)) as never as { fgts: { accumulatedToday: number } };
    const nw = await netWorth.loadNetWorth({ householdId, months: 3, today: day(TODAY) });
    const patrimonio = nw.composition.filter((c) => c.kind === 'fgts').reduce((s, c) => s + c.amount, 0);
    const eco = await savings.loadSavingsSummary({ householdId, month: '2026-12', today: TODAY });

    expect(detail.fgts.accumulatedToday).toBeGreaterThan(0);
    expect(cents(patrimonio)).toBe(cents(detail.fgts.accumulatedToday));
    expect(eco.accumulated.otherAssets.cents).toBe(cents(detail.fgts.accumulatedToday));
  });

  it('a bond with no informed balance that started this month: 0 in all three, none shows a deposit that has not happened yet', async () => {
    const { householdId, employmentId } = await scenario('2026-12-01');
    const detail = (await payroll.getEmploymentEvents(householdId, employmentId, { from: '2026-10-01', to: '2027-12-31' }, TODAY)) as never as { fgts: { accumulatedToday: number } };
    const nw = await netWorth.loadNetWorth({ householdId, months: 3, today: day(TODAY) });
    const eco = await savings.loadSavingsSummary({ householdId, month: '2026-12', today: TODAY });
    expect(detail.fgts.accumulatedToday).toBe(0);
    expect(nw.composition.filter((c) => c.kind === 'fgts').map((c) => c.amount)).toEqual([0]);
    expect(eco.accumulated.otherAssets.cents).toBe(0);
  });
});
