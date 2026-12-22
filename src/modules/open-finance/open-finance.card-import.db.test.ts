import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

import type { PluggyClient, PluggyTransaction } from './pluggy.client.js';

/**
 * P50 02, on a real PostgreSQL: a card purchase only the bank saw becomes a capture; confirming it writes the expense on
 * the card with `notif:of:<id>` AND the reference `pluggy:<id>`, so the next run does not offer it again. Invented data.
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
const LINE = 'eeeeeeee-0000-4000-8000-000000000001';
const NOW = new Date('2026-12-10T15:00:00.000Z');

const line: PluggyTransaction = { id: LINE, accountId: PC, date: '2026-12-08', amount: 84.9, description: 'Padaria Exemplo', type: 'DEBIT', status: 'POSTED' };
const client: PluggyClient = {
  checkCredentials: async () => 'ok',
  getItem: async (id) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
  listAccounts: async () => [{ id: PC, itemId: ITEM, type: 'CREDIT', subtype: 'CREDIT_CARD', name: 'Cartão', marketingName: null, number: '0000', balance: 0, currencyCode: 'BRL' }],
  listInvestments: async () => [],
  listBills: async () => [],
  listCards: async () => [],
  listTransactions: async (accountId) => (accountId === PC ? [line] : []),
};

describe.skipIf(!adminUrl)('card purchase from Open Finance becomes a capture and is confirmed once (P50 02), on a real database', () => {
  const scratch = `prumo_test_ofcard_${Date.now()}`;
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

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('import -> capture; confirm -> expense on the card with notif:of:<id> and pluggy:<id>; the next run offers nothing', async () => {
    const { importOpenFinance } = await import('./open-finance.import.js');
    const { confirmCapture } = await import('../captures/captures.service.js');
    const db = prisma as unknown as import('./open-finance.import.js').ImportDb;

    const first = await importOpenFinance({ householdId, db, client, now: NOW });
    expect(first).toMatchObject({ cardDrafts: 1, cardRefs: 0 });
    const capture = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, package: 'open-finance' } });
    expect(capture).toMatchObject({ status: 'PENDING', dedupKey: `of:${LINE}` });

    const confirmed = await confirmCapture({ householdId, userId }, capture.id, {
      type: 'EXPENSE',
      accountId: card,
      categoryName: 'FOOD',
      amount: 84.9,
      description: 'Padaria Exemplo',
      date: new Date(2026, 11, 8),
      paid: true,
    });

    const tx = await prisma.transaction.findUniqueOrThrow({ where: { id: confirmed.transaction.id } });
    expect(tx).toMatchObject({ accountId: card, type: 'EXPENSE', sourceRef: `notif:of:${LINE}` });
    expect(Number(tx.amount)).toBe(84.9);
    const refs = await prisma.transactionExternalRef.findMany({ where: { householdId }, select: { ref: true, transactionId: true } });
    expect(refs).toEqual([{ ref: `pluggy:${LINE}`, transactionId: tx.id }]);

    const again = await importOpenFinance({ householdId, db, client, now: NOW });
    expect(again).toMatchObject({ cardDrafts: 0, cardRefs: 0, refs: 0, drafts: 0 });
    expect(await prisma.capturedNotification.count({ where: { householdId } })).toBe(1);
    expect(await prisma.transaction.count({ where: { householdId } })).toBe(1);
  }, 60_000);

  it('P50 03: installment 1 of 3 -> one capture in 3x; confirm -> the whole series, one per invoice; the OFX of the next invoice adopts installment 2', async () => {
    const { importOpenFinance } = await import('./open-finance.import.js');
    const { confirmCapture } = await import('../captures/captures.service.js');
    const { buildCardOfxPreview } = await import('../transactions/card-ofx-import.service.js');
    const db = prisma as unknown as import('./open-finance.import.js').ImportDb;
    const L1 = 'eeeeeeee-0000-4000-8000-000000000031';
    const part = (id: string, number: number, date: string): PluggyTransaction => ({
      id, accountId: PC, date, amount: 100, description: 'Loja Exemplo', type: 'DEBIT', status: 'POSTED',
      installment: { number, total: 3, billMonth: `2027-0${number}` }, card: { totalAmount: 300 },
    });
    const lines = [part(L1, 1, '2026-12-08'), part('eeeeeeee-0000-4000-8000-000000000032', 2, '2026-12-08'), part('eeeeeeee-0000-4000-8000-000000000033', 3, '2026-12-08')];
    const series: PluggyClient = { ...client, listTransactions: async (accountId) => (accountId === PC ? lines : []) };

    const first = await importOpenFinance({ householdId, db, client: series, now: NOW });
    expect(first).toMatchObject({ cardDrafts: 1 });
    const capture = await prisma.capturedNotification.findFirstOrThrow({ where: { householdId, dedupKey: `of:${L1}` } });
    expect(capture.parsed).toMatchObject({ amountCents: 30000, installments: 3, installmentAmountCents: 10000 });

    const confirmed = await confirmCapture({ householdId, userId }, capture.id, {
      type: 'EXPENSE', accountId: card, categoryName: 'SHOPPING', amount: 300, description: 'Loja Exemplo', date: new Date(2026, 11, 8), paid: true, installments: 3,
    });
    expect(confirmed.installmentIds).toHaveLength(2);

    const rows = await prisma.transaction.findMany({ where: { householdId, installmentId: `notif:of:${L1}` }, orderBy: { installmentNumber: 'asc' } });
    expect(rows.map((r) => [r.installmentNumber, Number(r.amount), r.sourceRef, r.date.toISOString().slice(0, 10)])).toEqual([
      [1, 100, `notif:of:${L1}`, '2026-12-08'],
      [2, 100, `notif:of:${L1}:f1`, '2027-01-08'],
      [3, 100, `notif:of:${L1}:f2`, '2027-02-08'],
    ]);
    const refs = await prisma.transactionExternalRef.findMany({ where: { householdId, ref: { startsWith: 'pluggy:eeeeeeee-0000-4000-8000-00000000003' } }, select: { ref: true, transactionId: true } });
    expect(refs).toEqual([{ ref: `pluggy:${L1}`, transactionId: rows[0]!.id }]);

    // The next run: no capture for any installment (installment 1 is referenced; 2 and 3 never become captures).
    const again = await importOpenFinance({ householdId, db, client: series, now: NOW });
    expect(again).toMatchObject({ cardDrafts: 0 });
    expect(await prisma.capturedNotification.count({ where: { householdId, status: 'PENDING' } })).toBe(0);

    // The OFX of the invoice of February (02/01 to 01/02) lists installment 2: it adopts the captured future.
    const ofx = Buffer.from([
      'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'CHARSET:1252', '<OFX>', '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>', '<BANKTRANLIST>',
      '<DTSTART>20270102000000[-3:BRT]</DTSTART>', '<DTEND>20270201000000[-3:BRT]</DTEND>',
      '<STMTTRN>', '<TRNTYPE>DEBIT</TRNTYPE>', '<DTPOSTED>20270108000000[-3:BRT]</DTPOSTED>', '<TRNAMT>-100.00</TRNAMT>', '<FITID>fit-p2</FITID>', '<MEMO>Loja Exemplo - Parcela 2/3</MEMO>', '</STMTTRN>',
      '</BANKTRANLIST>', '</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>', '</OFX>',
    ].join('\n'), 'utf8');
    const preview = await buildCardOfxPreview({ account: { id: card, name: 'Cartão Teste', type: 'CREDIT' as never, householdId, closingDay: 2, dueDay: 9 }, buffer: ofx });
    expect(preview.proposals.map((p) => p.kind)).toEqual(['consume-future']);
    expect(preview.proposals[0]!.target).toMatchObject({ transactionId: rows[1]!.id });
  }, 60_000);

  it('P50 15: a PENDING purchase -> a capture; another id -> the same capture on the new line; confirm, another id again -> only the reference', async () => {
    const { importOpenFinance } = await import('./open-finance.import.js');
    const { confirmCapture } = await import('../captures/captures.service.js');
    const db = prisma as unknown as import('./open-finance.import.js').ImportDb;
    const id = (n: number) => `eeeeeeee-0000-4000-8000-00000000005${n}`;
    const run = (n: number, status: string) =>
      importOpenFinance({
        householdId, db, now: NOW,
        client: { ...client, listTransactions: async (accountId) => (accountId === PC ? [{ id: id(n), accountId: PC, date: '2026-12-09', amount: 61.35, description: 'Papelaria Exemplo', type: 'DEBIT', status }] : []) },
      });
    const mine = () => prisma.capturedNotification.findMany({ where: { householdId, text: 'Papelaria Exemplo' } });

    expect(await run(1, 'PENDING')).toMatchObject({ cardDrafts: 1, cardPending: 1, cardPosted: 0 });
    const [first] = await mine();
    expect(await run(2, 'PENDING')).toMatchObject({ cardDrafts: 0 });
    expect(await mine()).toMatchObject([{ id: first!.id, dedupKey: `of:${id(2)}`, status: 'PENDING', parsed: { pluggyTransactionId: id(2) } }]);

    const confirmed = await confirmCapture({ householdId, userId }, first!.id, {
      type: 'EXPENSE', accountId: card, categoryName: 'SHOPPING', amount: 61.35, description: 'Papelaria Exemplo', date: new Date(2026, 11, 9), paid: true,
    });
    expect(await run(3, 'POSTED')).toMatchObject({ cardDrafts: 0, cardRefs: 1, cardPosted: 1 });
    expect(await run(3, 'POSTED')).toMatchObject({ cardDrafts: 0, cardRefs: 0 });
    const refs = await prisma.transactionExternalRef.findMany({ where: { householdId, transactionId: confirmed.transaction.id }, select: { ref: true } });
    expect(refs.map((r) => r.ref).sort()).toEqual([`pluggy:${id(2)}`, `pluggy:${id(3)}`]);
    expect(await mine()).toHaveLength(1);
    expect(await prisma.transaction.count({ where: { householdId, description: 'Papelaria Exemplo' } })).toBe(1);
  }, 60_000);
});
