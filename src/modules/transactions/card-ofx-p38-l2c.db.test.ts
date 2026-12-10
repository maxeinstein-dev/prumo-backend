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

describe.skipIf(!adminUrl)('card OFX (L2 second review) on a real database', () => {
  const scratch = `prumo_test_ofxl2c_${Date.now()}`;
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

  const planOf = async (cardId: string) =>
    (await prisma.transaction.findMany({ where: { accountId: cardId, installmentNumber: { not: null } }, orderBy: { installmentNumber: 'asc' } })).map((t) => [t.installmentNumber, t.date.toISOString().slice(0, 10)]);

  it('3/10 dated by the bank on 15/08 in the statement closing 02/11: 4/10 goes to the next invoice, each installment in its own invoice', async () => {
    const card = await newCard('Cartao parcelas');
    const buffer = ofx([{ fitid: 'ca', date: '20260815', amount: '-100.00', memo: 'Curso Alfa - Parcela 3/10' }], '20261002', '20261102');
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });

    await ofxService.confirmCardOfxImport({
      request: { ...requestFor(preview, { selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group), periodEnd: preview.period.end }) } as never,
      account: card as never,
    });

    const plan = await planOf(card.id);
    expect(plan.slice(0, 3)).toEqual([[3, '2026-10-02'], [4, '2026-11-02'], [5, '2026-12-02']]);
    expect(new Set(plan.map((p) => String(p[1]).slice(0, 7))).size).toBe(plan.length);
  });

  it('a consumed future stored inside the window keeps its day when the bank dated it months before', async () => {
    const card = await newCard('Cartao futuro');
    const future = await prisma.transaction.create({
      data: { householdId, accountId: card.id, type: 'EXPENSE', amount: 100, date: new Date('2026-10-15T00:00:00Z'), description: 'Curso Beta - Parcela 4/10', paid: true,
        sourceRef: 'ofx:cb:0a1b2c3d:f1', installmentId: 'ofx:cb', installmentNumber: 4, totalInstallments: 10 } as never,
    });
    const buffer = ofx([{ fitid: 'cb', date: '20260815', amount: '-100.00', memo: 'Curso Beta - Parcela 4/10' }], '20261002', '20261102');
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });
    expect(preview.closing).toMatchObject({ delta: 0, explained: true });

    await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group), periodEnd: preview.period.end }) as never,
      account: card as never,
    });

    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: future.id } })).date.toISOString().slice(0, 10)).toBe('2026-10-15');
  });

  it('the row lock stops an update when a share exists that the recompute did not see: skipped, amount stays', async () => {
    const card = await newCard('Cartao trava');
    const row = await prisma.transaction.create({
      data: { householdId, accountId: card.id, type: 'EXPENSE', amount: 420, date: new Date('2026-09-12T00:00:00Z'), description: 'Mercado Beta', categoryName: 'GROCERIES', paid: true } as never,
    });
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: mercado() });
    const person = await prisma.person.create({ data: { householdId, name: 'Fulana' } });
    await prisma.transactionShare.create({ data: { householdId, transactionId: row.id, personId: person.id, amount: 100, direction: 'THEY_OWE_ME' } });
    const shares = vi.spyOn(prisma.transactionShare, 'findMany').mockResolvedValue([] as never);
    const settlements = vi.spyOn(prisma.settlement, 'findMany').mockResolvedValue([] as never);
    try {
      const result = await ofxService.confirmCardOfxImport({
        request: requestFor(preview, { selectedGroups: [preview.proposals[0]!.group], periodEnd: preview.period.end }) as never,
        account: card as never,
      });
      expect(result).toMatchObject({ enriched: 0, skipped: 1 });
    } finally {
      shares.mockRestore();
      settlements.mockRestore();
    }
    expect(cents((await prisma.transaction.findUniqueOrThrow({ where: { id: row.id } })).amount)).toBe(42000);
    void bankId;
  });

  it('a payment recorded with the old key (the sheet\'s due month, as the MaxFin import writes it) is found: the preview does not propose creating another', async () => {
    const card = (await prisma.account.create({
      data: { householdId, name: 'Cartao vence dia 3', type: 'CREDIT', closingDay: null, dueDay: 3, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    }));
    const resolved = { id: card.id, name: card.name, type: 'CREDIT' as never, householdId, dueDay: 3, closingDay: null };
    // Statement closing 26/09, due 03/10: the invoice of the sheet month 2026-10; its "Pagamento recebido" pays the one before.
    // MaxFin tags that payment with the SHEET month (due month): September. Cartões' own key for it is August.
    const { invoicePaymentWrite } = await import('./invoice-payment-link.js');
    await prisma.transaction.create({
      data: {
        householdId, accountId: bankId, type: 'EXPENSE', amount: 500, date: new Date('2026-09-01T00:00:00Z'), description: 'Pagamento de fatura - 09/2026 (importação)', paid: true,
        ...invoicePaymentWrite(card.id, '2026-09'),
      } as never,
    });
    const buffer = ofx(
      [{ fitid: 'lp', date: '20260901', amount: '500.00', memo: 'Pagamento recebido' }, { fitid: 'lq', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }],
      '20260826', '20260926',
    );

    const preview = await ofxService.buildCardOfxPreview({ account: resolved, buffer });

    expect(preview.payment).toMatchObject({ proposal: 'ok', amount: 500 });
    expect(preview.payment!.recorded).not.toBeNull();
    expect(preview.payment!.defaultApply).toBe(false);
    const result = await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: [], payment: { apply: true, sourceAccountId: bankId }, periodEnd: preview.period.end }) as never,
      account: resolved as never,
    });
    expect(result.payment).toBeNull();
    expect(await prisma.transaction.count({ where: { householdId, description: { startsWith: 'Pagamento de fatura' } } })).toBe(1);
  });

  it('the old key also holds the CURRENT invoice\'s payment (card due before its closing): only a payment dated before the closing counts, so it is never undone', async () => {
    const card = await prisma.account.create({
      data: { householdId, name: 'Cartao vence dia 3 b', type: 'CREDIT', closingDay: null, dueDay: 3, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    });
    const resolved = { id: card.id, name: card.name, type: 'CREDIT' as never, householdId, dueDay: 3, closingDay: null };
    const { invoicePaymentWrite } = await import('./invoice-payment-link.js');
    const pay = (amount: number, date: string, description: string) =>
      prisma.transaction.create({
        data: { householdId, accountId: bankId, type: 'EXPENSE', amount, date: new Date(`${date}T00:00:00Z`), description, paid: true, ...invoicePaymentWrite(card.id, '2026-09') } as never,
      });
    // The previous invoice, paid near its old due day; and the invoice of this very statement, already paid after the closing (26/09).
    await pay(500, '2026-09-01', 'Pagamento de fatura - 09/2026 (importação)');
    await pay(480, '2026-10-02', 'Pagamento da fatura atual');
    const buffer = ofx(
      [{ fitid: 'cp', date: '20260901', amount: '500.00', memo: 'Pagamento recebido' }, { fitid: 'cq', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }],
      '20260826', '20260926',
    );

    const preview = await ofxService.buildCardOfxPreview({ account: resolved, buffer });

    expect(preview.payment).toMatchObject({ proposal: 'ok' });
    expect(preview.payment!.recorded).toMatchObject({ amount: 500 });
    const result = await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: [], payment: { apply: true, sourceAccountId: bankId }, periodEnd: preview.period.end }) as never,
      account: resolved as never,
    });
    expect(result.payment).toBeNull();
    expect(await prisma.transaction.count({ where: { householdId, accountId: bankId, description: 'Pagamento da fatura atual' } })).toBe(1);
  });
});
