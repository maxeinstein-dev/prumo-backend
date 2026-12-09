import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P34, findings of the independent review, on a real PostgreSQL: undo that really undoes, an early payment that is not
 * counted twice, the amount band, a late payment that is not the next month's, other accounts of the household, the
 * month a row is marked for, and rows that are not a bill (installment, refund, invoice payment). Invented data only.
 * Opt-in like the other *.db.test.ts (TEST_DATABASE_ADMIN_URL). Run with TZ=America/Sao_Paulo.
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

describe.skipIf(!adminUrl)('P34 review findings, on a real database', () => {
  const scratch = `prumo_test_recreview_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let cashFlow: typeof import('../dashboard/cash-flow.loader.js');
  let invoiceForecast: typeof import('../transactions/credit-card-invoice-forecast.js');
  let recurring: typeof import('./recurring-transactions.service.js');
  let transactions: typeof import('../transactions/transactions.service.js');
  let equivalent: typeof import('./recurring-equivalent.js');
  let unlink: typeof import('./recurring-unlink.js');
  let dates: typeof import('./recurring-dates.js');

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
    invoiceForecast = await import('../transactions/credit-card-invoice-forecast.js');
    recurring = await import('./recurring-transactions.service.js');
    transactions = await import('../transactions/transactions.service.js');
    equivalent = await import('./recurring-equivalent.js');
    unlink = await import('./recurring-unlink.js');
    dates = await import('./recurring-dates.js');
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** A household: a checking account, its card (linked), and the card of the other person (not linked to it). */
  async function world() {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const checking = await prisma.account.create({ data: { householdId: household.id, name: 'Conta', type: 'CHECKING', balance: 10000, availableBalance: 10000 } });
    const card = await prisma.account.create({ data: { householdId: household.id, name: 'Cartao', type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000, linkedAccountId: checking.id } });
    const herCard = await prisma.account.create({ data: { householdId: household.id, name: 'Cartao dela', type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 } });
    return { householdId: household.id, checkingId: checking.id, cardId: card.id, herCardId: herCard.id };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function recurrence(w: World, input: { description: string; amount: number; start: string; next: string; accountId?: string; extra?: Record<string, unknown> }) {
    return prisma.recurringTransaction.create({
      data: {
        householdId: w.householdId,
        accountId: input.accountId ?? w.checkingId,
        categoryName: 'HOUSING',
        amount: input.amount,
        description: input.description,
        frequency: 'MONTHLY',
        startDate: utc(input.start),
        nextRunAt: utc(input.next),
        ...(input.extra as object),
      },
    });
  }

  async function row(w: World, input: { description: string; amount: number; date: string; accountId?: string; paid?: boolean; extra?: Record<string, unknown> }) {
    return prisma.transaction.create({
      data: {
        householdId: w.householdId,
        type: 'EXPENSE',
        accountId: input.accountId ?? w.checkingId,
        categoryName: 'HOUSING',
        amount: input.amount,
        description: input.description,
        date: utc(input.date),
        paid: input.paid ?? false,
        ...(input.extra as object),
      },
    });
  }

  const typeIn = (w: World, description: string, amount: number, date: string, accountId?: string) =>
    transactions.createTransactionLinkingRecurrence({ householdId: w.householdId, accountId: accountId ?? w.checkingId, categoryName: 'HOUSING', amount, description, date: dates.localDate(date), paid: true } as never);

  const events = async (w: World, today: string, end: string, options?: { monthCoverage?: boolean }) =>
    (await cashFlow.recurrenceEvents(w.householdId, [w.checkingId], today, end, [], options)).map((e) => `${e.date} ${e.description}`);

  // ---- 1. the undo really undoes ---------------------------------------------------------------------------------
  it('1. undo: the occurrence is forecast again, the job does not link the same entry again, and what the link changed is reverted', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-08', next: '2026-12-08' });
    const person = await prisma.person.create({ data: { householdId: w.householdId, name: 'Bia Teste' } });
    await prisma.recurringTransactionShare.create({ data: { householdId: w.householdId, recurringTransactionId: rent.id, personId: person.id, percent: 50 } });

    const created = await typeIn(w, 'Aluguel', 1400, '2026-12-02');
    expect(created.linkedRecurring?.id).toBe(rent.id);
    const linked = await prisma.transaction.findUniqueOrThrow({ where: { id: created.id }, include: { shares: true } });
    expect(Number(linked.plannedAmount)).toBe(1500);
    expect(linked.shares).toHaveLength(1);
    expect(await events(w, '2026-12-02', '2026-12-31')).toEqual([]); // covered

    await unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: created.id });

    const after = await prisma.transaction.findUniqueOrThrow({ where: { id: created.id }, include: { shares: true } });
    expect(after.recurringTransactionId).toBeNull();
    expect(after.plannedAmount).toBeNull();
    expect(after.shares).toHaveLength(0); // the split the link created goes away
    expect(await events(w, '2026-12-02', '2026-12-31')).toEqual(['2026-12-08 Aluguel']); // the forecast is back (Fluxo)
    expect((await equivalent.listUnlinkedEquivalents(w.householdId, '2026-12-02')).map((i) => i.transactionId)).not.toContain(created.id);

    // The job of the 8th creates its own occurrence and does not adopt the entry the user undid
    const result = await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2026-12-08') });
    expect(result.skipped).toBe(false);
    const rows = await prisma.transaction.findMany({ where: { householdId: w.householdId } });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === created.id)?.recurringTransactionId).toBeNull();
  });

  it('1. undo keeps a split made by hand and clears the competence month only when the link filled it', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2027-01-05' });
    const person = await prisma.person.create({ data: { householdId: w.householdId, name: 'Bia Teste' } });
    const created = await typeIn(w, 'Aluguel', 1500, '2026-12-30');
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: created.id } })).competenceMonth).toBe('2027-01');
    await prisma.transactionShare.create({ data: { householdId: w.householdId, transactionId: created.id, personId: person.id, amount: 100, direction: 'THEY_OWE_ME', source: 'manual' } });

    await unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: created.id });
    const after = await prisma.transaction.findUniqueOrThrow({ where: { id: created.id }, include: { shares: true } });
    expect(after.competenceMonth).toBeNull();
    expect(after.shares).toHaveLength(1); // the hand-made split stays

    // A row the user had marked for a month by hand keeps its mark
    const rent2 = await recurrence(w, { description: 'Condominio', amount: 600, start: '2026-11-05', next: '2027-01-05' });
    const marked = await transactions.createTransactionLinkingRecurrence({ householdId: w.householdId, accountId: w.checkingId, categoryName: 'HOUSING', amount: 600, description: 'Condominio', date: dates.localDate('2026-12-30'), competenceMonth: '2027-01', paid: true } as never);
    expect(marked.linkedRecurring?.id).toBe(rent2.id);
    await unlink.unlinkOccurrence(rent2.id, w.householdId, { transactionId: marked.id });
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: marked.id } })).competenceMonth).toBe('2027-01');
  });

  it('1. undo refuses an entry that is not linked to that recurrence', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-08', next: '2026-12-08' });
    const free = await row(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
    await expect(unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: free.id })).rejects.toMatchObject({ statusCode: 404 });
  });

  // ---- 2. early payment ------------------------------------------------------------------------------------------
  it('2. an early payment of January rent (due 05/01, paid and typed 30/12) is not counted again in the January forecast', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2027-01-05' });
    const created = await typeIn(w, 'Aluguel', 1500, '2026-12-30');
    expect(created.linkedRecurring?.id).toBe(rent.id);
    expect(await events(w, '2026-12-30', '2027-01-31')).toEqual([]);
    // the job of 05/01 finds it too and creates nothing
    const result = await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2027-01-05') });
    expect(result.skipped).toBe(true);
  });

  it('2. the same on the card invoice forecast', async () => {
    const w = await world();
    const sub = await recurrence(w, { description: 'Seguro Alfa', amount: 90, start: '2026-11-05', next: '2027-01-05', accountId: w.cardId });
    const created = await typeIn(w, 'Seguro Alfa', 90, '2026-12-30', w.cardId);
    expect(created.linkedRecurring?.id).toBe(sub.id);
    const params = { householdId: w.householdId, accountId: w.cardId, dates: { windowStart: '2026-12-13', windowEnd: '2027-01-12', closingDate: '2027-01-13', dueDate: '2027-01-20' }, today: '2026-12-30', statementTotalCents: 0 };
    expect((await invoiceForecast.loadInvoiceForecast(prisma, params)).items).toEqual([]);
  });

  // ---- 3. amount band --------------------------------------------------------------------------------------------
  it('3. the same name with a very different amount is not the recurrence (35 against 800), on creation and on the forecast', async () => {
    const w = await world();
    const market = await recurrence(w, { description: 'Mercado', amount: 800, start: '2026-11-20', next: '2026-12-20' });
    const created = await typeIn(w, 'Mercado', 35, '2026-12-18');
    expect(created.linkedRecurring).toBeNull();
    expect(await events(w, '2026-12-18', '2026-12-31')).toEqual(['2026-12-20 Mercado']);
    expect((await equivalent.listUnlinkedEquivalents(w.householdId, '2026-12-18')).map((i) => i.transactionId)).not.toContain(created.id);
    // and the job of the 20th does not adopt it either: it creates the occurrence
    const result = await recurring.executeRecurringTransaction(market.id, w.householdId, { date: dates.localDate('2026-12-20') });
    expect(result.skipped).toBe(false);
  });

  // ---- 4. late payment -------------------------------------------------------------------------------------------
  it('4. rent of November paid late on 02/12 is not linked to the occurrence of December (due 30/12)', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-10-30', next: '2026-12-30' });
    await row(w, { description: 'Aluguel', amount: 1500, date: '2026-11-30', extra: { recurringTransactionId: rent.id } });
    const created = await typeIn(w, 'Aluguel', 1500, '2026-12-02');
    expect(created.linkedRecurring).toBeNull();
    expect(await events(w, '2026-12-02', '2026-12-31')).toEqual(['2026-12-30 Aluguel']);
  });

  it('4. an occurrence of the month before still pending stops the link to the next one even inside the day window', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2026-12-05' });
    await row(w, { description: 'Aluguel', amount: 1500, date: '2026-11-05', paid: false, extra: { recurringTransactionId: rent.id } });
    const created = await typeIn(w, 'Aluguel', 1500, '2026-12-03');
    expect(created.linkedRecurring).toBeNull();
  });

  // ---- 5. other accounts of the household -----------------------------------------------------------------------
  it('5. the job adopts a row on the card linked to the account, never one on the card of the other person', async () => {
    const w = await world();
    const mine = await recurrence(w, { description: 'Servico Mensal', amount: 40, start: '2026-11-08', next: '2026-12-08' });
    const onMyCard = await row(w, { description: 'Servico Mensal', amount: 40, date: '2026-12-09', accountId: w.cardId, paid: true });
    const result = await recurring.executeRecurringTransaction(mine.id, w.householdId, { date: dates.localDate('2026-12-08') });
    expect(result.skipped).toBe(true);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: onMyCard.id } })).recurringTransactionId).toBe(mine.id);

    const w2 = await world();
    const mine2 = await recurrence(w2, { description: 'Servico Mensal', amount: 40, start: '2026-11-08', next: '2026-12-08' });
    const onHers = await row(w2, { description: 'Servico Mensal', amount: 40, date: '2026-12-09', accountId: w2.herCardId, paid: true });
    const result2 = await recurring.executeRecurringTransaction(mine2.id, w2.householdId, { date: dates.localDate('2026-12-08') });
    expect(result2.skipped).toBe(false); // her subscription does not cover mine
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: onHers.id } })).recurringTransactionId).toBeNull();
  });

  it('5. the forecast and the manual entry do not take the other person\'s row either, and the read-only list only reports it', async () => {
    const w = await world();
    const mine = await recurrence(w, { description: 'Servico Mensal', amount: 40, start: '2026-11-08', next: '2026-12-08' });
    const onHers = await row(w, { description: 'Servico Mensal', amount: 40, date: '2026-12-09', accountId: w.herCardId, paid: true });
    expect(await events(w, '2026-12-07', '2026-12-31')).toEqual(['2026-12-08 Servico Mensal']);
    const created = await typeIn(w, 'Servico Mensal', 40, '2026-12-09', w.herCardId);
    expect(created.linkedRecurring).toBeNull();
    const list = await equivalent.listUnlinkedEquivalents(w.householdId, '2026-12-07');
    expect(list.find((i) => i.transactionId === onHers.id)).toMatchObject({ recurringId: mine.id, differentAccount: true, linkable: false });
  });

  // ---- 6. months -------------------------------------------------------------------------------------------------
  it('6. the job adopting a row paid early fills its competence month like the creation does', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2027-01-05' });
    const early = await row(w, { description: 'Aluguel', amount: 1500, date: '2026-12-30', paid: true });
    const result = await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2027-01-05') });
    expect(result.skipped).toBe(true);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: early.id } });
    expect(stored.recurringTransactionId).toBe(rent.id);
    expect(stored.competenceMonth).toBe('2027-01');
  });

  it('6. a row marked for November does not cover December; a row of 28/11 without a mark covers December in the cash flow but not by month', async () => {
    const w = await world();
    await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2026-12-05' });
    await row(w, { description: 'Aluguel', amount: 1500, date: '2026-11-30', extra: { competenceMonth: '2026-11' } });
    expect(await events(w, '2026-12-01', '2026-12-31')).toEqual(['2026-12-05 Aluguel']);

    const w2 = await world();
    await recurrence(w2, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2026-12-05' });
    await row(w2, { description: 'Aluguel', amount: 1500, date: '2026-11-30' });
    expect(await events(w2, '2026-12-01', '2026-12-31')).toEqual([]); // the money already left: cash flow does not count it
    expect(await events(w2, '2026-12-01', '2026-12-31', { monthCoverage: true })).toEqual(['2026-12-05 Aluguel']); // December has no rent in its own month

    const w3 = await world();
    await recurrence(w3, { description: 'Aluguel', amount: 1500, start: '2026-11-05', next: '2026-12-05' });
    await row(w3, { description: 'Aluguel', amount: 1500, date: '2026-11-30', extra: { competenceMonth: '2026-12' } });
    expect(await events(w3, '2026-12-01', '2026-12-31', { monthCoverage: true })).toEqual([]); // marked for December: covered by month too
  });

  // ---- notes: what is not a bill ---------------------------------------------------------------------------------
  it('an installment, a refund and an invoice payment are never the occurrence: not for the job, not for the forecast, not listed', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-08', next: '2026-12-08' });
    await row(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', extra: { installmentId: 'serie-teste', totalInstallments: 3, installmentNumber: 1 } });
    await row(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', extra: { isRefund: true } });
    await row(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08', extra: { invoicePaymentAccountId: w.cardId, invoicePaymentMonth: '2026-12' } });
    expect(await events(w, '2026-12-07', '2026-12-31')).toEqual(['2026-12-08 Aluguel']);
    expect(await equivalent.listUnlinkedEquivalents(w.householdId, '2026-12-07')).toEqual([]);
    const result = await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2026-12-08') });
    expect(result.skipped).toBe(false);
  });

  // ---- notes: job race -------------------------------------------------------------------------------------------
  it('the job re-checks nextRunAt under the lock: an occurrence skipped or paid meanwhile is not created', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-08', next: '2026-12-08' });
    // another action moved the recurrence on after the job read it
    await prisma.recurringTransaction.update({ where: { id: rent.id }, data: { nextRunAt: utc('2027-01-08') } });
    await expect(
      recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2026-12-08'), expectedNextRunAt: utc('2026-12-08') } as never),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(0);
  });

  // ---- second review: regressions against main ----------------------------------------------------------------
  it('E. a variable bill (follows the last value) typed at 290 against a forecast of 180 is the occurrence: linked, and the job of the 15th creates no other', async () => {
    const w = await world();
    const light = await recurrence(w, { description: 'Conta de Luz', amount: 180, start: '2026-11-15', next: '2026-12-15', extra: { followLastAmount: true } });
    const created = await typeIn(w, 'Conta de Luz', 290, '2026-12-14');
    expect(created.linkedRecurring?.id).toBe(light.id);
    expect(await events(w, '2026-12-14', '2026-12-31')).toEqual([]);
    const result = await recurring.executeRecurringTransaction(light.id, w.householdId, { date: dates.localDate('2026-12-15') });
    expect(result.skipped).toBe(true);
    expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(1);
  });

  it('E. a fixed bill keeps the band: 290 against a fixed 180 is not the occurrence', async () => {
    const w = await world();
    const light = await recurrence(w, { description: 'Conta de Luz', amount: 180, start: '2026-11-15', next: '2026-12-15' });
    expect((await typeIn(w, 'Conta de Luz', 290, '2026-12-14')).linkedRecurring).toBeNull();
    expect((await recurring.executeRecurringTransaction(light.id, w.householdId, { date: dates.localDate('2026-12-15') })).skipped).toBe(false);
  });

  it('F. a bill due on the 10th and paid on the 1st is the occurrence: linked on creation, covered in the forecast, adopted by the job', async () => {
    const w = await world();
    const condo = await recurrence(w, { description: 'Condominio', amount: 600, start: '2026-11-10', next: '2026-12-10' });
    const created = await typeIn(w, 'Condominio', 600, '2026-12-01');
    expect(created.linkedRecurring?.id).toBe(condo.id);
    expect(await events(w, '2026-12-01', '2026-12-31')).toEqual([]);
    expect((await recurring.executeRecurringTransaction(condo.id, w.householdId, { date: dates.localDate('2026-12-10') })).skipped).toBe(true);
    expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(1);

    // The same row without the link (imported): covered in the forecast and adopted by the job
    const w2 = await world();
    const condo2 = await recurrence(w2, { description: 'Condominio', amount: 600, start: '2026-11-10', next: '2026-12-10' });
    await row(w2, { description: 'Condominio', amount: 600, date: '2026-12-01', paid: true });
    expect(await events(w2, '2026-12-01', '2026-12-31')).toEqual([]);
    expect((await recurring.executeRecurringTransaction(condo2.id, w2.householdId, { date: dates.localDate('2026-12-10') })).skipped).toBe(true);
  });

  it('F. the early month start does not reopen the late payment: with an occurrence of the month before still unpaid, the payment of the 1st is not linked to the 10th', async () => {
    const w = await world();
    const condo = await recurrence(w, { description: 'Condominio', amount: 600, start: '2026-10-10', next: '2026-12-10' });
    await row(w, { description: 'Condominio', amount: 600, date: '2026-11-10', paid: false, extra: { recurringTransactionId: condo.id } });
    expect((await typeIn(w, 'Condominio', 600, '2026-12-01')).linkedRecurring).toBeNull();
    expect(await events(w, '2026-12-01', '2026-12-31')).toEqual(['2026-12-10 Condominio']);
    // and the job of the 10th does not take it either
    expect((await recurring.executeRecurringTransaction(condo.id, w.householdId, { date: dates.localDate('2026-12-10') })).skipped).toBe(false);
  });

  it('undo after the job adopted the entry puts nextRunAt back; once the recurrence moved on again it leaves the date alone', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500, start: '2026-11-08', next: '2026-12-08' });
    const typed = await row(w, { description: 'Aluguel', amount: 1500, date: '2026-12-07', paid: true });
    expect((await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2026-12-08') })).skipped).toBe(true);
    const day = async () => (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rent.id } })).nextRunAt.toISOString().slice(0, 10);
    expect(await day()).toBe('2027-01-08');
    await unlink.unlinkOccurrence(rent.id, w.householdId, { transactionId: typed.id });
    expect(await day()).toBe('2026-12-08');

    const w2 = await world();
    const rent2 = await recurrence(w2, { description: 'Aluguel', amount: 1500, start: '2026-11-08', next: '2026-12-08' });
    const typed2 = await row(w2, { description: 'Aluguel', amount: 1500, date: '2026-12-07', paid: true });
    await recurring.executeRecurringTransaction(rent2.id, w2.householdId, { date: dates.localDate('2026-12-08') });
    await prisma.recurringTransaction.update({ where: { id: rent2.id }, data: { nextRunAt: utc('2027-02-08') } });
    await unlink.unlinkOccurrence(rent2.id, w2.householdId, { transactionId: typed2.id });
    expect((await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: rent2.id } })).nextRunAt.toISOString().slice(0, 10)).toBe('2027-02-08');
  });
});
