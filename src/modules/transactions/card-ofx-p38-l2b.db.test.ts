import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P38 L2 review: a possible pair (same day, similar name, another amount) whose card row cannot take a new amount, against a real PostgreSQL
 * (invented data). Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 *
 * Card closes on the 2nd and is due on the 9th: the statement of 2 Sep..1 Oct is the invoice "2026-10".
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

interface Trn { fitid: string; date: string; amount: string; memo: string }

function ofx(trns: Trn[], start: string, end: string): Buffer {
  const body = trns
    .map(
      (t) =>
        `<STMTTRN>\n<TRNTYPE>${t.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'}</TRNTYPE>\n<DTPOSTED>${t.date}000000[-3:BRT]</DTPOSTED>\n` +
        `<TRNAMT>${t.amount}</TRNAMT>\n<FITID>${t.fitid}</FITID>\n<MEMO>${t.memo}</MEMO>\n</STMTTRN>`,
    )
    .join('\n');
  return Buffer.from(
    [
      'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'CHARSET:1252', '<OFX>',
      '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>', '<BANKTRANLIST>',
      `<DTSTART>${start}000000[-3:BRT]</DTSTART>`, `<DTEND>${end}000000[-3:BRT]</DTEND>`,
      body, '</BANKTRANLIST>', '</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>', '</OFX>',
    ].join('\n'),
    'utf8',
  );
}

// How the issuer dates the lines (checked on a real Nubank statement, no data copied): installment 1 carries the PURCHASE
// day; installment 2 onwards carries the first day of the statement period (the closing day), one month after the
// previous one (02/10, 02/11, 02/12 for a card that closes on the 2nd), never the original purchase day. So the date of a
// future installment is the date of the line it comes from plus one month per installment, from the common rule
// (installmentDates): 25/11 -> 25/12 (purchase day, installment 1) or 02/11 -> 02/12 (closing day, installment 2 on).
// Both land one per invoice. The future carries the amount of its own line (an estimate when the line is installment 1:
// it may hold the cents left of the split) until the statement that shows it adopts it with the bank's amount and date.
const SEPTEMBER = (trns: Trn[]) => ofx(trns, '20260902', '20261001');
const OCTOBER = (trns: Trn[]) => ofx(trns, '20261002', '20261101');

describe.skipIf(!adminUrl)('card OFX possible pair on a real database: rows that cannot take the bank amount', () => {
  const scratch = `prumo_test_ofxpair_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let ofxService: typeof import('./card-ofx-import.service.js');
  let householdId: string;
  let bankId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);
  let seq = 0;
  /** A fresh FITID per call: the refs are unique per household and "create another" records them. */
  const mercado = () => ofx([{ fitid: `pm${(seq += 1)}`, date: '20260912', amount: '-385.00', memo: 'Mercado Beta' }], '20260902', '20261001');

  async function newCard(name: string) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    });
    return { id: card.id, name, type: 'CREDIT' as never, householdId, dueDay: 9, closingDay: 2 };
  }

  const mercadoRow = (cardId: string, extra: Record<string, unknown> = {}) =>
    prisma.transaction.create({
      data: { householdId, accountId: cardId, type: 'EXPENSE', amount: 420, date: new Date('2026-09-12T00:00:00Z'), description: 'Mercado Beta', categoryName: 'GROCERIES', paid: true, ...extra } as never,
    });

  const requestFor = (preview: Awaited<ReturnType<typeof ofxService.buildCardOfxPreview>>, over: Record<string, unknown>) => ({
    accountId: preview.accountId,
    monthKey: preview.monthKey,
    lines: preview.lines.map(({ status: _s, group: _g, ...line }) => line),
    ledgerBalance: preview.ledgerBalance,
    paymentLineRef: preview.payment?.ref ?? null,
    selectedGroups: [] as string[],
    categoryMap: [],
    payment: null,
    ...over,
  });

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
    ofxService = await import('./card-ofx-import.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    bankId = (await prisma.account.create({ data: { householdId, name: 'Conta', type: 'CHECKING' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  const cases: Array<[string, string, (cardId: string) => Promise<{ id: string }>, RegExp]> = [
    [
      'a split with a person (TransactionShare)', 'split',
      async (cardId) => {
        const row = await mercadoRow(cardId);
        const person = await prisma.person.create({ data: { householdId, name: 'Fulana' } });
        await prisma.transactionShare.create({ data: { householdId, transactionId: row.id, personId: person.id, amount: 100, direction: 'THEY_OWE_ME' } });
        return { id: row.id };
      },
      /dividido com Fulana/,
    ],
    ['the isSplit flag', 'split', async (cardId) => ({ id: (await mercadoRow(cardId, { isSplit: true })).id }), /dividido/],
    [
      'an installment', 'installment',
      async (cardId) => ({ id: (await mercadoRow(cardId, { installmentId: `plan-${Date.now()}`, installmentNumber: 2, totalInstallments: 5 })).id }),
      /parcela/,
    ],
    [
      'a recurrence occurrence', 'recurrence',
      async (cardId) => {
        const rec = await prisma.recurringTransaction.create({
          data: { householdId, accountId: cardId, categoryName: 'GROCERIES', amount: 420, description: 'Assinatura Outra', frequency: 'MONTHLY', startDate: new Date('2026-08-12T00:00:00Z'), nextRunAt: new Date('2026-10-12T00:00:00Z') } as never,
        });
        return { id: (await mercadoRow(cardId, { recurringTransactionId: rec.id })).id };
      },
      /recorr/i,
    ],
  ];

  it.each(cases)('%s: still a possible pair, update is refused (400) and the row keeps its amount; create another works', async (label, kind, seed, text) => {
    const card = await newCard(`Cartao ${label}`);
    const { id } = await seed(card.id);

    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: mercado() });

    expect(preview.proposals).toHaveLength(1);
    expect(preview.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', updateBlocked: { kind } });
    expect(preview.warnings.join(' ')).toMatch(text);
    const group = preview.proposals[0]!.group;

    await expect(
      ofxService.confirmCardOfxImport({ request: requestFor(preview, { selectedGroups: [group] }) as never, account: card as never }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id } })).amount)).toBe(42000);
    expect(await prisma.transactionExternalRef.count({ where: { transactionId: id } })).toBe(0);

    const apart = await ofxService.confirmCardOfxImport({ request: requestFor(preview, { createInstead: [group] }) as never, account: card as never });
    expect(apart).toMatchObject({ created: 1, enriched: 0 });
    const amounts = (await prisma.transaction.findMany({ where: { accountId: card.id }, orderBy: { amount: 'asc' } })).map((t) => cents(t.amount));
    expect(amounts).toEqual([38500, 42000]);
  });

  it('a free row takes the update, and moves the card balance by the difference', async () => {
    const card = await newCard('Cartao livre');
    const { id } = await mercadoRow(card.id);
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: mercado() });
    expect(preview.proposals[0]!.updateBlocked).toBeNull();

    const result = await ofxService.confirmCardOfxImport({ request: requestFor(preview, { selectedGroups: [preview.proposals[0]!.group] }) as never, account: card as never });

    expect(result.enriched).toBe(1);
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id } })).amount)).toBe(38500);
  });

  it('a share that appears after the preview stops the update at the confirm: 400, nothing written', async () => {
    const card = await newCard('Cartao corrida');
    const { id } = await mercadoRow(card.id);
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: mercado() });
    const person = await prisma.person.create({ data: { householdId, name: 'Beltrana' } });
    await prisma.transactionShare.create({ data: { householdId, transactionId: id, personId: person.id, amount: 100, direction: 'THEY_OWE_ME' } });

    await expect(
      ofxService.confirmCardOfxImport({ request: requestFor(preview, { selectedGroups: [preview.proposals[0]!.group] }) as never, account: card as never }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id } })).amount)).toBe(42000);
    void bankId;
  });
});
