import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P40 L1 follow-up: a raise that starts next month reaches the amount of the salary recurrence when the job runs this
 * month's occurrence (nothing edits the employment in between). Real PostgreSQL, invented data. Opt-in like the other
 * *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 *
 * Today is 2026-12-10; the salary is paid on the 5th, so the recurrence first runs on 2027-01-05 (paying December).
 * A raise from 2027-01-01 is a January competence: it is paid on 2027-02-05, the run after the one of 2027-01-05.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../shared/config/env.js', () => ({ env: {} }));
vi.mock('../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('the job carries a future raise to the salary recurrence', () => {
  const scratch = `prumo_test_salary_job_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('../modules/payroll/payroll.service.js');
  let schema: typeof import('../modules/payroll/payroll.schema.js');
  let salaryRec: typeof import('../modules/payroll/payroll.salary-recurrence.js');
  let links: typeof import('../modules/payroll/payroll.links.js');
  let job: typeof import('./processRecurrences.js');
  let householdId: string;
  let userId: string;
  let account: string;

  const ctx = () => ({ userId, locale: 'pt-BR' as const });
  const input = (over: Record<string, unknown> = {}) =>
    schema.createEmploymentSchema.parse({
      householdId,
      employer: 'Acme',
      admissionDate: '2025-01-10',
      payDay: 5,
      accountId: account,
      grossSalary: 3000,
      createSalaryRecurrence: true,
      ...over,
    });
  const amountOf = async (id: string) => Math.round((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id } })).amount.toNumber() * 100);
  const netOfPaymentMonth = async (employmentId: string, month: string) => {
    const row = await prisma.employment.findUniqueOrThrow({ where: { id: employmentId }, include: links.employmentInclude });
    return salaryRec.regularNetCents(links.toEmploymentData(row), month)!;
  };
  const runJobOn = async (iso: string) => {
    vi.setSystemTime(new Date(iso));
    await job.processDueRecurringTransactions();
  };

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    service = await import('../modules/payroll/payroll.service.js');
    schema = await import('../modules/payroll/payroll.schema.js');
    salaryRec = await import('../modules/payroll/payroll.salary-recurrence.js');
    links = await import('../modules/payroll/payroll.links.js');
    job = await import('./processRecurrences.js');
  }, 180_000);

  afterAll(async () => {
    vi.useRealTimers();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  beforeEach(async () => {
    vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
    await prisma.transaction.deleteMany();
    await prisma.employment.deleteMany();
    await prisma.recurringTransaction.deleteMany();
    await prisma.person.deleteMany();
    await prisma.account.deleteMany();
    await prisma.household.deleteMany();
    await prisma.user.deleteMany();
    userId = (await prisma.user.create({ data: { email: `ana-${Date.now()}@example.test`, displayName: 'Ana Teste' } })).id;
    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    account = (await prisma.account.create({ data: { householdId, name: 'Conta Alfa', type: 'CHECKING', balance: 0, totalBalance: 0, availableBalance: 0 } })).id;
  });

  it('the recurrence made by the employment takes the net of the raise after the job runs this month', async () => {
    const out = await service.createEmployment(input(), ctx());
    const recId = out.recurringTransactionId!;
    await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2027-01-01' });
    const before = await netOfPaymentMonth(out.id, '2027-01');
    expect(await amountOf(recId)).toBe(before); // the raise is not paid yet by the run of January 5th: still the old net

    await runJobOn('2027-01-05T12:00:00.000Z');

    expect(await prisma.transaction.count({ where: { recurringTransactionId: recId } })).toBe(1);
    const after = await netOfPaymentMonth(out.id, '2027-02');
    expect(after).toBeGreaterThan(before);
    expect(await amountOf(recId)).toBe(after);
  });

  it('the occurrence of this month keeps the amount it was due with', async () => {
    const out = await service.createEmployment(input(), ctx());
    const old = await amountOf(out.recurringTransactionId!);
    await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2027-01-01' });
    await runJobOn('2027-01-05T12:00:00.000Z');
    const posted = await prisma.transaction.findFirstOrThrow({ where: { recurringTransactionId: out.recurringTransactionId! } });
    expect(Math.round(posted.amount.toNumber() * 100)).toBe(old);
  });

  it('a recurrence linked by hand that follows the last amount is left alone', async () => {
    const mine = await prisma.recurringTransaction.create({
      data: { householdId, accountId: account, categoryName: 'SALARY', description: 'Meu salario', amount: 2500, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2027, 0, 5), followLastAmount: true },
    });
    const out = await service.createEmployment(input({ createSalaryRecurrence: false, recurringTransactionId: mine.id }), ctx());
    await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2027-01-01' });
    await runJobOn('2027-01-05T12:00:00.000Z');
    expect(await amountOf(mine.id)).toBe(250_000);
  });

  it('a failure to carry the raise is only a warning: the occurrence is created and the job does not fail', async () => {
    const out = await service.createEmployment(input(), ctx());
    await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2027-01-01' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spy = vi.spyOn(salaryRec, 'syncSalaryRecurrenceOf').mockRejectedValue(new Error('boom'));
    await expect(runJobOn('2027-01-05T12:00:00.000Z')).resolves.toBeUndefined();
    spy.mockRestore();
    expect(await prisma.transaction.count({ where: { recurringTransactionId: out.recurringTransactionId! } })).toBe(1);
    expect(warn).toHaveBeenCalled();
  });
});
