import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P31 L4b: deleting a whole series of installments (or from number N on) in ONE database transaction, against a real
 * PostgreSQL (invented data). Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 *
 * Card closes on the 3rd and is due on the 10th: the invoice "2027-01" is 3 Dec..2 Jan, "2027-02" is 3 Jan..2 Feb,
 * "2027-03" is 3 Feb..2 Mar, "2026-12" is 3 Nov..2 Dec.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('series of installments deleted in one transaction, on a real database', () => {
  const scratch = `prumo_test_series_delete_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let householdId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);
  /** A purchase day as the API receives it: local midnight (localDateSchema). */
  const utc = (y: number, m: number, d: number) => new Date(y, m - 1, d, 0, 0, 0, 0);
  const MONTHS = ['2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05'];

  async function newCard(name: string) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay: 3, dueDay: 10, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    });
    return card.id;
  }

  async function cardState(cardId: string) {
    const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
    return { balance: cents(card.balance), total: cents(card.totalBalance), available: cents(card.availableBalance), limit: cents(card.availableLimit) };
  }

  /** Which invoice (YYYY-MM) each row of the card falls in, read from the real invoice of the card: row id -> months. */
  async function invoiceOfEachRow(cardId: string) {
    const invoice = await import('./credit-card-invoice.service.js');
    const byId: Record<string, string[]> = {};
    for (const month of MONTHS) {
      const result = await invoice.calculateCreditCardInvoice(cardId, month, householdId, { limit: 100 });
      for (const row of result.data.invoiceTransactions as Array<{ id: string }>) (byId[row.id] ??= []).push(month);
    }
    return byId;
  }

  /** Invoice of installment number N of a plan: { 1: ['2027-01'], ... }. */
  async function invoicesOf(cardId: string, installmentId: string) {
    const byId = await invoiceOfEachRow(cardId);
    const rows = await prisma.transaction.findMany({ where: { accountId: cardId, installmentId } });
    return Object.fromEntries(rows.map((r) => [r.installmentNumber!, byId[r.id] ?? []]));
  }

  async function buy(cardId: string, amount: number, installments: number, date: Date, extra: Record<string, unknown> = {}) {
    return tx.createInstallmentPurchase({ householdId, accountId: cardId, categoryName: 'GROCERIES', amount, installments, date, description: 'Loja Teste', ...extra } as never);
  }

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
    tx = await import('./transactions.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('deleting every installment gives the limit, the balance and every invoice back exactly', async () => {
    const cardId = await newCard('Cartao Todas');
    const other = await buy(cardId, 80, 2, utc(2026, 12, 7)); // another purchase that must stay
    const before = await cardState(cardId);
    const invoicesBefore = await invoiceOfEachRow(cardId);
    const result = await buy(cardId, 250.05, 10, utc(2026, 12, 7));
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId } });

    const deleted = await tx.deleteInstallmentSeries(result.installmentId, householdId);

    expect(deleted.installmentId).toBe(result.installmentId);
    expect([...deleted.deletedIds].sort()).toEqual(rows.map((r) => r.id).sort());
    expect(await cardState(cardId)).toEqual(before);
    expect(await invoiceOfEachRow(cardId)).toEqual(invoicesBefore);
    expect(await prisma.transaction.count({ where: { installmentId: result.installmentId } })).toBe(0);
    expect(await prisma.transaction.count({ where: { installmentId: other.installmentId } })).toBe(2);
  });

  it('"from number 2 on" keeps the first installment and gives back only the rest', async () => {
    const cardId = await newCard('Cartao Da Dois');
    const before = await cardState(cardId);
    const result = await buy(cardId, 100, 3, utc(2026, 12, 7)); // 33.34 + 33.33 + 33.33

    const deleted = await tx.deleteInstallmentSeries(result.installmentId, householdId, { fromNumber: 2 });

    const left = await prisma.transaction.findMany({ where: { installmentId: result.installmentId } });
    expect(left.map((r) => [r.installmentNumber, cents(r.amount)])).toEqual([[1, 3334]]);
    expect(deleted.deletedIds).toHaveLength(2);
    expect(deleted.deletedIds).not.toContain(left[0]!.id);
    const after = await cardState(cardId);
    expect(after.balance - before.balance).toBe(3334);
    expect(before.limit - after.limit).toBe(3334);
  });

  it('an installment with a division between people takes the division away with it', async () => {
    const cardId = await newCard('Cartao Divisao');
    const before = await cardState(cardId);
    const result = await buy(cardId, 90, 3, utc(2026, 12, 7));
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId } });
    const person = await prisma.person.create({ data: { householdId, name: 'Bia Teste' } });
    for (const row of rows) await prisma.transactionShare.create({ data: { householdId, transactionId: row.id, personId: person.id, amount: 10, direction: 'THEY_OWE_ME' } });
    expect(await prisma.transactionShare.count({ where: { personId: person.id } })).toBe(3);

    await tx.deleteInstallmentSeries(result.installmentId, householdId, { fromNumber: 2 });

    expect(await prisma.transactionShare.count({ where: { personId: person.id } })).toBe(1);
    await tx.deleteInstallmentSeries(result.installmentId, householdId);
    expect(await prisma.transactionShare.count({ where: { personId: person.id } })).toBe(0);
    expect(await cardState(cardId)).toEqual(before);
  });

  it('another household gets 404 and nothing is touched; so does an unknown series or a number past the end', async () => {
    const cardId = await newCard('Cartao Casa');
    const result = await buy(cardId, 90, 3, utc(2026, 12, 7));
    const before = await cardState(cardId);
    const otherHousehold = await prisma.household.create({ data: { name: 'Other household' } });

    await expect(tx.deleteInstallmentSeries(result.installmentId, otherHousehold.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(tx.deleteInstallmentSeries('inst:00000000-0000-4000-8000-000000000000', householdId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(tx.deleteInstallmentSeries(result.installmentId, householdId, { fromNumber: 4 })).rejects.toMatchObject({ statusCode: 404 });
    expect(await prisma.transaction.count({ where: { installmentId: result.installmentId } })).toBe(3);
    expect(await cardState(cardId)).toEqual(before);
  });

  it('a failure in the middle deletes nothing: the rows, the balance and the limit stay as they were', async () => {
    const cardId = await newCard('Cartao Falha');
    const result = await buy(cardId, 90, 4, utc(2026, 12, 7));
    const before = await cardState(cardId);
    // The database refuses to delete installment 3: the first two were already deleted when it blows up.
    await pool.query(`CREATE OR REPLACE FUNCTION refuse_third() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER refuse_third BEFORE DELETE ON transactions FOR EACH ROW WHEN (OLD.installment_number = 3) EXECUTE FUNCTION refuse_third()`);
    try {
      await expect(tx.deleteInstallmentSeries(result.installmentId, householdId)).rejects.toThrow(/simulated failure/);
    } finally {
      await pool.query('DROP TRIGGER refuse_third ON transactions');
    }
    expect(await prisma.transaction.count({ where: { installmentId: result.installmentId } })).toBe(4);
    expect(await cardState(cardId)).toEqual(before);
  });

  it('two households with the same installmentId (an import id): deleting one series never touches the other', async () => {
    const cardA = await newCard('Cartao Casa A');
    const houseB = await prisma.household.create({ data: { name: 'House B' } });
    const cardB = (await prisma.account.create({ data: { householdId: houseB.id, name: 'Cartao Casa B', type: 'CREDIT', closingDay: 3, dueDay: 10, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 } })).id;
    const shared = 'ofx:mesmo-id';
    const mk = (hh: string, account: string, n: number) =>
      prisma.transaction.create({ data: { householdId: hh, accountId: account, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 10, description: 'Loja Teste', date: utc(2026, 12 + n, 7), paid: false, installmentId: shared, installmentNumber: n, totalInstallments: 2 } });
    await mk(householdId, cardA, 1); await mk(householdId, cardA, 2);
    await mk(houseB.id, cardB, 1); await mk(houseB.id, cardB, 2);

    const deleted = await tx.deleteInstallmentSeries(shared, householdId);

    expect(deleted.deletedIds).toHaveLength(2);
    expect(await prisma.transaction.count({ where: { householdId, installmentId: shared } })).toBe(0);
    expect(await prisma.transaction.count({ where: { householdId: houseB.id, installmentId: shared } })).toBe(2);
    await expect(tx.deleteInstallmentSeries(shared, householdId)).rejects.toMatchObject({ statusCode: 404 });
    expect(await prisma.transaction.count({ where: { householdId: houseB.id, installmentId: shared } })).toBe(2);
  });

  // P31 review: a single delete racing the series delete found its row gone at tx.transaction.delete() and Prisma's P2025
  // came out as a 500. The row is gone: that is a 404 ("Transaction not found"), and nothing else changes.
  it('two deletes of the same installment at once: one deletes it, the other answers 404 (never the Prisma P2025)', async () => {
    const cardId = await newCard('Cartao Sumiu');
    const result = await buy(cardId, 100, 3, utc(2026, 12, 7));
    const victim = result.transactionIds[1]!;
    // The row is locked before it is read: the second delete waits for the first and then finds nothing
    const out = await Promise.allSettled([tx.deleteTransaction(victim, householdId), tx.deleteTransaction(victim, householdId)]);
    expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const rejected = out.find((o): o is PromiseRejectedResult => o.status === 'rejected')!;
    expect(rejected.reason).toMatchObject({ statusCode: 404 });
    expect(String((rejected.reason as Error).message)).not.toMatch(/Invalid `tx\.transaction\.delete\(\)`|P2025/);
    expect(await prisma.transaction.count({ where: { installmentId: result.installmentId } })).toBe(2);
  });

  it('a series delete racing a single delete of one of its installments: no 500, and the card ends consistent', async () => {
    for (let round = 0; round < 5; round++) {
      const cardId = await newCard(`Cartao Corrida ${round}`);
      const before = await cardState(cardId);
      const result = await buy(cardId, 100, 3, utc(2026, 12, 7));
      const out = await Promise.allSettled([tx.deleteInstallmentSeries(result.installmentId, householdId), tx.deleteTransaction(result.transactionIds[1]!, householdId)]);
      for (const o of out) if (o.status === 'rejected') expect(o.reason, String(o.reason?.message).slice(0, 120)).toMatchObject({ statusCode: 404 });
      const left = await prisma.transaction.count({ where: { installmentId: result.installmentId } });
      const state = await cardState(cardId);
      // either the series went (nothing left) or only the single one did (two left, limit not fully back)
      if (left === 0) expect(state).toEqual(before);
      else expect(left).toBe(2);
    }
  });
});
