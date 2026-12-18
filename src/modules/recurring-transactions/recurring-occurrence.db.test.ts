import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P34 L3 on a real PostgreSQL: the actions the user takes on ONE occurrence of a recurrence.
 *  - skip the month (the service did not charge): the next date moves on, no entry is created, the skip is kept in the
 *    history of the recurrence and the forecast of that month no longer counts it;
 *  - link an entry that already exists ("Já paguei"), chosen among the candidates the L1 rule suggests;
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

describe.skipIf(!adminUrl)('actions on one occurrence of a recurrence (P34 L3), on a real database', () => {
  const scratch = `prumo_test_recocc_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let cashFlow: typeof import('../dashboard/cash-flow.loader.js');
  let occurrence: typeof import('./recurring-occurrence.js');
  let service: typeof import('./recurring-transactions.service.js');
  let unlink: typeof import('./recurring-unlink.js');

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
    cashFlow = await import('../dashboard/cash-flow.loader.js');
    occurrence = await import('./recurring-occurrence.js');
    service = await import('./recurring-transactions.service.js');
    unlink = await import('./recurring-unlink.js');
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  async function world() {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const checking = await prisma.account.create({ data: { householdId: household.id, name: 'Conta', type: 'CHECKING', balance: 10000, availableBalance: 10000 } });
    const card = await prisma.account.create({ data: { householdId: household.id, name: 'Cartao', type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000, linkedAccountId: checking.id } });
    const herCard = await prisma.account.create({ data: { householdId: household.id, name: 'Cartao dela', type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 } });
    return { householdId: household.id, checkingId: checking.id, cardId: card.id, herCardId: herCard.id };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function recurrence(w: World, input: { description: string; amount: number; accountId?: string; due?: string; categoryName?: string; isActive?: boolean; frequency?: 'MONTHLY' | 'WEEKLY' }) {
    return prisma.recurringTransaction.create({
      data: {
        householdId: w.householdId,
        accountId: input.accountId ?? w.checkingId,
        categoryName: input.categoryName ?? 'HOUSING',
        amount: input.amount,
        description: input.description,
        frequency: input.frequency ?? 'MONTHLY',
        startDate: utc('2026-11-08'),
        nextRunAt: utc(input.due ?? '2026-12-08'),
        isActive: input.isActive ?? true,
      },
    });
  }

  async function entry(w: World, input: { description: string; amount: number; date: string; accountId?: string; paid?: boolean; type?: 'EXPENSE' | 'INCOME' }) {
    return prisma.transaction.create({
      data: {
        householdId: w.householdId,
        type: input.type ?? 'EXPENSE',
        accountId: input.accountId ?? w.checkingId,
        categoryName: 'HOUSING',
        amount: input.amount,
        description: input.description,
        date: utc(input.date),
        paid: input.paid ?? false,
      },
    });
  }

  const flowEvents = async (w: World, name: string, days = 40) => {
    const projection = await cashFlow.loadCashFlow({ householdId: w.householdId, days, today: utc('2026-12-07') });
    return projection.days.flatMap((d) => d.events).filter((e) => e.description === name);
  };

  describe('skip this month', () => {
    it('moves the next date on without creating an entry, and the forecast of that month stops counting it', async () => {
      const w = await world();
      const service1 = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
      expect((await flowEvents(w, 'Servico Mensal')).map((e) => e.date)).toEqual(['2026-12-08', '2027-01-08']);

      const result = await occurrence.skipNextOccurrence(service1.id, w.householdId);
      expect(result.skippedDate).toBe('2026-12-08');
      expect(result.nextRunAt).toBe('2027-01-08');

      const stored = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: service1.id } });
      expect(stored.nextRunAt.toISOString().slice(0, 10)).toBe('2027-01-08');
      expect(stored.lastRunDate).toBeNull(); // nothing ran
      expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(0);
      expect((await flowEvents(w, 'Servico Mensal')).map((e) => e.date)).toEqual(['2027-01-08']);
    });

    it('keeps the skip in the history of the recurrence, newest first, on the list and on the single read', async () => {
      const w = await world();
      const rec = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
      await occurrence.skipNextOccurrence(rec.id, w.householdId);
      await occurrence.skipNextOccurrence(rec.id, w.householdId);
      const [listed] = await service.listRecurringTransactions({ householdId: w.householdId } as never);
      expect(listed!.skippedDates).toEqual(['2027-01-08', '2026-12-08']);
      expect((await service.getRecurringTransaction(rec.id)).skippedDates).toEqual(['2027-01-08', '2026-12-08']);
    });

    it('with the date given, a second tap on the same occurrence is refused and skips nothing more', async () => {
      const w = await world();
      const rec = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
      await occurrence.skipNextOccurrence(rec.id, w.householdId, { dueDate: '2026-12-08' });
      await expect(occurrence.skipNextOccurrence(rec.id, w.householdId, { dueDate: '2026-12-08' })).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_OCCURRENCE_MOVED' });
      const stored = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rec.id } });
      expect(stored.nextRunAt.toISOString().slice(0, 10)).toBe('2027-01-08');
      expect(await prisma.recurringSkip.count({ where: { recurringTransactionId: rec.id } })).toBe(1);
    });

    it('refuses a paused recurrence, another household and an unknown id', async () => {
      const w = await world();
      const other = await world();
      const paused = await recurrence(w, { description: 'Servico Mensal', amount: 40, isActive: false });
      await expect(occurrence.skipNextOccurrence(paused.id, w.householdId)).rejects.toMatchObject({ statusCode: 400, code: 'RECURRING_INACTIVE' });
      const mine = await recurrence(w, { description: 'Outro Servico', amount: 40 });
      await expect(occurrence.skipNextOccurrence(mine.id, other.householdId)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('the skip goes away with the recurrence (cascade)', async () => {
      const w = await world();
      const rec = await recurrence(w, { description: 'Servico Mensal', amount: 40 });
      await occurrence.skipNextOccurrence(rec.id, w.householdId);
      await prisma.recurringTransaction.delete({ where: { id: rec.id } });
      expect(await prisma.recurringSkip.count({ where: { recurringTransactionId: rec.id } })).toBe(0);
    });
  });

  describe('candidates for "Já paguei"', () => {
    it('lists the unlinked entries the L1 rule takes for the next occurrence, the closest first, and flags another account', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const exact = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
      const later = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-10' });
      await entry(w, { description: 'Mercado', amount: 200, date: '2026-12-08' });
      const onCard = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-09', accountId: w.cardId, paid: true });

      const result = await occurrence.listOccurrenceCandidates(rent.id, w.householdId);
      expect(result.dueDate).toBe('2026-12-08');
      expect(result.candidates.map((c) => c.transactionId)).toEqual([exact.id, later.id, onCard.id]);
      expect(result.candidates.map((c) => c.differentAccount)).toEqual([false, false, true]);
      expect(result.candidates[0]).toMatchObject({ description: 'Aluguel', amount: 1500, date: '2026-12-08', paid: false });
    });

    it('does not offer an entry already linked to a recurrence, and none when nothing fits', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const linked = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
      await prisma.transaction.update({ where: { id: linked.id }, data: { recurringTransactionId: rent.id } });
      expect((await occurrence.listOccurrenceCandidates(rent.id, w.householdId)).candidates).toEqual([]);
    });
  });

  describe('link an entry that already exists', () => {
    it('links it, advances the recurrence, creates nothing and the forecast counts the month once', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const typed = await entry(w, { description: 'Aluguel', amount: 1480, date: '2026-12-08' });

      const result = await occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: typed.id });
      expect(result.nextRunAt).toBe('2027-01-08');
      expect(result.transaction.id).toBe(typed.id);

      const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: typed.id } });
      expect(stored.recurringTransactionId).toBe(rent.id);
      expect(stored.amount.toNumber()).toBe(1480); // what was paid stays
      expect(stored.plannedAmount?.toNumber()).toBe(1500);
      expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(1);
      const rec = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rent.id } });
      expect(rec.nextRunAt.toISOString().slice(0, 10)).toBe('2027-01-08');
      expect(rec.lastRunDate?.toISOString().slice(0, 10)).toBe('2026-12-08');
      expect((await flowEvents(w, 'Aluguel')).map((e) => [e.source, e.date])).toEqual([['pending', '2026-12-08'], ['recurrence', '2027-01-08']]);
    });

    it('refuses an entry that is already linked, one of another household, and one that is an income for an expense', async () => {
      const w = await world();
      const other = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const linked = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
      const mine = await recurrence(w, { description: 'Outra Conta', amount: 10 });
      await prisma.transaction.update({ where: { id: linked.id }, data: { recurringTransactionId: mine.id } });
      await expect(occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: linked.id })).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_LINK_TAKEN' });

      const foreign = await entry(other, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
      await expect(occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: foreign.id })).rejects.toMatchObject({ statusCode: 404 });

      const income = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', type: 'INCOME' });
      await expect(occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: income.id })).rejects.toMatchObject({ statusCode: 400, code: 'RECURRING_LINK_KIND_MISMATCH' });
      const stored = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rent.id } });
      expect(stored.nextRunAt.toISOString().slice(0, 10)).toBe('2026-12-08'); // nothing moved
    });

    it('refuses when the month already holds an occurrence of the recurrence', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const first = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
      await prisma.transaction.update({ where: { id: first.id }, data: { recurringTransactionId: rent.id } });
      const second = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-09' });
      await expect(occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: second.id })).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_OCCURRENCE_HELD' });
    });
  });

  describe('review findings on the actions of one occurrence', () => {
    it('skip refuses a month that already holds a linked occurrence (the entry would be counted as owed again)', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const typed = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-05', paid: true });
      await prisma.transaction.update({ where: { id: typed.id }, data: { recurringTransactionId: rent.id } });
      await expect(occurrence.skipNextOccurrence(rent.id, w.householdId)).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_OCCURRENCE_HELD' });
      const stored = await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rent.id } });
      expect(stored.nextRunAt.toISOString().slice(0, 10)).toBe('2026-12-08');
      expect(await prisma.recurringSkip.count({ where: { recurringTransactionId: rent.id } })).toBe(0);
    });

    it('undo the skip: the date comes back, the history loses it, the forecast counts the month again', async () => {
      const w = await world();
      const rec = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
      await occurrence.skipNextOccurrence(rec.id, w.householdId);
      expect((await flowEvents(w, 'Servico Mensal')).map((e) => e.date)).toEqual(['2027-01-08']);

      const result = await occurrence.undoSkippedOccurrence(rec.id, w.householdId, { dueDate: '2026-12-08' });
      expect(result).toEqual({ restoredDate: '2026-12-08', nextRunAt: '2026-12-08' });
      expect((await service.getRecurringTransaction(rec.id)).skippedDates).toEqual([]);
      expect((await flowEvents(w, 'Servico Mensal')).map((e) => e.date)).toEqual(['2026-12-08', '2027-01-08']);
    });

    it('undo the skip refuses a date that is not the latest skip, an unknown one, and a month that got an occurrence meanwhile', async () => {
      const w = await world();
      const rec = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
      await occurrence.skipNextOccurrence(rec.id, w.householdId);
      await occurrence.skipNextOccurrence(rec.id, w.householdId);
      await expect(occurrence.undoSkippedOccurrence(rec.id, w.householdId, { dueDate: '2026-12-08' })).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_SKIP_NOT_LATEST' }); // the recurrence already moved past January
      await expect(occurrence.undoSkippedOccurrence(rec.id, w.householdId, { dueDate: '2026-11-08' })).rejects.toMatchObject({ statusCode: 404 });

      const w2 = await world();
      const rent = await recurrence(w2, { description: 'Aluguel', amount: 1500 });
      await occurrence.skipNextOccurrence(rent.id, w2.householdId);
      const paid = await entry(w2, { description: 'Aluguel', amount: 1500, date: '2026-12-09', paid: true });
      await prisma.transaction.update({ where: { id: paid.id }, data: { recurringTransactionId: rent.id } });
      await expect(occurrence.undoSkippedOccurrence(rent.id, w2.householdId, { dueDate: '2026-12-08' })).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_OCCURRENCE_HELD' });
      expect(await prisma.recurringSkip.count({ where: { recurringTransactionId: rent.id } })).toBe(1);
    });

    it('link-transaction applies the same day window as the rule: an entry 20 days before the due day is refused', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const far = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-11-18', paid: true });
      await expect(occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: far.id })).rejects.toMatchObject({ statusCode: 400, code: 'RECURRING_LINK_TOO_FAR' });
      expect((await prisma.transaction.findUniqueOrThrow({ where: { id: far.id } })).recurringTransactionId).toBeNull();
    });

    it('link-transaction fills the competence month of an early payment and the undo clears it', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, due: '2027-01-05' });
      const early = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-30', paid: true });
      await occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: early.id });
      expect((await prisma.transaction.findUniqueOrThrow({ where: { id: early.id } })).competenceMonth).toBe('2027-01');
      await unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: early.id });
      const after = await prisma.transaction.findUniqueOrThrow({ where: { id: early.id } });
      expect(after).toMatchObject({ recurringTransactionId: null, competenceMonth: null, plannedAmount: null });
    });

    it('the candidates leave out the card of another person, the entries the user undid, installments, refunds and invoice payments', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const good = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
      await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', accountId: w.herCardId, paid: true });
      const undone = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-09' });
      await prisma.recurringLinkMark.create({ data: { householdId: w.householdId, recurringTransactionId: rent.id, transactionId: undone.id, rejected: true } });
      const base = { householdId: w.householdId, type: 'EXPENSE' as const, accountId: w.checkingId, categoryName: 'HOUSING', amount: 1500, description: 'Aluguel', date: utc('2026-12-08') };
      await prisma.transaction.create({ data: { ...base, isRefund: true } });
      await prisma.transaction.create({ data: { ...base, installmentId: 'serie-teste', totalInstallments: 3, installmentNumber: 1 } });
      await prisma.transaction.create({ data: { ...base, invoicePaymentAccountId: w.cardId, invoicePaymentMonth: '2026-12' } });
      expect((await occurrence.listOccurrenceCandidates(rent.id, w.householdId)).candidates.map((c) => c.transactionId)).toEqual([good.id]);
    });

    it('second review: "Já paguei" takes an entry paid early in the month of the occurrence (due on the 10th, paid on the 1st)', async () => {
      const w = await world();
      const condo = await recurrence(w, { description: 'Condominio', amount: 600, due: '2026-12-10' });
      const early = await entry(w, { description: 'Condominio', amount: 600, date: '2026-12-01', paid: true });
      expect((await occurrence.listOccurrenceCandidates(condo.id, w.householdId)).candidates.map((c) => c.transactionId)).toEqual([early.id]);
      await occurrence.linkExistingToOccurrence(condo.id, w.householdId, { transactionId: early.id });
      expect((await prisma.transaction.findUniqueOrThrow({ where: { id: early.id } })).recurringTransactionId).toBe(condo.id);
    });

    it('second review: a weekly recurrence checks its occurrence by the exact date, not by the month, to skip, undo the skip and list candidates', async () => {
      const w = await world();
      const weekly = await recurrence(w, { description: 'Feira', amount: 80, due: '2026-12-08', frequency: 'WEEKLY' });
      const nextWeek = await entry(w, { description: 'Feira', amount: 80, date: '2026-12-15', paid: true });
      await prisma.transaction.update({ where: { id: nextWeek.id }, data: { recurringTransactionId: weekly.id } });
      // another day of the same month is not the occurrence of the 8th
      const skipped = await occurrence.skipNextOccurrence(weekly.id, w.householdId);
      expect(skipped).toEqual({ skippedDate: '2026-12-08', nextRunAt: '2026-12-15' });
      await expect(occurrence.undoSkippedOccurrence(weekly.id, w.householdId, { dueDate: '2026-12-08' })).resolves.toMatchObject({ restoredDate: '2026-12-08' });

      const w2 = await world();
      const weekly2 = await recurrence(w2, { description: 'Feira', amount: 80, due: '2026-12-08', frequency: 'WEEKLY' });
      const exact = await entry(w2, { description: 'Feira', amount: 80, date: '2026-12-08', paid: true });
      await prisma.transaction.update({ where: { id: exact.id }, data: { recurringTransactionId: weekly2.id } });
      await expect(occurrence.skipNextOccurrence(weekly2.id, w2.householdId)).rejects.toMatchObject({ statusCode: 409, code: 'RECURRING_OCCURRENCE_HELD' });
      expect((await occurrence.listOccurrenceCandidates(weekly2.id, w2.householdId)).candidates).toEqual([]);
    });

    it('second review: linking an entry the user had undone is allowed (explicit choice) and clears the refusal of that pair', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const typed = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', paid: true });
      await occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: typed.id });
      await unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: typed.id });
      const mark = () => prisma.recurringLinkMark.findUniqueOrThrow({ where: { recurringTransactionId_transactionId: { recurringTransactionId: rent.id, transactionId: typed.id } } });
      expect((await mark()).rejected).toBe(true);
      await occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: typed.id });
      expect((await mark()).rejected).toBe(false);
      expect((await prisma.transaction.findUniqueOrThrow({ where: { id: typed.id } })).recurringTransactionId).toBe(rent.id);
    });

    it('second review: undo after "Já paguei" puts nextRunAt back', async () => {
      const w = await world();
      const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
      const typed = await entry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', paid: true });
      await occurrence.linkExistingToOccurrence(rent.id, w.householdId, { transactionId: typed.id });
      const day = async () => (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rent.id } })).nextRunAt.toISOString().slice(0, 10);
      expect(await day()).toBe('2027-01-08');
      await unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: typed.id });
      expect(await day()).toBe('2026-12-08');
    });
  });
});
