import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

import type { PluggyClient, PluggyTransaction } from '../open-finance/pluggy.client.js';

/**
 * P50 04, on a real PostgreSQL: the phone notification and the bank line (Pluggy) of the same card purchase are ONE capture,
 * in both orders of arrival. Invented places, values and ids only.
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
const NUBANK = 'com.nu.production';
const NOW = new Date('2026-12-10T15:00:00.000Z');

let seq = 0;
const lineId = () => `eeeeeeee-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const buy = (amount: number, extra: Partial<PluggyTransaction> = {}): PluggyTransaction => ({
  id: lineId(), accountId: PC, date: '2026-12-08', amount, description: 'Farmacia Exemplo', type: 'DEBIT', status: 'POSTED', ...extra,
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
/** The Nubank notification of a card purchase, posted at 15:05 in Brasília on 08/12. */
const purchase = (reais: string, minute = 5) => ({
  package: NUBANK,
  title: 'Compra no crédito aprovada',
  text: `Compra de R$ ${reais} APROVADA em FARMACIA EXEMPLO para o cartão com final 1234.`,
  postedAt: `2026-12-08T18:${String(minute).padStart(2, '0')}:00.000Z`,
});

describe.skipIf(!adminUrl)('notification and bank line of the same card purchase: one capture (P50 04), on a real database', () => {
  const scratch = `prumo_test_bankmerge_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let householdId: string;
  let userId: string;
  let card: string;
  let other: string;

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
    const newCard = async (name: string) =>
      (await prisma.account.create({ data: { householdId, name, type: 'CREDIT', balance: 0, totalBalance: 0, availableBalance: 0, creditLimit: 5000, closingDay: 2, dueDay: 9 } })).id;
    card = await newCard('Cartão Teste');
    other = await newCard('Outro Cartão');
    await prisma.openFinanceLink.create({ data: { householdId, pluggyItemId: ITEM, pluggyAccountId: PC, accountId: card, importFrom: new Date('2026-12-01T00:00:00Z') } });
    // A purchase of the same place last month: the category the one-tap confirm takes.
    await prisma.transaction.create({ data: { householdId, accountId: other, type: 'EXPENSE', amount: 10, date: new Date('2026-11-20T00:00:00Z'), description: 'FARMACIA EXEMPLO', categoryName: 'FOOD', paid: true } });
  }, 180_000);

  beforeEach(async () => {
    await prisma.transactionExternalRef.deleteMany({ where: { householdId } });
    await prisma.capturedNotification.deleteMany({ where: { householdId } });
    await prisma.transaction.deleteMany({ where: { householdId, date: { gte: new Date('2026-12-01T00:00:00Z') } } });
    await prisma.captureAccountRule.deleteMany({ where: { householdId } });
    await prisma.captureAccountRule.create({ data: { householdId, package: NUBANK, kind: 'CARD_PURCHASE', accountId: card } });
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

  it('Pluggy after: the notification waiting in the box takes the bank value; confirming it references the line; nothing comes back', async () => {
    const { ingestCaptures, confirmCapture } = await service();
    await ingestCaptures({ householdId, userId }, [purchase('59,90')]);
    const line = buy(61.4);

    const result = await runImport([line]);

    expect(result).toMatchObject({ cardDrafts: 0, cardMerged: 1 });
    const box = await pending();
    expect(box).toHaveLength(1);
    expect(box[0]!.package).toBe(NUBANK);
    expect(box[0]!.parsed).toMatchObject({ amountCents: 5990, warning: 'BANK_VALUE_DIFFERS', bank: { pluggyTransactionId: line.id, amountCents: 6140 } });
    expect(box[0]!.suggestion).toMatchObject({ amount: 61.4, warning: 'BANK_VALUE_DIFFERS', accountId: card, cardLast4: '1234' });

    const confirmed = await confirmCapture({ householdId, userId }, box[0]!.id, {
      type: 'EXPENSE', accountId: card, categoryName: 'FOOD', amount: 61.4, description: 'Farmácia (editada)', date: new Date(2026, 11, 8), paid: true,
    });
    const refs = await prisma.transactionExternalRef.findMany({ where: { householdId }, select: { ref: true, transactionId: true } });
    expect(refs).toEqual([{ ref: `pluggy:${line.id}`, transactionId: confirmed.transaction.id }]);

    const again = await runImport([line]);
    expect(again).toMatchObject({ cardDrafts: 0, cardRefs: 0, cardMerged: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('Pluggy after, same value: the one tap of the phone confirms it with the reference of the bank', async () => {
    const { ingestCaptures, confirmFromDevice } = await service();
    const [{ dedupKey }] = await ingestCaptures({ householdId, userId }, [purchase('59,90')]);
    const line = buy(59.9);
    await runImport([line]);

    const confirmed = await confirmFromDevice({ householdId, userId }, dedupKey);

    expect(Number(confirmed.transaction.amount)).toBe(59.9);
    expect(await prisma.transactionExternalRef.count({ where: { householdId, ref: `pluggy:${line.id}` } })).toBe(1);
  }, 60_000);

  it('Pluggy after, another value: the one tap of the phone is refused (CAPTURE_INCOMPLETE), the screen shows both values (P50 13)', async () => {
    const { ingestCaptures, confirmFromDevice } = await service();
    const [{ dedupKey }] = await ingestCaptures({ householdId, userId }, [purchase('59,90')]);
    const line = buy(61.4);
    await runImport([line]);

    await expect(confirmFromDevice({ householdId, userId }, dedupKey)).rejects.toMatchObject({ code: 'CAPTURE_INCOMPLETE' });
    expect(await prisma.transactionExternalRef.count({ where: { householdId, ref: `pluggy:${line.id}` } })).toBe(0);
    expect(await pending()).toHaveLength(1);
  }, 60_000);

  it('notification after: the bank draft waiting in the box is absorbed; one pending capture, the notification, with the bank data', async () => {
    const { ingestCaptures } = await service();
    const line = buy(59.9);
    expect(await runImport([line])).toMatchObject({ cardDrafts: 1 });

    const [result] = await ingestCaptures({ householdId, userId }, [purchase('59,90')]);

    expect(result).toMatchObject({ status: 'created', notice: { amountCents: 5990 } });
    const box = await pending();
    expect(box).toHaveLength(1);
    expect(box[0]!.package).toBe(NUBANK);
    expect(box[0]!.parsed).toMatchObject({ amountCents: 5990, bank: { pluggyTransactionId: line.id, amountCents: 5990, date: '2026-12-08' } });
    expect(box[0]!.parsed).not.toHaveProperty('warning');
    const mark = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, dedupKey: `of:${line.id}` } });
    expect(mark.status).toBe('DISMISSED');
    expect(mark.parsed).toMatchObject({ mergedInto: box[0]!.id });
  }, 60_000);

  it('notification after, another value at the same place: one capture with the bank value and the warning', async () => {
    const { ingestCaptures } = await service();
    await runImport([buy(61.4)]);

    await ingestCaptures({ householdId, userId }, [purchase('59,90')]);

    const box = await pending();
    expect(box).toHaveLength(1);
    expect(box[0]!.suggestion).toMatchObject({ amount: 61.4, warning: 'BANK_VALUE_DIFFERS' });
  }, 60_000);

  it('notification after, of another card: no merge, two captures stay', async () => {
    const { ingestCaptures } = await service();
    await prisma.captureAccountRule.updateMany({ where: { householdId }, data: { accountId: other } });
    await runImport([buy(59.9)]);

    await ingestCaptures({ householdId, userId }, [purchase('59,90')]);

    expect(await pending()).toHaveLength(2);
  }, 60_000);

  it('the hidden mark is not listed among the dismissed, cannot be restored, and dismissing the merged capture brings nothing back', async () => {
    const { ingestCaptures, listCaptures, restoreCapture, dismissCapture } = await service();
    const line = buy(59.9);
    await runImport([line]);
    await ingestCaptures({ householdId, userId }, [purchase('59,90')]);
    const mark = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, dedupKey: `of:${line.id}` } });

    expect((await listCaptures(householdId, { status: 'DISMISSED', limit: 50 })).data).toEqual([]);
    await expect(restoreCapture(householdId, mark.id)).rejects.toMatchObject({ code: 'CAPTURE_MERGED' });

    const [kept] = await pending();
    await dismissCapture(householdId, kept!.id);
    expect((await listCaptures(householdId, { status: 'DISMISSED', limit: 50 })).data.map((c) => c.id)).toEqual([kept!.id]);
    expect(await runImport([line])).toMatchObject({ cardDrafts: 0, cardMerged: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('a notification already confirmed when the bank arrives: the line only gets the reference (P50 02), no capture', async () => {
    const { ingestCaptures, confirmCapture } = await service();
    await ingestCaptures({ householdId, userId }, [purchase('59,90')]);
    const [notification] = await pending();
    const confirmed = await confirmCapture({ householdId, userId }, notification!.id, {
      type: 'EXPENSE', accountId: card, categoryName: 'FOOD', amount: 59.9, description: 'Farmácia Exemplo', date: new Date(2026, 11, 8), paid: true,
    });
    const line = buy(59.9);

    expect(await runImport([line])).toMatchObject({ cardDrafts: 0, cardRefs: 1, cardMerged: 0 });
    expect(await prisma.transactionExternalRef.findMany({ where: { householdId }, select: { ref: true, transactionId: true } })).toEqual([
      { ref: `pluggy:${line.id}`, transactionId: confirmed.transaction.id },
    ]);
  }, 60_000);
});
