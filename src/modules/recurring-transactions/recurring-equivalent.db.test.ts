import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P34 L1 on a real PostgreSQL: a fixed bill typed by hand before the recurrence runs is the occurrence of the month, not
 * a second one. One rule (recurring-adopt-match.ts) serves the job, the forecasts (cash flow, card invoice) and the manual
 * entry. Invented data only. Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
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

describe.skipIf(!adminUrl)('recurrence without double count (P34 L1), on a real database', () => {
  const scratch = `prumo_test_recdouble_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let cashFlow: typeof import('../dashboard/cash-flow.loader.js');
  let invoiceForecast: typeof import('../transactions/credit-card-invoice-forecast.js');
  let recurring: typeof import('./recurring-transactions.service.js');
  let transactions: typeof import('../transactions/transactions.service.js');
  let equivalent: typeof import('./recurring-equivalent.js');
  let dates: typeof import('./recurring-dates.js');

  const today = utc('2026-12-07');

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
    dates = await import('./recurring-dates.js');
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  /** A household with a checking account and a card; every test gets its own so the counts never mix. */
  async function world() {
    const household = await prisma.household.create({ data: { name: 'Casa Teste' } });
    const checking = await prisma.account.create({ data: { householdId: household.id, name: 'Conta', type: 'CHECKING', balance: 10000, availableBalance: 10000 } });
    const card = await prisma.account.create({ data: { householdId: household.id, name: 'Cartao', type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000, linkedAccountId: checking.id } });
    return { householdId: household.id, checkingId: checking.id, cardId: card.id };
  }
  type World = Awaited<ReturnType<typeof world>>;

  async function recurrence(w: World, input: { description: string; amount: number; accountId?: string; due?: string; categoryName?: string }) {
    const due = input.due ?? '2026-12-08';
    return prisma.recurringTransaction.create({
      data: {
        householdId: w.householdId,
        accountId: input.accountId ?? w.checkingId,
        categoryName: input.categoryName ?? 'HOUSING',
        amount: input.amount,
        description: input.description,
        frequency: 'MONTHLY',
        startDate: utc('2026-11-08'),
        nextRunAt: utc(due),
      },
    });
  }

  async function typedEntry(w: World, input: { description: string; amount: number; date: string; accountId?: string; paid?: boolean }) {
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
      },
    });
  }

  const cashFlowEvents = async (w: World, name: string) => {
    const projection = await cashFlow.loadCashFlow({ householdId: w.householdId, days: 10, today });
    return { events: projection.days.flatMap((d) => d.events).filter((e) => e.description === name), projection };
  };

  it('the cash flow counts the rent typed by hand once, not twice (Fluxo)', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
    await typedEntry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });

    const { events, projection } = await cashFlowEvents(w, 'Aluguel');
    expect(events.map((e) => e.source)).toEqual(['pending']);
    expect(projection.summary.totalOutflow).toBe(1500);

    // Control: without the typed entry the recurrence is the only charge of the month
    const alone = await world();
    await recurrence(alone, { description: 'Aluguel', amount: 1500 });
    const control = await cashFlowEvents(alone, 'Aluguel');
    expect(control.events.map((e) => e.source)).toEqual(['recurrence']);
    expect(control.projection.summary.totalOutflow).toBe(1500);
    expect(rent.id).toBeTruthy();
  });

  it('the shared projection (Início, Contas a pagar, income split, simulation read it) drops the covered occurrence', async () => {
    const w = await world();
    await recurrence(w, { description: 'Aluguel', amount: 1500 });
    await typedEntry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
    expect(await cashFlow.recurrenceEvents(w.householdId, [w.checkingId], '2026-12-07', '2026-12-31')).toEqual([]);
  });

  it('the card invoice forecast does not add the recurrence the card already holds', async () => {
    const w = await world();
    await recurrence(w, { description: 'Seguro Alfa', amount: 90, accountId: w.cardId });
    const params = { householdId: w.householdId, accountId: w.cardId, dates: { windowStart: '2026-12-03', windowEnd: '2027-01-01', closingDate: '2027-01-02', dueDate: '2027-01-09' }, today: '2026-12-07', statementTotalCents: 0 };
    expect((await invoiceForecast.loadInvoiceForecast(prisma, params)).items.map((i) => i.description)).toEqual(['Seguro Alfa']);
    await typedEntry(w, { description: 'Seguro Alfa', amount: 90, date: '2026-12-08', accountId: w.cardId, paid: true });
    expect((await invoiceForecast.loadInvoiceForecast(prisma, params)).items).toEqual([]);
  });

  it('the job on the 8th links the typed rent instead of creating another', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
    const typed = await typedEntry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });

    const result = await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2026-12-08') });
    expect(result.skipped).toBe(true);
    const rows = await prisma.transaction.findMany({ where: { householdId: w.householdId } });
    expect(rows.map((r) => [r.id, r.recurringTransactionId])).toEqual([[typed.id, rent.id]]);
  });

  it('a service registered on the checking account but charged on the card is one recurrence: the job links it and does not charge twice', async () => {
    const w = await world();
    const service = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
    const onCard = await typedEntry(w, { description: 'Servico Mensal', amount: 40, date: '2026-12-09', accountId: w.cardId, paid: true });
    const result = await recurring.executeRecurringTransaction(service.id, w.householdId, { date: dates.localDate('2026-12-08') });
    expect(result.skipped).toBe(true);
    const rows = await prisma.transaction.findMany({ where: { householdId: w.householdId } });
    expect(rows.map((r) => [r.id, r.recurringTransactionId, r.accountId])).toEqual([[onCard.id, service.id, w.cardId]]);
  });

  it('a typed entry made AFTER the recurrence is linked to it, and the response says so', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
    const created = await transactions.createTransactionLinkingRecurrence(
      { householdId: w.householdId, accountId: w.checkingId, categoryName: 'HOUSING', amount: 1500, description: 'Aluguel', date: dates.localDate('2026-12-08'), paid: false } as never,
    );
    expect(created.linkedRecurring).toEqual({ id: rent.id, description: 'Aluguel', differentAccount: false });
    expect(created.recurringTransactionId).toBe(rent.id);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.recurringTransactionId).toBe(rent.id);

    // The job of the 8th finds the month occupied and creates nothing
    const result = await recurring.executeRecurringTransaction(rent.id, w.householdId, { date: dates.localDate('2026-12-08') });
    expect(result.skipped).toBe(true);
    expect(await prisma.transaction.count({ where: { householdId: w.householdId } })).toBe(1);
  });

  it('a typed entry that is not the recurrence stays unlinked (other name, other amount)', async () => {
    const w = await world();
    await recurrence(w, { description: 'Aluguel', amount: 1500 });
    const gym = await transactions.createTransactionLinkingRecurrence(
      { householdId: w.householdId, accountId: w.checkingId, categoryName: 'HOUSING', amount: 1500, description: 'Mensalidade Academia', date: dates.localDate('2026-12-08'), paid: false } as never,
    );
    expect(gym.linkedRecurring).toBeNull();
    const far = await transactions.createTransactionLinkingRecurrence(
      { householdId: w.householdId, accountId: w.cardId, categoryName: 'HOUSING', amount: 300, description: 'Aluguel', date: dates.localDate('2026-12-08'), paid: false } as never,
    );
    expect(far.linkedRecurring).toBeNull(); // another account and a very different amount: not the rent
  });

  it('a typed entry on another account than the recurrence is linked and flagged as a different account', async () => {
    const w = await world();
    const service = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
    const created = await transactions.createTransactionLinkingRecurrence(
      { householdId: w.householdId, accountId: w.cardId, categoryName: 'ENTERTAINMENT', amount: 40, description: 'Servico Mensal', date: dates.localDate('2026-12-09'), paid: true } as never,
    );
    expect(created.linkedRecurring).toEqual({ id: service.id, description: 'Servico Mensal', differentAccount: true });
  });

  it('undo: PATCH with recurringTransactionId null unlinks, and the link is not made again by the update', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
    const created = await transactions.createTransactionLinkingRecurrence(
      { householdId: w.householdId, accountId: w.checkingId, categoryName: 'HOUSING', amount: 1500, description: 'Aluguel', date: dates.localDate('2026-12-08'), paid: false } as never,
    );
    expect(created.recurringTransactionId).toBe(rent.id);
    await transactions.updateTransaction(created.id, w.householdId, { recurringTransactionId: null } as never);
    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: created.id } });
    expect(stored.recurringTransactionId).toBeNull();
  });

  it('read-only list of the equivalents not linked, this month and the next (what L4 will link with the user\'s yes)', async () => {
    const w = await world();
    const rent = await recurrence(w, { description: 'Aluguel', amount: 1500 });
    const service = await recurrence(w, { description: 'Servico Mensal', amount: 40, categoryName: 'ENTERTAINMENT' });
    const december = await typedEntry(w, { description: 'Aluguel', amount: 1500, date: '2026-12-08' });
    const january = await typedEntry(w, { description: 'Aluguel', amount: 1500, date: '2027-01-08' });
    const onCard = await typedEntry(w, { description: 'Servico Mensal', amount: 40, date: '2026-12-09', accountId: w.cardId, paid: true });
    await typedEntry(w, { description: 'Mercado', amount: 200, date: '2026-12-08' });

    const list = await equivalent.listUnlinkedEquivalents(w.householdId, today);
    const brief = list.map((i) => ({ recurringId: i.recurringId, month: i.month, transactionId: i.transactionId, differentAccount: i.differentAccount }));
    expect(brief).toEqual(
      expect.arrayContaining([
        { recurringId: rent.id, month: '2026-12', transactionId: december.id, differentAccount: false },
        { recurringId: rent.id, month: '2027-01', transactionId: january.id, differentAccount: false },
        { recurringId: service.id, month: '2026-12', transactionId: onCard.id, differentAccount: true },
      ]),
    );
    expect(brief).toHaveLength(3);
    expect(list[0]).toMatchObject({ recurringDescription: expect.any(String), transactionDescription: expect.any(String), amount: expect.any(Number), date: expect.any(String) });

    // It only reads: nothing was linked
    expect(await prisma.transaction.count({ where: { householdId: w.householdId, recurringTransactionId: { not: null } } })).toBe(0);
    // Once linked it is not listed again
    await prisma.transaction.update({ where: { id: december.id }, data: { recurringTransactionId: rent.id } });
    const after = await equivalent.listUnlinkedEquivalents(w.householdId, today);
    expect(after.map((i) => i.transactionId)).not.toContain(december.id);
  });
});
