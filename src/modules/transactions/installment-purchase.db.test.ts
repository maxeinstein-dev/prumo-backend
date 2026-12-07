import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P31 L1: a purchase in installments created by the server (one rule: total, count, purchase date), against a real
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

describe.skipIf(!adminUrl)('purchase in installments created by the server, on a real database', () => {
  const scratch = `recta_test_installments_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let householdId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);
  /** A purchase day as the API receives it: local midnight (localDateSchema). */
  const utc = (y: number, m: number, d: number) => new Date(y, m - 1, d, 0, 0, 0, 0);
  const MONTHS = ['2026-11', '2026-12', '2027-01', '2027-02', '2027-03', '2027-04', '2027-05'];

  async function newCard(name: string, closingDay = 3) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay, dueDay: 10, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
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

  it('3x bought on the 7th (after closing) fall in January, February and March, one per invoice', async () => {
    const cardId = await newCard('Cartao Dia 07');
    const result = await buy(cardId, 100, 3, utc(2026, 12, 7));
    expect(await invoicesOf(cardId, result.installmentId)).toEqual({ 1: ['2027-01'], 2: ['2027-02'], 3: ['2027-03'] });
  });

  it('3x bought on the 2nd (before closing) fall in December, January and February', async () => {
    const cardId = await newCard('Cartao Dia 02');
    const result = await buy(cardId, 100, 3, utc(2026, 12, 2));
    expect(await invoicesOf(cardId, result.installmentId)).toEqual({ 1: ['2026-12'], 2: ['2027-01'], 3: ['2027-02'] });
  });

  it('3x bought on the closing day follow the same rule as a single purchase on that day', async () => {
    const cardId = await newCard('Cartao Dia 03');
    const single = await tx.createTransaction({ householdId, accountId: cardId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 10, description: 'A vista', date: utc(2026, 12, 3), paid: true, isSplit: false } as never);
    const result = await buy(cardId, 100, 3, utc(2026, 12, 3));
    const byId = await invoiceOfEachRow(cardId);
    expect(byId[single.id]).toEqual(['2027-01']);
    const byNumber = await invoicesOf(cardId, result.installmentId);
    expect(byNumber[1]).toEqual(byId[single.id]);
    expect(byNumber).toEqual({ 1: ['2027-01'], 2: ['2027-02'], 3: ['2027-03'] });
  });

  it('closing on the 30th, 90 in 3x bought on 29/01/2027: January, February and March, one per invoice (the review case)', async () => {
    const cardId = await newCard('Cartao Fecha 30', 30);
    const result = await buy(cardId, 90, 3, utc(2027, 1, 29));
    expect(await invoicesOf(cardId, result.installmentId)).toEqual({ 1: ['2027-01'], 2: ['2027-02'], 3: ['2027-03'] });
  });

  it('a purchase in installments is only for a credit card: a bank account is refused (400) and nothing is written', async () => {
    const bank = await prisma.account.create({ data: { householdId, name: 'Conta Corrente', type: 'CHECKING', balance: 100 } });
    await expect(buy(bank.id, 90, 3, utc(2026, 12, 7))).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/credit card/i) });
    expect(await prisma.transaction.count({ where: { accountId: bank.id } })).toBe(0);
    expect(cents((await prisma.account.findUniqueOrThrow({ where: { id: bank.id } })).balance)).toBe(10000);
  });

  it('never puts two installments in the same invoice, for every purchase day of a month', async () => {
    const cardId = await newCard('Cartao Todos Os Dias');
    const plans: Array<{ day: number; installmentId: string }> = [];
    for (let day = 1; day <= 31; day++) plans.push({ day, installmentId: (await buy(cardId, 90, 4, utc(2026, 12, day))).installmentId });
    const byId = await invoiceOfEachRow(cardId);
    for (const { day, installmentId } of plans) {
      const rows = await prisma.transaction.findMany({ where: { accountId: cardId, installmentId } });
      const months = rows.flatMap((r) => byId[r.id] ?? []);
      expect(rows, `day ${day}`).toHaveLength(4);
      expect(new Set(months).size, `day ${day}: ${months.join(',')}`).toBe(4);
    }
  }, 120_000);

  it('amounts add up to the total (rest in the first one) and carry the plan fields', async () => {
    const cardId = await newCard('Cartao Centavos');
    const result = await buy(cardId, 100, 3, utc(2026, 12, 7), { notes: 'nota' });
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId }, orderBy: { installmentNumber: 'asc' } });
    expect(rows.map((r) => cents(r.amount))).toEqual([3334, 3333, 3333]);
    expect(rows.map((r) => r.installmentNumber)).toEqual([1, 2, 3]);
    expect(new Set(rows.map((r) => r.totalInstallments))).toEqual(new Set([3]));
    expect(rows.every((r) => r.paid && r.accountId === cardId && r.categoryName === 'GROCERIES' && r.description === 'Loja Teste' && r.notes === 'nota')).toBe(true);
    expect(rows.map((r) => r.date.toISOString().slice(0, 10))).toEqual(['2026-12-07', '2027-01-07', '2027-02-07']);
  });

  it('creating takes the total once from the balance and the limit, and deleting every installment gives it all back', async () => {
    const cardId = await newCard('Cartao Limite');
    const before = await cardState(cardId);
    const result = await buy(cardId, 250.05, 10, utc(2026, 12, 7));
    const after = await cardState(cardId);
    expect(after.balance - before.balance).toBe(25005);
    expect(before.limit - after.limit).toBe(25005);
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId } });
    expect(rows).toHaveLength(10);
    expect(rows.reduce((sum, r) => sum + cents(r.amount), 0)).toBe(25005);
    for (const row of rows) await tx.deleteTransaction(row.id, householdId);
    expect(await cardState(cardId)).toEqual(before);
  });

  it('deleting the installments in any order never leaves a cent behind', async () => {
    const cardId = await newCard('Cartao Ordem');
    const before = await cardState(cardId);
    const result = await buy(cardId, 0.05, 3, utc(2026, 12, 7));
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId }, orderBy: { installmentNumber: 'desc' } });
    expect(rows.map((r) => cents(r.amount))).toEqual([1, 1, 3]);
    for (const row of rows) await tx.deleteTransaction(row.id, householdId);
    expect(await cardState(cardId)).toEqual(before);
  });

  it('a card installment is born paid even when the caller says it is not', async () => {
    const cardId = await newCard('Cartao Pago');
    const result = await buy(cardId, 60, 3, utc(2026, 12, 7), { paid: false });
    const rows = await prisma.transaction.findMany({ where: { installmentId: result.installmentId } });
    expect(rows.every((r) => r.paid)).toBe(true);
  });

  it('rolls everything back when a row cannot be written (custom category that does not exist)', async () => {
    const cardId = await newCard('Cartao Rollback');
    const before = await cardState(cardId);
    await expect(buy(cardId, 90, 3, utc(2026, 12, 7), { categoryName: 'CUSTOM:00000000-0000-4000-8000-000000000000' })).rejects.toThrow(/custom category not found/i);
    expect(await cardState(cardId)).toEqual(before);
    expect(await prisma.transaction.count({ where: { accountId: cardId } })).toBe(0);
  });

  it('rejects an amount too small to give every installment one cent, and a card of another household', async () => {
    const cardId = await newCard('Cartao Pouco');
    await expect(buy(cardId, 0.02, 3, utc(2026, 12, 7))).rejects.toThrow(/too small/i);
    const other = await prisma.household.create({ data: { name: 'Other household' } });
    await expect(tx.createInstallmentPurchase({ householdId: other.id, accountId: cardId, categoryName: 'GROCERIES', amount: 30, installments: 3, date: utc(2026, 12, 7) } as never)).rejects.toThrow();
    expect(await prisma.transaction.count({ where: { accountId: cardId } })).toBe(0);
  });
});
