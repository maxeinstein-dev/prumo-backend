import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P31 L3: installments the card OFX import creates for a purchase the bank has not shown yet, against a real PostgreSQL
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

describe.skipIf(!adminUrl)('card OFX installments on a real database', () => {
  const scratch = `prumo_test_ofxinst_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let ofxService: typeof import('./card-ofx-import.service.js');
  let householdId: string;

  const cents = (value: unknown) => Math.round(Number(value) * 100);
  const day = (d: Date) => d.toISOString().slice(0, 10);

  async function newCard(name: string) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    });
    return { id: card.id, name, type: 'CREDIT' as never, householdId, dueDay: 9, closingDay: 2 };
  }

  async function importStatement(card: Awaited<ReturnType<typeof newCard>>, buffer: Buffer) {
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });
    const request = {
      accountId: preview.accountId,
      monthKey: preview.monthKey,
      lines: preview.lines.map(({ status: _s, group: _g, ...line }) => line),
      ledgerBalance: preview.ledgerBalance,
      paymentLineRef: preview.payment?.ref ?? null,
      selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group),
      categoryMap: preview.categoryMap.map((entry) => ({ key: entry.key, type: entry.type, target: { kind: 'default' as const } })),
      payment: { apply: true },
    };
    const result = await ofxService.confirmCardOfxImport({ request: request as never, account: card as never });
    return { preview, result };
  }

  async function planOf(cardId: string) {
    const rows = await prisma.transaction.findMany({ where: { accountId: cardId, installmentNumber: { not: null } }, orderBy: { installmentNumber: 'asc' } });
    return rows.map((r) => ({ n: r.installmentNumber, of: r.totalInstallments, cents: cents(r.amount), date: day(r.date), ref: r.sourceRef, desc: r.description }));
  }

  async function cardState(cardId: string) {
    const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
    return { balance: cents(card.balance), limit: cents(card.availableLimit) };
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
    ofxService = await import('./card-ofx-import.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('"Loja de Moveis - Parcela 1/3" is installment 1 of 3 and brings installments 2 and 3, dated one month apart', async () => {
    const card = await newCard('Cartao Moveis');
    const { preview, result } = await importStatement(card, SEPTEMBER([{ fitid: 'fit-m1', date: '20260915', amount: '-33.34', memo: 'Loja de Moveis - Parcela 1/3' }]));
    expect(preview.lines.find((l) => l.fitid === 'fit-m1')?.installment).toEqual({ number: 1, total: 3 });
    expect(result).toMatchObject({ created: 1, futureInstallments: 2 });
    const plan = await planOf(card.id);
    expect(plan.map((p) => [p.n, p.of, p.cents, p.date])).toEqual([
      [1, 3, 3334, '2026-09-15'],
      [2, 3, 3334, '2026-10-15'],
      [3, 3, 3334, '2026-11-15'],
    ]);
    expect(plan.map((p) => p.desc)).toEqual(['Loja de Moveis - Parcela 1/3', 'Loja de Moveis - Parcela 2/3', 'Loja de Moveis - Parcela 3/3']);
    // the installments to come carry the amount of the line: an estimate (100,02) until the bank shows them
    expect(plan.reduce((sum, p) => sum + p.cents, 0)).toBe(10002);
    expect((await cardState(card.id)).balance).toBe(10002);
  });

  it('the usual "Loja - Parcela 1/3" memo gets the same dates and values (the form of the issuer)', async () => {
    const card = await newCard('Cartao Parcela');
    await importStatement(card, SEPTEMBER([{ fitid: 'fit-p1', date: '20260928', amount: '-50.01', memo: 'Loja Exemplo - Parcela 1/3' }]));
    expect((await planOf(card.id)).map((p) => [p.n, p.cents, p.date])).toEqual([
      [1, 5001, '2026-09-28'],
      [2, 5001, '2026-10-28'],
      [3, 5001, '2026-11-28'],
    ]);
  });

  it('a line that is already installment 2 (dated on the closing day, like the issuer) repeats its amount, one month apart', async () => {
    const card = await newCard('Cartao Parcela Dois');
    await importStatement(card, OCTOBER([{ fitid: 'fit-q2', date: '20261002', amount: '-33.33', memo: 'Loja de Moveis - Parcela 2/4' }]));
    expect((await planOf(card.id)).map((p) => [p.n, p.cents, p.date])).toEqual([
      [2, 3333, '2026-10-02'],
      [3, 3333, '2026-11-02'],
      [4, 3333, '2026-12-02'],
    ]);
  });

  it('the statement of the next month adopts installment 2 instead of creating another one', async () => {
    const card = await newCard('Cartao Mes Seguinte');
    await importStatement(card, SEPTEMBER([{ fitid: 'fit-n1', date: '20260915', amount: '-33.34', memo: 'Loja de Moveis - Parcela 1/3' }]));
    expect((await cardState(card.id)).balance).toBe(10002);
    const { preview, result } = await importStatement(card, OCTOBER([{ fitid: 'fit-n2', date: '20261002', amount: '-33.33', memo: 'Loja de Moveis - Parcela 2/3' }]));
    expect(preview.proposals.map((p) => p.kind)).not.toContain('create');
    expect(result.created ?? 0).toBe(0);
    const plan = await planOf(card.id);
    expect(plan).toHaveLength(3);
    // the bank's own amount and date replace the estimate of installment 2; installment 3 stays the estimate
    expect(plan.map((p) => [p.n, p.cents])).toEqual([[1, 3334], [2, 3333], [3, 3334]]);
    expect(plan[1]!.date).toBe('2026-10-02');
    expect((await cardState(card.id)).balance).toBe(10001);
  });

  it('a sheet future named after the product is adopted by the bank line named after the shop (no word in common)', async () => {
    const card = await newCard('Cartao Nome Do Produto');
    // what the sheet import leaves behind: installment 5 of 10, named by the user, unpaid, charged on the invoice of the October statement (2026-11)
    await prisma.transaction.create({
      data: {
        householdId,
        accountId: card.id,
        type: 'EXPENSE',
        amount: 58.19,
        description: 'Fone sem fio 5/10',
        date: new Date('2026-11-05T12:00:00Z'),
        sourceRef: 'maxfin:2026-09:credit:5:f1',
        installmentId: 'maxfin:fone-sem-fio:10',
        installmentNumber: 5,
        totalInstallments: 10,
      },
    });
    const { preview } = await importStatement(card, OCTOBER([{ fitid: 'fit-fone', date: '20261002', amount: '-58.19', memo: 'Loja Qualquer*Abc - Parcela 5/10' }]));
    expect(preview.proposals.map((p) => p.kind)).toContain('consume-future');
    expect(preview.proposals.map((p) => p.kind)).not.toContain('create');
    const plan = await planOf(card.id);
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatchObject({ n: 5, of: 10, cents: 5819 });
  });

  it('a first installment whose amount has no extra cents keeps every installment equal', async () => {
    const card = await newCard('Cartao Igual');
    await importStatement(card, SEPTEMBER([{ fitid: 'fit-e1', date: '20260915', amount: '-40.00', memo: 'Loja de Moveis - Parcela 1/5' }]));
    expect((await planOf(card.id)).map((p) => p.cents)).toEqual([4000, 4000, 4000, 4000, 4000]);
  });

  it('text that only looks like a date is not an installment ("PAG*LOJA 12/2026", "MERCADO 5/3")', async () => {
    const card = await newCard('Cartao Falso');
    const { preview } = await importStatement(card, SEPTEMBER([
      { fitid: 'fit-f1', date: '20260915', amount: '-10.00', memo: 'PAG*LOJA 12/2026' },
      { fitid: 'fit-f2', date: '20260916', amount: '-11.00', memo: 'MERCADO 5/3' },
      { fitid: 'fit-f3', date: '20260917', amount: '-12.00', memo: 'LOJA 01/01' },
    ]));
    expect(preview.lines.map((l) => l.installment)).toEqual([null, null, null]);
    expect(await planOf(card.id)).toEqual([]);
  });

  // P31 review: the real issuer writes "Loja - Parcela N/M" and nothing else (checked on real statements, shape only). A date
  // at the end of a memo ("UBER TRIP 05/09") or a store that ends in NN/TT ("LOJA DE MOVEIS 01/03") must not create future
  // installments nobody confirmed: the line enters as a single purchase and the preview says it looks like a plan.
  it('a memo that only ends in NN/TT is a single purchase, creates no future installments and is flagged in the preview', async () => {
    const card = await newCard('Cartao Solto');
    const { preview, result } = await importStatement(card, SEPTEMBER([
      { fitid: 'fit-s1', date: '20260915', amount: '-20.00', memo: 'UBER TRIP 05/09' },
      { fitid: 'fit-s2', date: '20260916', amount: '-62.80', memo: 'LOJA DE MOVEIS 01/03' },
    ]));
    expect(preview.lines.map((l) => l.installment)).toEqual([null, null]);
    expect(preview.warnings.join(' ')).toMatch(/UBER TRIP 05\/09/);
    expect(preview.warnings.join(' ')).toMatch(/LOJA DE MOVEIS 01\/03/);
    expect(result).toMatchObject({ created: 2, futureInstallments: 0 });
    expect(await prisma.transaction.count({ where: { accountId: card.id } })).toBe(2);
    expect(await planOf(card.id)).toEqual([]);
  });

  // P31 review: the issuer puts the cents that are left on the FIRST installment, so 188,36 in 3x is 62,80 + 62,78 + 62,78
  // and 250,05 in 10x is 25,05 + 9 x 25,00: the estimate made from line 1 is off by up to TT-1 cents, not only by 1.
  it.each([
    ['188,36 in 3x (62,80 then 62,78)', '-62.80', 'Loja de Moveis - Parcela 1/3', '-62.78', 'Loja de Moveis - Parcela 2/3', 3, [6280, 6278, 6278]],
    ['250,05 in 10x (25,05 then 25,00)', '-25.05', 'Loja de Utilidades - Parcela 1/10', '-25.00', 'Loja de Utilidades - Parcela 2/10', 10, [2505, 2500, ...Array(8).fill(2500)]],
  ])('the next statement adopts installment 2 of %s instead of starting another plan', async (_label, firstAmount, firstMemo, secondAmount, secondMemo, total, expected) => {
    const card = await newCard(`Cartao Resto ${total}`);
    await importStatement(card, SEPTEMBER([{ fitid: `fit-r1-${total}`, date: '20260915', amount: firstAmount as string, memo: firstMemo as string }]));
    const { preview } = await importStatement(card, OCTOBER([{ fitid: `fit-r2-${total}`, date: '20261002', amount: secondAmount as string, memo: secondMemo as string }]));
    expect(preview.proposals.map((p) => p.kind)).not.toContain('create');
    const plan = await planOf(card.id);
    expect(plan).toHaveLength(total as number);
    expect(new Set(plan.map((p) => p.ref?.split(':')[1]))).toHaveProperty('size', 1);
    // the bank's value and date replace the estimate of installment 2; the following ones stay estimates until they show up
    expect(plan[1]).toMatchObject({ n: 2, cents: expected[1], date: '2026-10-02' });
  });
});
