import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

import type { PluggyClient, PluggyTransaction } from '../open-finance/pluggy.client.js';

/**
 * P50 05, on a real PostgreSQL: on the bank account, the notification (or the Mercado Pago e-mail) and the bank line
 * (Pluggy) of the same Pix are ONE capture, in both orders of arrival. Invented names, values and ids only.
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
const PM = 'bbbbbbbb-0000-4000-8000-0000000000d1';
const PO = 'bbbbbbbb-0000-4000-8000-0000000000d2';
const MP = 'com.mercadopago.wallet';
const GM = 'com.google.android.gm';
const NOW = new Date('2026-12-10T15:00:00.000Z');

let seq = 0;
const lineId = () => `ffffffff-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const move = (accountId: string, amount: number, description: string): PluggyTransaction => ({
  id: lineId(), accountId, date: '2026-12-08', amount, description, type: amount < 0 ? 'DEBIT' : 'CREDIT', status: 'POSTED',
});
const bankAccount = (id: string) => ({ id, itemId: ITEM, type: 'BANK' as const, subtype: 'CHECKING_ACCOUNT', name: 'Conta', marketingName: null, number: '0000', balance: 0, currencyCode: 'BRL' });
const clientOf = (lines: PluggyTransaction[]): PluggyClient => ({
  checkCredentials: async () => 'ok',
  getItem: async (id) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
  listAccounts: async () => [bankAccount(PM), bankAccount(PO)],
  listInvestments: async () => [],
  listBills: async () => [],
  listCards: async () => [],
  listTransactions: async (accountId) => lines.filter((l) => l.accountId === accountId),
});
const at = (minute: number) => `2026-12-08T13:${String(minute).padStart(2, '0')}:00.000Z`;
/** The Mercado Pago app notification of a Pix sent (10:05 in Brasília on 08/12). */
const appSent = (value: string, minute = 5) => ({ package: MP, title: 'Seu Pix foi enviado', text: `O Pix de R$ ${value} foi feito para FULANO INVENTADO, CPF: ***.000.000-**.`, postedAt: at(minute) });
/** The Mercado Pago e-mail of the same Pix sent. */
const emailSent = (value: string, minute = 5) => ({
  package: GM,
  title: 'Mercado Pago',
  text: `Seu Pix foi enviado\nSeu Pix de R$ ${value} foi enviado\nTerça-feira, 8 de dezembro de 2026, às 10:05:00.\nFULANO INVENTADO\nMercado Pago`,
  postedAt: at(minute),
});
const appReceived = (value: string, minute = 5) => ({ package: MP, title: `Você recebeu R$ ${value}`, text: 'O valor que Fulana Inventada te transferiu via Pix já está rendendo.', postedAt: at(minute) });

describe.skipIf(!adminUrl)('notification and bank line of the same Pix of the account: one capture (P50 05), on a real database', () => {
  const scratch = `prumo_test_accountmerge_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let householdId: string;
  let userId: string;
  let wallet: string;
  let otherBank: string;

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
    const newAccount = async (name: string) =>
      (await prisma.account.create({ data: { householdId, name, type: 'CHECKING', balance: 0, totalBalance: 0, availableBalance: 0 } })).id;
    wallet = await newAccount('Carteira Teste');
    otherBank = await newAccount('Banco Teste');
    const importFrom = new Date('2026-12-01T00:00:00Z');
    await prisma.openFinanceLink.create({ data: { householdId, pluggyItemId: ITEM, pluggyAccountId: PM, accountId: wallet, importFrom } });
    await prisma.openFinanceLink.create({ data: { householdId, pluggyItemId: ITEM, pluggyAccountId: PO, accountId: otherBank, importFrom } });
    // The Mercado Pago rule: its app (sent and received) and its e-mail are the same account.
    await prisma.captureAccountRule.create({ data: { householdId, package: MP, kind: 'PIX_OUT', accountId: wallet } });
  }, 180_000);

  beforeEach(async () => {
    await prisma.transactionExternalRef.deleteMany({ where: { householdId } });
    await prisma.capturedNotification.deleteMany({ where: { householdId } });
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
  const confirmPix = async (id: string, amount: number) =>
    (await service()).confirmCapture({ householdId, userId }, id, {
      type: 'EXPENSE', accountId: wallet, categoryName: 'FOOD', amount, description: 'Pix (editado)', date: new Date(2026, 11, 8), paid: true,
    });

  it('Pluggy after: the Pix notification waiting in the box takes the bank data; confirming references the line; nothing comes back', async () => {
    const { ingestCaptures } = await service();
    await ingestCaptures({ householdId, userId }, [appSent('45.00')]);
    const line = move(PM, -45, 'Pix enviado Fulano Inventado');

    expect(await runImport([line])).toMatchObject({ drafts: 0, accountMerged: 1 });

    const box = await pending();
    expect(box).toHaveLength(1);
    expect(box[0]!.package).toBe(MP);
    expect(box[0]!.parsed).toMatchObject({ amountCents: 4500, bank: { pluggyTransactionId: line.id, amountCents: 4500, date: '2026-12-08' } });
    const confirmed = await confirmPix(box[0]!.id, 45);
    expect(await prisma.transactionExternalRef.findMany({ where: { householdId }, select: { ref: true, transactionId: true } })).toEqual([
      { ref: `pluggy:${line.id}`, transactionId: confirmed.transaction.id },
    ]);

    expect(await runImport([line])).toMatchObject({ drafts: 0, refs: 0, accountMerged: 0 });
    expect(await pending()).toEqual([]);
  }, 60_000);

  it('notification after: the Pix draft of the bank is absorbed, for a Pix sent and a Pix received', async () => {
    const { ingestCaptures } = await service();
    const sent = move(PM, -45, 'Pix enviado Fulano Inventado');
    const received = move(PM, 120, 'Pix recebido Fulana Inventada');
    expect(await runImport([sent, received])).toMatchObject({ drafts: 2 });

    await ingestCaptures({ householdId, userId }, [appSent('45.00'), appReceived('120,00', 7)]);

    const box = await pending();
    expect(box.map((c) => c.package).sort()).toEqual([MP, MP]);
    const byKind = Object.fromEntries(box.map((c) => [(c.parsed as { kind: string }).kind, c]));
    expect(byKind.PIX_OUT!.parsed).toMatchObject({ bank: { pluggyTransactionId: sent.id, amountCents: 4500 } });
    expect(byKind.PIX_IN!.parsed).toMatchObject({ bank: { pluggyTransactionId: received.id, amountCents: 12000 } });
    for (const line of [sent, received]) {
      const mark = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, dedupKey: `of:${line.id}` } });
      expect(mark.status).toBe('DISMISSED');
    }
  }, 60_000);

  it('the e-mail, the app notification and the bank line of the same Pix: one pending capture that keeps the bank data', async () => {
    const { ingestCaptures } = await service();
    const line = move(PM, -45, 'Pix enviado Fulano Inventado');
    await runImport([line]);

    await ingestCaptures({ householdId, userId }, [emailSent('45,00', 5)]);
    await ingestCaptures({ householdId, userId }, [appSent('45.00', 7)]);

    const box = await pending();
    expect(box).toHaveLength(1);
    expect(box[0]!.parsed).toMatchObject({ bank: { pluggyTransactionId: line.id } });
    await confirmPix(box[0]!.id, 45);
    expect(await prisma.transactionExternalRef.count({ where: { householdId, ref: `pluggy:${line.id}` } })).toBe(1);
  }, 60_000);

  it('two Pix of the same value on the same day stay two', async () => {
    const { ingestCaptures } = await service();
    await runImport([move(PM, -45, 'Pix enviado Fulano Inventado'), move(PM, -45, 'Pix enviado Fulano Inventado')]);

    await ingestCaptures({ householdId, userId }, [appSent('45.00')]);

    expect(await pending()).toHaveLength(2);
  }, 60_000);

  it('a move between own accounts stays a transfer pair: the notification that arrives later does not absorb a side', async () => {
    const { ingestCaptures } = await service();
    expect(await runImport([move(PM, -300, 'Pix enviado Titular'), move(PO, 300, 'Transferência recebida Titular')])).toMatchObject({ transferDrafts: 1 });

    await ingestCaptures({ householdId, userId }, [appSent('300.00')]);

    const box = await pending();
    expect(box).toHaveLength(3);
    expect(box.filter((c) => (c.parsed as { pairKey?: string }).pairKey)).toHaveLength(2);
    expect(box.find((c) => c.package === MP)!.parsed).not.toHaveProperty('bank');
  }, 60_000);
});
