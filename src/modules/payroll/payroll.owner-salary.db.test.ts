import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P40 L1: registering the user's own job.
 *  - without a person marked "this is me" one is created (named after the user) and owns the employment; never two;
 *  - the employment can create the income recurrence of the net salary (or link one), all in one transaction, and the
 *    recurrence follows the salary, the pay day and the end of the job;
 *  - the net salary then counts as the expected income (the base the Economias screen reads).
 * Against a real PostgreSQL. Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (node ../../tools/with-smoke-pg.mjs does it).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('own employment: owner and salary recurrence (P40 L1), on a real database', () => {
  const scratch = `prumo_test_p40l1_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let service: typeof import('./payroll.service.js');
  let schema: typeof import('./payroll.schema.js');
  let links: typeof import('./payroll.links.js');
  let base: typeof import('../budgets/income-base.js');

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
  // @db.Date columns come back at UTC midnight
  const day = (d: Date) => Number(d.toISOString().slice(8, 10));
  const today = () => new Date();
  const monthOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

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
    service = await import('./payroll.service.js');
    schema = await import('./payroll.schema.js');
    links = await import('./payroll.links.js');
    base = await import('../budgets/income-base.js');
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  beforeEach(async () => {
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

  describe('the owner', () => {
    it('without a person marked "this is me", creates it with the name of the user and makes it the owner', async () => {
      const out = await service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined }), ctx());
      const people = await prisma.person.findMany({ where: { householdId } });
      expect(people).toHaveLength(1);
      expect(people[0]).toMatchObject({ name: 'Ana Teste', userId, isActive: true });
      expect(out.personId).toBe(people[0]!.id);
    });

    it('a second employment reuses that person: never two "this is me"', async () => {
      await service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined }), ctx());
      await service.createEmployment(input({ employer: 'Beta', createSalaryRecurrence: false, grossSalary: undefined }), ctx());
      expect(await prisma.person.count({ where: { householdId } })).toBe(1);
      expect(await prisma.person.count({ where: { householdId, userId } })).toBe(1);
    });

    it('an existing person marked "this is me" is the owner; nobody is created', async () => {
      const me = await prisma.person.create({ data: { householdId, name: 'Eu Mesma', userId } });
      const out = await service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined }), ctx());
      expect(out.personId).toBe(me.id);
      expect(await prisma.person.count({ where: { householdId } })).toBe(1);
    });

    it('other people without the mark do not stop the creation of "this is me"', async () => {
      await prisma.person.create({ data: { householdId, name: 'Bia' } });
      const out = await service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined }), ctx());
      const mine = await prisma.person.findFirst({ where: { householdId, userId } });
      expect(out.personId).toBe(mine!.id);
      expect(await prisma.person.count({ where: { householdId } })).toBe(2);
    });

    it('an explicit person is respected and nobody is created', async () => {
      const bia = await prisma.person.create({ data: { householdId, name: 'Bia' } });
      const out = await service.createEmployment(input({ personId: bia.id, createSalaryRecurrence: false, grossSalary: undefined }), ctx());
      expect(out.personId).toBe(bia.id);
      expect(await prisma.person.count({ where: { householdId } })).toBe(1);
    });

    it('a failure after the person was made leaves nothing behind (one transaction)', async () => {
      const taken = await prisma.recurringTransaction.create({
        data: { householdId, accountId: account, categoryName: 'SALARY', description: 'Salario Antigo', amount: 100, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2027, 0, 5) },
      });
      await service.createEmployment(input({ personId: (await prisma.person.create({ data: { householdId, name: 'Bia' } })).id, createSalaryRecurrence: false, grossSalary: undefined, recurringTransactionId: taken.id }), ctx());
      const before = await prisma.person.count({ where: { householdId } });
      // The recurrence already feeds the first employment: the unique key fails AFTER the owner would have been made
      await expect(service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined, recurringTransactionId: taken.id }), ctx())).rejects.toMatchObject({ statusCode: 409 });
      expect(await prisma.person.count({ where: { householdId } })).toBe(before);
      expect(await prisma.employment.count({ where: { householdId } })).toBe(1);
    });
  });

  describe('the salary recurrence', () => {
    it('creates the income recurrence with pay day, account, salary category and the net as amount, linked to the employment', async () => {
      const out = await service.createEmployment(input(), ctx());
      expect(out.recurringTransactionId).toBeTruthy();
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: out.recurringTransactionId! } });
      expect(rec).toMatchObject({ householdId, accountId: account, categoryName: 'SALARY', frequency: 'MONTHLY', isActive: true, endDate: null });
      expect(rec.description).toContain('Acme');
      expect(day(rec.startDate)).toBe(5);
      expect(day(rec.nextRunAt)).toBe(5);
      expect(rec.nextRunAt.getTime()).toBeGreaterThan(Date.now()); // the first run is ahead: nothing is posted on the spot
      const amount = rec.amount.toNumber();
      expect(amount).toBeGreaterThan(2000);
      expect(amount).toBeLessThan(3000);
      expect(await prisma.transaction.count({ where: { householdId } })).toBe(0);
      expect((await prisma.employmentSalary.findMany({ where: { employmentId: out.id } })).map((s) => s.amount.toNumber())).toEqual([3000]);
    });

    it('the net salary becomes the expected income of the month (what Economias reads)', async () => {
      const out = await service.createEmployment(input(), ctx());
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: out.recurringTransactionId! } });
      const set = await links.loadPayrollLinks(householdId);
      const net = base.habitualNetSalaryCents(set, monthOf(today()));
      expect(net).not.toBeNull();
      expect(net).toBeGreaterThan(0);
      expect(net).toBe(Math.round(rec.amount.toNumber() * 100));
    });

    it('without the creation of the recurrence (nothing linked) there is no expected income: the defect the lot fixes', async () => {
      await service.createEmployment(input({ createSalaryRecurrence: false }), ctx());
      expect(base.habitualNetSalaryCents(await links.loadPayrollLinks(householdId), monthOf(today()))).toBeNull();
    });

    it('creating the recurrence needs the receiving account and the salary: 400, nothing created', async () => {
      await expect(service.createEmployment(input({ accountId: undefined }), ctx())).rejects.toMatchObject({ statusCode: 400 });
      await expect(service.createEmployment(input({ grossSalary: undefined }), ctx())).rejects.toMatchObject({ statusCode: 400 });
      expect(await prisma.employment.count()).toBe(0);
      expect(await prisma.person.count()).toBe(0);
      expect(await prisma.recurringTransaction.count()).toBe(0);
    });

    it('asking to create and to link at once is a 400', async () => {
      await expect(service.createEmployment(input({ recurringTransactionId: '00000000-0000-4000-8000-0000000000a1' }), ctx())).rejects.toMatchObject({ statusCode: 400 });
    });

    it('a credit card cannot receive the salary: 400 and no person, employment or recurrence', async () => {
      const card = await prisma.account.create({ data: { householdId, name: 'Cartao', type: 'CREDIT', balance: 0, totalBalance: 0, availableBalance: 0 } });
      await expect(service.createEmployment(input({ accountId: card.id }), ctx())).rejects.toMatchObject({ statusCode: 400 });
      expect(await prisma.person.count()).toBe(0);
      expect(await prisma.recurringTransaction.count()).toBe(0);
    });

    it('linking a recurrence that already exists creates no other; with the salary informed it takes the net, without it stays as it was', async () => {
      const mine = await prisma.recurringTransaction.create({
        data: { householdId, accountId: account, categoryName: 'SALARY', description: 'Meu salario', amount: 2500, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2027, 0, 5) },
      });
      const out = await service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined, recurringTransactionId: mine.id }), ctx());
      expect(out.recurringTransactionId).toBe(mine.id);
      expect(await prisma.recurringTransaction.count({ where: { householdId } })).toBe(1);
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: mine.id } })).amount.toNumber()).toBe(2500);
      await prisma.employment.deleteMany();
      await service.createEmployment(input({ createSalaryRecurrence: false, recurringTransactionId: mine.id }), ctx());
      const amount = (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: mine.id } })).amount.toNumber();
      expect(amount).not.toBe(2500);
      expect(amount).toBeGreaterThan(2000);
    });

    it('a salary that changes carries the net to the linked recurrence (create, edit and remove of an entry)', async () => {
      const out = await service.createEmployment(input(), ctx());
      const recId = out.recurringTransactionId!;
      const amountOf = async () => (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: recId } })).amount.toNumber();
      const first = await amountOf();
      const raise = await service.salaries.create(householdId, out.id, { amount: 5000, startDate: '2025-02-01' });
      const second = await amountOf();
      expect(second).toBeGreaterThan(first);
      await service.salaries.update(householdId, out.id, (raise as { id: string }).id, { amount: 6000 });
      expect(await amountOf()).toBeGreaterThan(second);
      await service.salaries.remove(householdId, out.id, (raise as { id: string }).id);
      expect(await amountOf()).toBe(first);
    });

    it('a salary changed on an employment without a linked recurrence touches no recurrence', async () => {
      const out = await service.createEmployment(input({ createSalaryRecurrence: false }), ctx());
      await service.salaries.create(householdId, out.id, { amount: 5000, startDate: '2025-02-01' });
      expect(await prisma.recurringTransaction.count()).toBe(0);
    });

    it('ending the employment puts the end date on the recurrence; clearing it takes it back', async () => {
      const out = await service.createEmployment(input(), ctx());
      const recId = out.recurringTransactionId!;
      await service.updateEmployment(householdId, out.id, { endDate: '2027-03-31' }, ctx());
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: recId } })).endDate?.toISOString().slice(0, 10)).toBe('2027-03-31');
      await service.updateEmployment(householdId, out.id, { endDate: null }, ctx());
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: recId } })).endDate).toBeNull();
    });

    it('a new pay day moves the day of the recurrence', async () => {
      const out = await service.createEmployment(input(), ctx());
      await service.updateEmployment(householdId, out.id, { payDay: 20 }, ctx());
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: out.recurringTransactionId! } });
      expect(day(rec.nextRunAt)).toBe(20);
      expect(day(rec.startDate)).toBe(20);
    });

    it('editing an employment that has no recurrence can create it (and a second request does not make another)', async () => {
      const out = await service.createEmployment(input({ createSalaryRecurrence: false }), ctx());
      const edited = await service.updateEmployment(householdId, out.id, { createSalaryRecurrence: true }, ctx());
      expect(edited.recurringTransactionId).toBeTruthy();
      await expect(service.updateEmployment(householdId, out.id, { createSalaryRecurrence: true }, ctx())).rejects.toMatchObject({ statusCode: 409 });
      expect(await prisma.recurringTransaction.count({ where: { householdId } })).toBe(1);
    });
  });
});
