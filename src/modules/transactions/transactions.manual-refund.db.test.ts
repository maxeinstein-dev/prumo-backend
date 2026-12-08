import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P33 L1: the manual refund (a purchase given back) against a real PostgreSQL, with invented data.
 *
 * It goes the way the add sheet does: the body is parsed by the route schema and then handed to the service. A refund is
 * an INCOME row marked isRefund, on a card (it lowers the invoice) or on a bank account (it raises the balance); an
 * EXPENSE marked as refund is refused with a message in Portuguese.
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('manual refund on a real database', () => {
  const scratch = `prumo_test_manualrefund_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let schema: typeof import('./transactions.schema.js');
  let householdId: string;
  let cardId: string;
  let checkingId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);

  /** What the route does: parse the body, then create. */
  async function post(body: Record<string, unknown>) {
    const input = schema.createTransactionSchema.parse(body);
    return svc.createTransaction({ ...input, householdId } as never);
  }

  const invoice = async (month: string) => {
    const inv = await import('./credit-card-invoice.service.js');
    const result = await inv.calculateCreditCardInvoice(cardId, month, householdId);
    return cents(result.data.total);
  };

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
    svc = await import('./transactions.service.js');
    schema = await import('./transactions.schema.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    cardId = (
      await prisma.account.create({
        data: { householdId, name: 'Cartao Teste', type: 'CREDIT', closingDay: 25, dueDay: 5, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
      })
    ).id;
    checkingId = (
      await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 } })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a refund of type income on a card is created and lowers the invoice', async () => {
    await post({ accountId: cardId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 200, description: 'compra', date: '2026-12-10' });
    expect(await invoice('2026-12')).toBe(20000);

    const refund = await post({ accountId: cardId, type: 'INCOME', categoryName: 'GROCERIES', amount: 50, description: 'devolucao', date: '2026-12-11', isRefund: true });

    expect(refund).toMatchObject({ type: 'INCOME', isRefund: true });
    expect(await invoice('2026-12')).toBe(15000);
    const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
    expect(cents(card.availableLimit)).toBe(485000);
  });

  it('the same refund body without the type (what the sheet sent before) is refused in Portuguese, not in English', async () => {
    await expect(post({ accountId: checkingId, categoryName: 'GROCERIES', amount: 30, description: 'devolucao', date: '2026-12-11', isRefund: true })).rejects.toThrow(
      /Estorno só vale para receita/,
    );
  });

  it('a refund of type income on a bank account is created and raises the balance', async () => {
    const refund = await post({ accountId: checkingId, type: 'INCOME', categoryName: 'GROCERIES', amount: 30, description: 'devolucao', date: '2026-12-11', isRefund: true });

    expect(refund).toMatchObject({ type: 'INCOME', isRefund: true });
    const checking = await prisma.account.findUniqueOrThrow({ where: { id: checkingId } });
    expect(cents(checking.balance)).toBe(103000);
  });

  it('an expense marked as refund is refused with a message in Portuguese and writes nothing', async () => {
    const before = await prisma.transaction.count({ where: { householdId } });
    await expect(
      post({ accountId: checkingId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 30, description: 'errado', date: '2026-12-11', isRefund: true }),
    ).rejects.toThrow(/Estorno só vale para receita/);
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(before);
  });
});
