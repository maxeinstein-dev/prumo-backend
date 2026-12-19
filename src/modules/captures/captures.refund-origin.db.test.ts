import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

import type { PluggyClient, PluggyTransaction } from '../open-finance/pluggy.client.js';

/**
 * P50 07, on a real PostgreSQL: a refund the bank lists on the card becomes a capture already pointing to its purchase,
 * and confirming it goes through the refund link of P48 01 (ceiling, refusals, both sides of the link). Invented stores,
 * values and ids only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (node ../../tools/with-smoke-pg.mjs npx vitest run ...).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

const ITEM = 'aaaaaaaa-0000-4000-8000-00000000000a';
const PC = 'bbbbbbbb-0000-4000-8000-0000000000c1';
const NOW = new Date('2026-12-10T15:00:00.000Z');

let seq = 0;
const lineId = () => `eeeeeeee-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const credit = (amount: number, description = 'Estorno de Streaming Exemplo'): PluggyTransaction => ({
  id: lineId(), accountId: PC, date: '2026-12-08', amount, description, type: 'CREDIT', status: 'POSTED',
});
const clientOf = (lines: PluggyTransaction[]): PluggyClient => ({
  checkCredentials: async () => 'ok',
  getItem: async (id) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
  listAccounts: async () => [{ id: PC, itemId: ITEM, type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Cartão', marketingName: null, number: '0000', balance: 0, currencyCode: 'BRL' }],
  listInvestments: async () => [],
  listBills: async () => [],
  listCards: async () => [],
  listTransactions: async (accountId) => (accountId === PC ? lines : []),
});

describe.skipIf(!adminUrl)('a refund of the card from the bank comes linked to its purchase (P50 07), on a real database', () => {
  const scratch = `prumo_test_refundorigin_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let householdId: string;
  let userId: string;
  let card: string;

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

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    userId = (await prisma.user.create({ data: { email: 'pessoa.teste@example.test' } })).id;
    await prisma.householdMember.create({ data: { householdId, userId, role: 'OWNER' } });
    card = (
      await prisma.account.create({ data: { householdId, name: 'Cartão Teste', type: 'CREDIT', balance: 0, totalBalance: 0, availableBalance: 0, creditLimit: 5000, closingDay: 2, dueDay: 9 } })
    ).id;
    await prisma.openFinanceLink.create({ data: { householdId, pluggyItemId: ITEM, pluggyAccountId: PC, accountId: card, importFrom: new Date('2026-12-01T00:00:00Z') } });
  }, 180_000);

  beforeEach(async () => {
    await prisma.transactionExternalRef.deleteMany({ where: { householdId } });
    await prisma.capturedNotification.deleteMany({ where: { householdId } });
    await prisma.transaction.updateMany({ where: { householdId }, data: { refundOfTransactionId: null } });
    await prisma.transaction.deleteMany({ where: { householdId } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const service = () => import('./captures.service.js');
  const runImport = async (lines: PluggyTransaction[]) => {
    const { importOpenFinance } = await import('../open-finance/open-finance.import.js');
    return importOpenFinance({ householdId, db: prisma as unknown as import('../open-finance/open-finance.import.js').ImportDb, client: clientOf(lines), now: NOW });
  };
  const pending = async () => (await (await service()).listCaptures(householdId, { status: 'PENDING', limit: 50 })).data;
  const expense = async (amount: number, date: string, over: Record<string, unknown> = {}) =>
    (
      await prisma.transaction.create({
        data: { householdId, accountId: card, type: 'EXPENSE', amount, date: new Date(`${date}T00:00:00Z`), description: 'Streaming Exemplo', categoryName: 'SUBSCRIPTIONS', paid: true, ...over },
      })
    ).id;
  const confirmBody = (amount: number, over: Record<string, unknown> = {}) => ({
    type: 'INCOME' as const, accountId: card, categoryName: 'SUBSCRIPTIONS', amount, description: 'Estorno de Streaming Exemplo', date: new Date(2026, 11, 8), paid: true, ...over,
  });

  it('confirming with the suggested purchase writes the refund linked to it; the purchase reads what was refunded', async () => {
    const purchase = await expense(39.9, '2026-11-28');
    const line = credit(39.9);
    expect(await runImport([line])).toMatchObject({ cardDrafts: 1 });
    const [box] = await pending();
    expect(box!.parsed).toMatchObject({ kind: 'REFUND', refundOf: { transactionId: purchase, amountCents: 3990 } });

    const { confirmCapture } = await service();
    const confirmed = await confirmCapture({ householdId, userId }, box!.id, confirmBody(39.9, { refundOfTransactionId: purchase }));

    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: confirmed.transaction.id } });
    expect(row).toMatchObject({ type: 'INCOME', isRefund: true, refundOfTransactionId: purchase, accountId: card });
    const { refundDetailOf } = await import('../transactions/refund-link.js');
    expect(await refundDetailOf(purchase, householdId)).toMatchObject({ refundedAmount: 39.9, refundableAmount: 0 });
    expect(await prisma.transactionExternalRef.count({ where: { householdId, ref: `pluggy:${line.id}`, transactionId: row.id } })).toBe(1);

    // The next run neither brings the line back nor offers the purchase, refunded in full, to another credit.
    expect(await runImport([line])).toMatchObject({ cardDrafts: 0, cardRefs: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('a refund larger than what is left of the purchase is refused with the code of P48 01, and the capture stays', async () => {
    const purchase = await expense(39.9, '2026-11-28');
    await prisma.transaction.create({
      data: { householdId, accountId: card, type: 'INCOME', isRefund: true, refundOfTransactionId: purchase, amount: 30, date: new Date('2026-11-30T00:00:00Z'), description: 'Estorno', categoryName: 'SUBSCRIPTIONS', paid: true },
    });
    await runImport([credit(15)]);
    const [box] = await pending();
    // 30 of 39,90 already refunded: 15 does not fit, so the purchase is not offered.
    expect(box!.parsed).toMatchObject({ refundOf: null, refundCandidates: [] });

    const { confirmCapture } = await service();
    await expect(confirmCapture({ householdId, userId }, box!.id, confirmBody(15, { refundOfTransactionId: purchase }))).rejects.toMatchObject({
      code: 'TRANSACTION_REFUND_OVER_PURCHASE',
      params: { remaining: 9.9 },
    });
    expect((await pending()).map((c) => c.id)).toEqual([box!.id]);
  }, 60_000);

  it('a refund of a purchase in installments points to installment 1 and fits in the total of the series (P48 03)', async () => {
    const installmentId = '77777777-0000-4000-8000-000000000001';
    const part = (n: number, date: string) => expense(100, date, { description: 'Loja Parcelada', installmentId, installmentNumber: n, totalInstallments: 3 });
    const first = await part(1, '2026-11-20');
    await part(2, '2026-12-20');
    await part(3, '2027-01-20');
    await runImport([credit(300, 'Estorno de Loja Parcelada')]);
    const [box] = await pending();
    expect(box!.parsed).toMatchObject({ refundOf: { transactionId: first, amountCents: 30000 } });

    const { confirmCapture } = await service();
    const confirmed = await confirmCapture({ householdId, userId }, box!.id, confirmBody(300, { refundOfTransactionId: first, description: 'Estorno de Loja Parcelada' }));
    expect(await prisma.transaction.findUniqueOrThrow({ where: { id: confirmed.transaction.id } })).toMatchObject({ isRefund: true, refundOfTransactionId: first });
  }, 60_000);

  it('confirming without the origin writes a loose refund; a refund already typed by hand only gets the reference', async () => {
    await expense(39.9, '2026-11-28');
    await runImport([credit(39.9)]);
    const [box] = await pending();
    const { confirmCapture } = await service();
    const loose = await confirmCapture({ householdId, userId }, box!.id, confirmBody(39.9));
    expect(await prisma.transaction.findUniqueOrThrow({ where: { id: loose.transaction.id } })).toMatchObject({ isRefund: true, refundOfTransactionId: null });

    const typed = await prisma.transaction.create({
      data: { householdId, accountId: card, type: 'INCOME', isRefund: true, amount: 17.35, date: new Date('2026-12-07T00:00:00Z'), description: 'Estorno', categoryName: 'SUBSCRIPTIONS', paid: true },
    });
    const line = credit(17.35);
    expect(await runImport([line])).toMatchObject({ cardDrafts: 0, cardRefs: 1 });
    expect(await prisma.transactionExternalRef.findMany({ where: { householdId, ref: `pluggy:${line.id}` }, select: { transactionId: true } })).toEqual([{ transactionId: typed.id }]);
  }, 60_000);
});
