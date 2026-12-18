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

    it('linking a recurrence that already exists creates no other and never overwrites its amount, with or without the salary informed', async () => {
      const mine = await prisma.recurringTransaction.create({
        data: { householdId, accountId: account, categoryName: 'SALARY', description: 'Meu salario', amount: 2500, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2027, 0, 5) },
      });
      const out = await service.createEmployment(input({ createSalaryRecurrence: false, grossSalary: undefined, recurringTransactionId: mine.id }), ctx());
      expect(out.recurringTransactionId).toBe(mine.id);
      expect(await prisma.recurringTransaction.count({ where: { householdId } })).toBe(1);
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: mine.id } })).amount.toNumber()).toBe(2500);
      await prisma.employment.deleteMany();
      await service.createEmployment(input({ createSalaryRecurrence: false, recurringTransactionId: mine.id }), ctx());
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: mine.id } })).amount.toNumber()).toBe(2500);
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

  // ---- Review of P40 L1 -------------------------------------------------------------------------------------------------

  const recOf = (over: Record<string, unknown> = {}) =>
    prisma.recurringTransaction.create({
      data: { householdId, accountId: account, categoryName: 'SALARY', description: 'Meu salario', amount: 2500, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2027, 0, 5), ...over },
    });
  const amountOf = async (id: string) => (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id } })).amount.toNumber();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const todayIso = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const plain = (extra: Record<string, unknown> = {}) => input({ createSalaryRecurrence: false, grossSalary: undefined, ...extra });

  describe('when the amount of the recurrence is synced', () => {
    it('editing only the employer leaves the amount alone', async () => {
      const out = await service.createEmployment(input(), ctx());
      await prisma.recurringTransaction.update({ where: { id: out.recurringTransactionId! }, data: { amount: 1234 } });
      await service.updateEmployment(householdId, out.id, { employer: 'Outra Empresa' }, ctx());
      expect(await amountOf(out.recurringTransactionId!)).toBe(1234);
    });

    it('what changes the net (dependents) does carry it', async () => {
      const out = await service.createEmployment(input({ grossSalary: 6000 }), ctx());
      const before = await amountOf(out.recurringTransactionId!);
      await service.updateEmployment(householdId, out.id, { dependents: 3 }, ctx());
      expect(await amountOf(out.recurringTransactionId!)).toBeGreaterThan(before);
    });

    it('a fixed item that changes the net carries it too', async () => {
      const out = await service.createEmployment(input(), ctx());
      const before = await amountOf(out.recurringTransactionId!);
      await service.items.create(householdId, out.id, { name: 'Plano', kind: 'DEDUCTION', inInssBase: false, inIrrfBase: false, inFgtsBase: false, calcMode: 'FIXED_MONTHLY', value: { amount: 300, startDate: '2025-01-01' } });
      expect(await amountOf(out.recurringTransactionId!)).toBeLessThan(before);
    });

    it('a recurrence linked by hand that follows the last amount is not touched when the salary changes', async () => {
      const mine = await recOf({ followLastAmount: true });
      const out = await service.createEmployment(plain({ recurringTransactionId: mine.id }), ctx());
      await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2025-02-01' });
      expect(await amountOf(mine.id)).toBe(2500);
    });

    it('a recurrence linked by hand with another forecast strategy is not touched either', async () => {
      const mine = await recOf({ forecastStrategy: 'CONSERVATIVE' });
      const out = await service.createEmployment(plain({ recurringTransactionId: mine.id }), ctx());
      await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2025-02-01' });
      expect(await amountOf(mine.id)).toBe(2500);
    });

    it('a recurrence linked by hand with a fixed value follows the salary from the next change on, but linking never overwrites it', async () => {
      const mine = await recOf();
      const out = await service.createEmployment(plain({ recurringTransactionId: mine.id, grossSalary: 3000 }), ctx());
      expect(await amountOf(mine.id)).toBe(2500);
      await service.salaries.create(householdId, out.id, { amount: 4000, startDate: '2025-02-01' });
      expect(await amountOf(mine.id)).not.toBe(2500);
    });

    it('the recurrence the employment created follows the salary even if it was set to follow the last amount', async () => {
      const out = await service.createEmployment(input(), ctx());
      await prisma.recurringTransaction.update({ where: { id: out.recurringTransactionId! }, data: { followLastAmount: true, forecastStrategy: 'CONSERVATIVE' } });
      const before = await amountOf(out.recurringTransactionId!);
      await service.salaries.create(householdId, out.id, { amount: 6000, startDate: '2025-02-01' });
      expect(await amountOf(out.recurringTransactionId!)).toBeGreaterThan(before);
    });

    it('a raise that starts this month already counts when the next run pays this month (pay day already gone)', async () => {
      if (new Date().getDate() === 1) return; // the next run would be today's month, not the next one
      const out = await service.createEmployment(input({ payDay: 1 }), ctx());
      const month = todayIso().slice(0, 7);
      await service.salaries.create(householdId, out.id, { amount: 9000, startDate: `${month}-01` });
      expect(await amountOf(out.recurringTransactionId!)).toBeGreaterThan(5000);
    });
  });

  describe('a salary recurrence that looks like the one being created', () => {
    const similar = (over: Record<string, unknown> = {}) => service.createEmployment(input(over), ctx());

    it('an active income recurrence with the salary category: 409 with its id, and nothing is created', async () => {
      const old = await recOf();
      await expect(similar()).rejects.toMatchObject({ statusCode: 409, code: 'SIMILAR_SALARY_RECURRENCE', details: { id: [old.id] }, params: { id: old.id } });
      expect(await prisma.employment.count()).toBe(0);
      expect(await prisma.person.count()).toBe(0);
      expect(await prisma.recurringTransaction.count()).toBe(1);
    });

    it('the same name (the employer in the description) or a net within 5% counts, whatever the category', async () => {
      const byName = await recOf({ categoryName: 'OTHER_INCOME', description: 'Pix da ACME mensal', amount: 100 });
      await expect(similar()).rejects.toMatchObject({ details: { id: [byName.id] } });
      await prisma.recurringTransaction.delete({ where: { id: byName.id } });
      const probe = await service.createEmployment(input(), ctx());
      const net = await amountOf(probe.recurringTransactionId!);
      await prisma.employment.deleteMany();
      await prisma.recurringTransaction.deleteMany();
      const byAmount = await recOf({ categoryName: 'OTHER_INCOME', description: 'Renda mensal', amount: net * 1.03 });
      await expect(similar()).rejects.toMatchObject({ details: { id: [byAmount.id] } });
    });

    it('an expense, an inactive one, a far amount or one that already feeds a job is not a candidate', async () => {
      await recOf({ categoryName: 'HOUSING', description: 'Acme aluguel', amount: 2500 });
      await recOf({ isActive: false });
      await recOf({ categoryName: 'OTHER_INCOME', description: 'Renda mensal', amount: 40 });
      const taken = await recOf({ description: 'Salario da Bia' });
      await prisma.employment.create({ data: { householdId, personId: (await prisma.person.create({ data: { householdId, name: 'Bia' } })).id, employer: 'Beta', admissionDate: new Date(Date.UTC(2025, 0, 10)), recurringTransactionId: taken.id } });
      const out = await similar();
      expect(out.recurringTransactionId).toBeTruthy();
    });

    it('asking to create another anyway goes through', async () => {
      await recOf();
      const out = await similar({ ignoreSimilarRecurrence: true });
      expect(out.recurringTransactionId).toBeTruthy();
      expect(await prisma.recurringTransaction.count()).toBe(2);
    });

    it('the same on an edit that creates the recurrence', async () => {
      const job = await service.createEmployment(input({ createSalaryRecurrence: false }), ctx());
      const old = await recOf();
      await expect(service.updateEmployment(householdId, job.id, { createSalaryRecurrence: true }, ctx())).rejects.toMatchObject({ code: 'SIMILAR_SALARY_RECURRENCE', details: { id: [old.id] } });
      const done = await service.updateEmployment(householdId, job.id, { createSalaryRecurrence: true, ignoreSimilarRecurrence: true }, ctx());
      expect(done.recurringTransactionId).toBeTruthy();
    });
  });

  describe('a salary already entered this month', () => {
    it('the job adopts it instead of creating another, when the pay day is still ahead', async () => {
      // The service reads today in UTC: the local calendar day differs from it in the evening (after 21h in Sao Paulo)
      const utc = new Date().toISOString();
      const day = Number(utc.slice(8, 10));
      if (day > 26) return; // no room for a pay day after today in this month
      const entered = await prisma.transaction.create({
        data: { householdId, type: 'INCOME', accountId: account, categoryName: 'SALARY', amount: 2700, description: 'Salario Acme', date: new Date(Date.UTC(Number(utc.slice(0, 4)), Number(utc.slice(5, 7)) - 1, day)), paid: true },
      });
      const out = await service.createEmployment(input({ payDay: day + 1 }), ctx());
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: out.recurringTransactionId! } });
      expect(iso(rec.nextRunAt).slice(0, 7)).toBe(utc.slice(0, 7));
      const recurring = await import('../recurring-transactions/recurring-transactions.service.js');
      await recurring.executeRecurringTransaction(rec.id, householdId, {});
      const rows = await prisma.transaction.findMany({ where: { householdId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(entered.id);
      expect(rows[0]!.recurringTransactionId).toBe(rec.id);
    });
  });

  describe('the end of the job and the recurrence the job turned off', () => {
    it('taking the end date away puts a recurrence that the job turned off back on, at the next pay day', async () => {
      const out = await service.createEmployment(input(), ctx());
      const recId = out.recurringTransactionId!;
      await service.updateEmployment(householdId, out.id, { endDate: '2026-01-31' }, ctx());
      await prisma.recurringTransaction.update({ where: { id: recId }, data: { isActive: false, nextRunAt: new Date(Date.UTC(2026, 1, 5)) } }); // what the job does when it runs out
      await service.updateEmployment(householdId, out.id, { endDate: null }, ctx());
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: recId } });
      expect(rec).toMatchObject({ isActive: true, endDate: null });
      expect(iso(rec.nextRunAt) > todayIso()).toBe(true);
      expect(Number(iso(rec.nextRunAt).slice(8, 10))).toBe(5);
    });

    it('moving the end date to the future does the same', async () => {
      const out = await service.createEmployment(input(), ctx());
      const recId = out.recurringTransactionId!;
      await service.updateEmployment(householdId, out.id, { endDate: '2026-01-31' }, ctx());
      await prisma.recurringTransaction.update({ where: { id: recId }, data: { isActive: false, nextRunAt: new Date(Date.UTC(2026, 1, 5)) } });
      const future = `${new Date().getFullYear() + 1}-12-31`;
      await service.updateEmployment(householdId, out.id, { endDate: future }, ctx());
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: recId } });
      expect(rec.isActive).toBe(true);
      expect(iso(rec.endDate!)).toBe(future);
      expect(iso(rec.nextRunAt) > todayIso()).toBe(true);
    });

    it('turning the employment off turns the recurrence it made off; turning it on turns it back on', async () => {
      const out = await service.createEmployment(input(), ctx());
      await service.updateEmployment(householdId, out.id, { isActive: false }, ctx());
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: out.recurringTransactionId! } })).isActive).toBe(false);
      await service.updateEmployment(householdId, out.id, { isActive: true }, ctx());
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: out.recurringTransactionId! } })).isActive).toBe(true);
    });

    it('a recurrence linked by hand is not turned off with the employment', async () => {
      const mine = await recOf();
      const out = await service.createEmployment(plain({ recurringTransactionId: mine.id }), ctx());
      await service.updateEmployment(householdId, out.id, { isActive: false }, ctx());
      expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: mine.id } })).isActive).toBe(true);
    });
  });

  describe('the person "this is me"', () => {
    it('an inactive one linked to the user is made active again instead of creating another', async () => {
      const me = await prisma.person.create({ data: { householdId, name: 'Eu Mesma', userId, isActive: false } });
      const out = await service.createEmployment(plain(), ctx());
      expect(out.personId).toBe(me.id);
      expect(await prisma.person.count({ where: { householdId } })).toBe(1);
      expect((await prisma.person.findUniqueOrThrow({ where: { id: me.id } })).isActive).toBe(true);
    });

    it('an active one wins over an inactive one', async () => {
      await prisma.person.create({ data: { householdId, name: 'Antiga', userId, isActive: false } });
      const active = await prisma.person.create({ data: { householdId, name: 'Atual', userId } });
      const out = await service.createEmployment(plain(), ctx());
      expect(out.personId).toBe(active.id);
    });

    it('two first employments at once, and marking a person as me at the same time, leave one person linked', async () => {
      const bia = await prisma.person.create({ data: { householdId, name: 'Bia' } });
      const people = await import('../people/people.service.js');
      await Promise.all([
        service.createEmployment(plain(), ctx()),
        service.createEmployment(plain({ employer: 'Beta' }), ctx()),
        people.updatePerson(householdId, bia.id, { isMe: true }, userId),
      ]);
      expect(await prisma.person.count({ where: { householdId, userId } })).toBe(1);
    });
  });
});
