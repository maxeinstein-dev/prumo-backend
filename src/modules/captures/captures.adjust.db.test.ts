import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

import type { PluggyClient, PluggyTransaction } from '../open-finance/pluggy.client.js';

/**
 * P50 06, on a real PostgreSQL: a purchase Prumo already has (confirmed from a notification, or typed by hand) that the
 * bank shows in installments or with another value becomes an item "O banco mostra diferente" in the box; applying it goes
 * through the replan of P48 04 (installments) or the one update (amount), keeping the reference; "keep" closes it for good.
 * Invented stores, values and ids only.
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
const buy = (date: string, amount: number, description: string, extra: Partial<PluggyTransaction> = {}): PluggyTransaction => ({
  id: lineId(), accountId: PC, date, amount, description, type: 'DEBIT', status: 'POSTED', ...extra,
});
const firstOfTwo = (date = '2026-12-08') => buy(date, 120, 'Loja Exemplo', { installment: { number: 1, total: 2, billMonth: null }, card: { totalAmount: 240 } });
const clientOf = (lines: PluggyTransaction[]): PluggyClient => ({
  checkCredentials: async () => 'ok',
  getItem: async (id) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
  listAccounts: async () => [{ id: PC, itemId: ITEM, type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Cartão', marketingName: null, number: '0000', balance: 0, currencyCode: 'BRL' }],
  listInvestments: async () => [],
  listBills: async () => [],
  listCards: async () => [],
  listTransactions: async (accountId) => (accountId === PC ? lines : []),
});
const cents = (value: unknown) => Math.round(Number(value) * 100);

describe.skipIf(!adminUrl)('a purchase Prumo has that the bank shows otherwise (P50 06), on a real database', () => {
  const scratch = `prumo_test_bankadjust_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let householdId: string;
  let userId: string;
  let card: string;
  let bank: string;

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
      await prisma.account.create({
        data: { householdId, name: 'Cartão Teste', type: 'CREDIT', balance: 0, totalBalance: 0, availableBalance: 0, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000, closingDay: 3, dueDay: 10 },
      })
    ).id;
    bank = (await prisma.account.create({ data: { householdId, name: 'Conta Pagadora', type: 'CHECKING', balance: 5000, totalBalance: 5000, availableBalance: 5000 } })).id;
    await prisma.openFinanceLink.create({ data: { householdId, pluggyItemId: ITEM, pluggyAccountId: PC, accountId: card, importFrom: new Date('2026-12-01T00:00:00Z') } });
  }, 180_000);

  beforeEach(async () => {
    await prisma.transactionExternalRef.deleteMany({ where: { householdId } });
    await prisma.capturedNotification.deleteMany({ where: { householdId } });
    await prisma.transactionShare.deleteMany({ where: { householdId } });
    await prisma.transaction.deleteMany({ where: { householdId } });
    await prisma.account.update({ where: { id: card }, data: { balance: 0, totalBalance: 0, availableBalance: 0, availableLimit: 5000 } });
    await prisma.account.update({ where: { id: bank }, data: { balance: 5000, totalBalance: 5000, availableBalance: 5000 } });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const service = () => import('./captures.service.js');
  const adjust = () => import('./captures.adjust.js');
  const runImport = async (lines: PluggyTransaction[], now = NOW) => {
    const { importOpenFinance } = await import('../open-finance/open-finance.import.js');
    return importOpenFinance({ householdId, db: prisma as unknown as import('../open-finance/open-finance.import.js').ImportDb, client: clientOf(lines), now });
  };
  const pending = async () => (await (await service()).listCaptures(householdId, { status: 'PENDING', limit: 50 })).data;
  const cardState = async () => {
    const row = await prisma.account.findUniqueOrThrow({ where: { id: card } });
    return { balance: cents(row.balance), total: cents(row.totalBalance), available: cents(row.availableBalance), limit: cents(row.availableLimit) };
  };

  /** A purchase confirmed with one touch from the phone notice: a notification capture CONFIRMED with its transaction. */
  async function confirmedFromNotification(amount: number, date: string, key = 'aviso-inventado') {
    const capture = await prisma.capturedNotification.create({
      data: {
        householdId,
        userId,
        package: 'com.banco.exemplo',
        title: 'Compra aprovada',
        text: `Compra de R$ ${amount} em Loja Exemplo`,
        postedAt: new Date(`${date}T18:00:00Z`),
        dedupKey: key,
        status: 'PENDING',
        parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: Math.round(amount * 100), amount, merchant: 'Loja Exemplo', accountId: card },
      },
    });
    const { confirmCapture } = await service();
    const confirmed = await confirmCapture({ householdId, userId }, capture.id, {
      type: 'EXPENSE', accountId: card, categoryName: 'SHOPPING', amount, description: 'Loja Exemplo', date: new Date(`${date}T12:00:00`), paid: true,
    } as never);
    return { captureId: capture.id, transactionId: confirmed.transaction.id };
  }

  it('in cash in Prumo, 2x in the bank: applying keeps the row as installment 1 of 2, creates installment 2, the card does not move', async () => {
    const origin = await confirmedFromNotification(240, '2026-12-08');
    const before = await cardState();
    const line = firstOfTwo();
    expect(await runImport([line])).toMatchObject({ cardAdjusts: 1, cardDrafts: 0 });
    const [item] = await pending();
    expect(item!.parsed).toMatchObject({ adjust: { transactionId: origin.transactionId, kind: 'INSTALLMENTS', installments: 2 } });

    const { applyCaptureAdjust } = await adjust();
    const result = await applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'apply' });
    expect(result.capture).toEqual({ id: item!.id, status: 'CONFIRMED', transactionId: origin.transactionId });

    const rows = await prisma.transaction.findMany({ where: { householdId, accountId: card }, orderBy: { date: 'asc' } });
    expect(rows.map((r) => [r.installmentNumber, r.totalInstallments, cents(r.amount)])).toEqual([
      [1, 2, 12000],
      [2, 2, 12000],
    ]);
    // the sum of the installments is the purchase (the replan of P48 04, never only the plan fields)
    expect(rows.reduce((sum, r) => sum + cents(r.amount), 0)).toBe(24000);
    expect(rows[0]!.id).toBe(origin.transactionId);
    expect(rows[1]!.installmentId).toBe(rows[0]!.installmentId);
    expect(rows[1]!.date.toISOString().slice(0, 10)).toBe('2027-01-08');
    // the capture of the notification stays tied to installment 1; the bank line is referenced to it
    expect(await prisma.capturedNotification.findUniqueOrThrow({ where: { id: origin.captureId } })).toMatchObject({ status: 'CONFIRMED', transactionId: origin.transactionId });
    expect(await prisma.transactionExternalRef.findMany({ where: { householdId, ref: `pluggy:${line.id}` }, select: { transactionId: true } })).toEqual([{ transactionId: origin.transactionId }]);
    expect(await cardState()).toEqual(before);

    // The next run: nothing new in the box, installment 2 of the bank is recognised
    const second = buy('2027-01-08', 120, 'Loja Exemplo', { installment: { number: 2, total: 2, billMonth: null } });
    expect(await runImport([line, second])).toMatchObject({ cardAdjusts: 0, cardDrafts: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('P50 14: 57,99 in Prumo, 2x of 29,00 in the bank: applying gives two installments of 29,00 (58,00); the next run recognises installment 2', async () => {
    const origin = await confirmedFromNotification(57.99, '2026-12-08', 'aviso-inventado-14');
    const before = await cardState();
    const line = buy('2026-12-08', 29, 'Loja Exemplo', { installment: { number: 1, total: 2, billMonth: '2027-01' }, card: { totalAmount: 58 } });
    expect(await runImport([line])).toMatchObject({ cardAdjusts: 1, cardDrafts: 0 });
    const [item] = await pending();
    expect(item!.parsed).toMatchObject({ adjust: { transactionId: origin.transactionId, kind: 'INSTALLMENTS', installments: 2, installmentAmountCents: 2900 } });

    const { applyCaptureAdjust } = await adjust();
    await applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'apply' });

    const rows = await prisma.transaction.findMany({ where: { householdId, accountId: card }, orderBy: { date: 'asc' } });
    expect(rows.map((r) => [r.installmentNumber, r.totalInstallments, cents(r.amount), r.description])).toEqual([
      [1, 2, 2900, 'Loja Exemplo'],
      [2, 2, 2900, 'Loja Exemplo'],
    ]);
    expect(rows[0]!.id).toBe(origin.transactionId);
    expect((await cardState()).balance - before.balance).toBe(1);

    const second = buy('2027-01-08', 29, 'Loja Exemplo', { installment: { number: 2, total: 2, billMonth: null } });
    expect(await runImport([line, second])).toMatchObject({ cardAdjusts: 0, cardDrafts: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('"keep" changes nothing in the purchase, closes the item and the next run does not bring it back', async () => {
    const origin = await confirmedFromNotification(240, '2026-12-08');
    const line = firstOfTwo();
    await runImport([line]);
    const [item] = await pending();

    const { applyCaptureAdjust } = await adjust();
    const result = await applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'keep' });
    expect(result.capture).toMatchObject({ id: item!.id, status: 'DISMISSED' });

    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: origin.transactionId } });
    expect([cents(row.amount), row.installmentNumber, row.totalInstallments]).toEqual([24000, null, null]);
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(1);
    expect(await prisma.transactionExternalRef.count({ where: { householdId, ref: `pluggy:${line.id}`, transactionId: origin.transactionId } })).toBe(1);

    expect(await runImport([line])).toMatchObject({ cardAdjusts: 0, cardDrafts: 0, cardRefs: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('another value at the same store on the same day: applying uses the bank value (53,70), through the one update', async () => {
    const origin = await confirmedFromNotification(50, '2026-12-08');
    const line = buy('2026-12-08', 53.7, 'LOJA EXEMPLO');
    expect(await runImport([line])).toMatchObject({ cardAdjusts: 1 });
    const [item] = await pending();
    expect(item!.parsed).toMatchObject({ adjust: { transactionId: origin.transactionId, kind: 'AMOUNT', bankAmountCents: 5370 } });

    const before = await cardState();
    expect(Math.abs(before.balance)).toBe(5000);
    const { applyCaptureAdjust } = await adjust();
    await applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'apply' });

    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id: origin.transactionId } })).amount)).toBe(5370);
    // the card debt follows the new value (the one update moves the balance)
    expect((await cardState()).balance).toBe(Math.sign(before.balance) * 5370);
    expect(await prisma.transactionExternalRef.count({ where: { householdId, ref: `pluggy:${line.id}` } })).toBe(1);
    expect(await runImport([line])).toMatchObject({ cardAdjusts: 0, cardDrafts: 0, cardRefs: 0 });
  }, 60_000);

  it('the item is never confirmed as a new purchase nor linked ("É a mesma"): only apply or keep', async () => {
    await confirmedFromNotification(50, '2026-12-08');
    await runImport([buy('2026-12-08', 53.7, 'Loja Exemplo')]);
    const [item] = await pending();
    const { confirmCapture } = await service();
    await expect(
      confirmCapture({ householdId, userId }, item!.id, { type: 'EXPENSE', accountId: card, categoryName: 'SHOPPING', amount: 53.7, description: 'Loja Exemplo', date: new Date('2026-12-08T12:00:00'), paid: true } as never),
    ).rejects.toMatchObject({ code: 'CAPTURE_IS_ADJUST' });
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(1);
  }, 60_000);

  it('a new value is refused for a purchase split with a person (the item only offers "keep")', async () => {
    const origin = await confirmedFromNotification(50, '2026-12-08');
    const person = await prisma.person.create({ data: { householdId, name: 'Pessoa Inventada' } });
    await prisma.transactionShare.create({ data: { householdId, transactionId: origin.transactionId, personId: person.id, direction: 'THEY_OWE_ME', amount: 25, source: 'manual' } as never });
    await runImport([buy('2026-12-08', 53.7, 'Loja Exemplo')]);
    const [item] = await pending();
    expect(item!.parsed).toMatchObject({ adjust: { kind: 'AMOUNT', blocked: 'split' } });

    const { applyCaptureAdjust } = await adjust();
    await expect(applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'apply' })).rejects.toMatchObject({ code: 'CAPTURE_ADJUST_BLOCKED', params: { block: 'split' } });
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id: origin.transactionId } })).amount)).toBe(5000);
    await applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'keep' });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('a paid invoice that would change: the refusal of P48 06 passes with its code; confirmed, it is written', async () => {
    // 10/10/2026 (invoice of November, paid in full); the import reads from the start of October
    const october = new Date('2026-11-15T15:00:00.000Z');
    const origin = await confirmedFromNotification(240, '2026-10-10', 'aviso-de-outubro');
    const invoice = await import('../transactions/credit-card-invoice.service.js');
    await invoice.payCreditCardInvoice({ accountId: card, householdId, sourceAccountId: bank, month: '2026-11', amount: 240, paymentDate: new Date('2026-11-08T12:00:00') } as never);
    await runImport([firstOfTwo('2026-10-10')], october);
    const [item] = await pending();
    expect(item!.parsed).toMatchObject({ adjust: { kind: 'INSTALLMENTS', installments: 2 } });

    const { applyCaptureAdjust } = await adjust();
    await expect(applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'apply' })).rejects.toMatchObject({
      code: 'INSTALLMENT_PLAN_PAID_INVOICE',
      params: { month: '2026-11', count: 1 },
    });
    expect((await pending()).map((c) => c.id)).toEqual([item!.id]);

    await applyCaptureAdjust({ householdId, userId }, item!.id, { action: 'apply', acknowledgePaidInvoices: true });
    expect(await prisma.transaction.count({ where: { householdId, accountId: card, installmentId: { not: null } } })).toBe(2);
    expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id: item!.id } })).status).toBe('CONFIRMED');
    expect(origin.transactionId).toBeTruthy();
  }, 60_000);
});
