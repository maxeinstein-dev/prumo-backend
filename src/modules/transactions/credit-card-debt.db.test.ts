import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P36 L1 against a real PostgreSQL (invented data): which invoice is "a pagar este mês" on each card, and the
 * allocation shared by the whole request. The rule is the one of the Cartões screen (openingInvoiceMonth): the oldest
 * closed invoice (of the two before the open one) with something left to pay; none: the open invoice.
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 *   TZ=America/Sao_Paulo node ../tools/with-smoke-pg.mjs npx vitest run src/modules/transactions/credit-card-debt.db.test.ts
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('card debt: the invoice to pay this month, on a real database', () => {
  const scratch = `prumo_test_carddebt_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let commitment: typeof import('./credit-card-commitment.js');
  let invoice: typeof import('./credit-card-invoice.service.js');
  let loader: typeof import('../accounts/money-definitions.loader.js');

  const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const day = (y: number, m: number, d: number) => new Date(y, m - 1, d);

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    tx = await import('./transactions.service.js');
    commitment = await import('./credit-card-commitment.js');
    invoice = await import('./credit-card-invoice.service.js');
    loader = await import('../accounts/money-definitions.loader.js');
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  async function household() {
    const householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    const bank = (await prisma.account.create({ data: { householdId, name: 'Banco Teste', type: 'CHECKING' } })).id;
    await tx.createTransaction({ householdId, accountId: bank, type: 'INCOME', categoryName: 'SALARY', amount: 9000, description: 'salary', date: utc(2026, 1, 2), paid: true, isSplit: false } as never);
    const card = async (name: string, closingDay: number, dueDay: number) =>
      (await prisma.account.create({ data: { householdId, name, type: 'CREDIT', closingDay, dueDay, creditLimit: 9000, totalLimit: 9000, availableLimit: 9000 } as never })).id;
    const buy = (accountId: string, amount: number, date: Date, description: string) =>
      tx.createTransaction({ householdId, accountId, type: 'EXPENSE', categoryName: 'GROCERIES', amount, description, date, paid: true, isSplit: false } as never);
    return { householdId, bank, card, buy };
  }

  it('closes on the 28th, due on the 5th, on Jan 2: the invoice to pay is the one of December, due Jan 5', async () => {
    const { householdId, card, buy } = await household();
    const id = await card('Cartao Sol', 28, 5);
    await buy(id, 300, day(2026, 12, 10), 'december');
    await buy(id, 50, day(2026, 12, 30), 'january');
    const debt = await commitment.getCardDebt(id, householdId, { today: utc(2027, 1, 2) });
    expect(debt.currentInvoiceMonth).toBe('2026-12');
    expect(debt.currentInvoiceDueDate).toBe('2027-01-05');
    expect(debt.currentInvoiceState).toBe('closed');
    expect(debt.currentInvoiceCents).toBe(30_000);
    expect(debt.currentInvoiceAmountCents).toBe(30_000);
    expect(debt.cents).toBe(35_000); // the open invoice of January is still part of the debt
  });

  it('the invoice of the month already paid, closes on the 5th, on Dec 20: the invoice to pay is the open one of January', async () => {
    const { householdId, bank, card, buy } = await household();
    const id = await card('Cartao Lua', 5, 12);
    await buy(id, 120, day(2026, 11, 20), 'november'); // invoice 2026-12 (5 Nov..4 Dec)
    await buy(id, 80, day(2026, 12, 10), 'december'); // invoice 2027-01 (5 Dec..4 Jan)
    await invoice.payCreditCardInvoice({ accountId: id, householdId, sourceAccountId: bank, month: '2026-12', amount: 120, paymentDate: utc(2026, 12, 8) } as never);
    const debt = await commitment.getCardDebt(id, householdId, { today: utc(2026, 12, 20) });
    expect(debt.currentInvoiceMonth).toBe('2027-01');
    expect(debt.currentInvoiceDueDate).toBe('2027-01-12');
    expect(debt.currentInvoiceState).toBe('open');
    expect(debt.currentInvoiceCents).toBe(8_000);
    expect(debt.cents).toBe(8_000);
  });

  it('two cards with different due dates: each shows its own invoice and the household adds what is to pay', async () => {
    const { householdId, card, buy } = await household();
    const sol = await card('Cartao Sol', 28, 5);
    const lua = await card('Cartao Lua', 5, 12);
    await buy(sol, 300, day(2026, 12, 10), 'sol december');
    await buy(lua, 200, day(2026, 12, 3), 'lua december'); // invoice 2026-12, closed Dec 5, due Dec 12
    await buy(lua, 70, day(2026, 12, 8), 'lua january'); // invoice 2027-01, open
    const summary = await loader.loadCardDebtSummary(householdId, '2027-01-02');
    const bySol = summary.cards.find((c) => c.accountId === sol)!;
    const byLua = summary.cards.find((c) => c.accountId === lua)!;
    expect(bySol).toMatchObject({ currentInvoiceMonth: '2026-12', dueDate: '2027-01-05', state: 'closed', currentInvoiceCents: 30_000 });
    expect(byLua).toMatchObject({ currentInvoiceMonth: '2026-12', dueDate: '2026-12-12', state: 'closed', currentInvoiceCents: 20_000 });
    expect(summary.currentInvoiceCents).toBe(50_000); // the sum of the invoices to pay, one per card
    expect(summary.totalCents).toBe(57_000);
  });

  it('one allocation per card for the whole request: the cache the caller gives is filled once', async () => {
    const { householdId, card, buy } = await household();
    const id = await card('Cartao Sol', 5, 12);
    await buy(id, 100, day(2026, 12, 8), 'purchase');
    const cache = new Map();
    await commitment.getCardDebt(id, householdId, { today: utc(2026, 12, 20), allocationCache: cache });
    expect(cache.size).toBe(1);
  });
});
