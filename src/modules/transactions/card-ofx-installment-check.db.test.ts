import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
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

describe.skipIf(!adminUrl)('card OFX installment check on a real database', () => {
  const scratch = `prumo_test_ofxinst2_${Date.now()}`;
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

  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const addDays = (day: string, n: number) => iso(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));
  const compact = (day: string) => day.replace(/-/g, '');
  const windowOf = (key: { year: number; month: number }, closingDay: number | null) => {
    const w = creditCardInvoiceWindow(key.year, key.month, closingDay);
    return { start: iso(w.start), end: iso(w.end) };
  };
  const shiftKey = (key: { year: number; month: number }, n: number) => {
    const o = key.year * 12 + key.month - 1 + n;
    return { year: Math.floor(o / 12), month: (o % 12) + 1 };
  };

  async function cardOf(name: string, closingDay: number | null, dueDay: number) {
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay, dueDay, creditLimit: 9000, totalLimit: 9000, availableLimit: 9000 },
    });
    return { id: card.id, name, type: 'CREDIT' as never, householdId, dueDay, closingDay };
  }

  // The guard: whatever the card and the statement, every installment the import records (new, consumed or future) is dated inside
  // the invoice it belongs to in Cartões: installment n of a series that shows as NN in this statement is in the invoice of this
  // statement plus (n - NN), one per invoice.
  const SCENARIOS: Array<[string, number | null, number, string, string]> = [
    ['due after closing (2/9)', 2, 9, '20261002', '20261102'],
    ['due before closing (28/5)', 28, 5, '20260829', '20260928'],
    ['closing on the 31st (April closes on the 30th)', 31, 10, '20260331', '20260430'],
    ['closing on the 30th, February', 30, 8, '20270130', '20270228'],
    ['closing on the 29th, March after a leap-less February', 29, 6, '20270228', '20270329'],
    ['no closing day (derived from due 9)', null, 9, '20261002', '20261102'],
    ['no closing day, due before the derived closing (due 3)', null, 3, '20260826', '20260926'],
  ];

  it.each(SCENARIOS)('guard: every installment lands in its own invoice (%s)', async (name, closingDay, dueDay, start, end) => {
    const card = await cardOf(`Cartao guarda ${name}`, closingDay, dueDay);
    const effective = effectiveClosingDay({ closingDay, dueDay });
    const key = { year: Number(end.slice(0, 4)), month: Number(end.slice(4, 6)) };
    const win = windowOf(key, effective);
    const tag = `${seq += 1}`;
    const oldDay = addDays(windowOf(shiftKey(key, -2), effective).start, 5);
    const prevDay = addDays(windowOf(shiftKey(key, -1), effective).start, 5);
    // A series the app already holds (installment 2 of 5 stored in this statement's window, origin day in the previous invoice).
    const stored = await prisma.transaction.create({
      data: { householdId, accountId: card.id, type: 'EXPENSE', amount: 100, date: new Date(`${addDays(win.start, 10)}T00:00:00Z`), description: 'Loja Quatro - Parcela 2/5', paid: true,
        sourceRef: `ofx:s4${tag}:0a1b2c3d:f1`, installmentId: `ofx:s4${tag}`, installmentNumber: 2, totalInstallments: 5, notes: `Compra original: ${prevDay}` } as never,
    });
    const buffer = ofx(
      [
        { fitid: `u${tag}`, date: compact(addDays(win.start, 3)), amount: '-100.00', memo: 'Loja Um - Parcela 1/4' },
        { fitid: `t${tag}`, date: compact(oldDay), amount: '-100.00', memo: 'Loja Tres - Parcela 3/6' },
        { fitid: `s4${tag}`, date: compact(prevDay), amount: '-100.00', memo: 'Loja Quatro - Parcela 2/5' },
      ],
      start, end,
    );
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });
    expect(preview.proposals.map((p) => p.reason)).not.toContain('installment-invoice-differs');
    await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group), periodEnd: preview.period.end }) as never,
      account: card as never,
    });

    const rows = await prisma.transaction.findMany({ where: { accountId: card.id, installmentNumber: { not: null } } });
    const lineNumber: Record<string, number> = { [`ofx:u${tag}`]: 1, [`ofx:t${tag}`]: 3, [`ofx:s4${tag}`]: 2 };
    expect(rows.length).toBeGreaterThanOrEqual(1 + 4 + 1);
    const seen = new Map<string, Set<string>>();
    for (const r of rows) {
      const series = r.installmentId!;
      const at = lineNumber[series];
      expect(at, `series ${series}`).toBeDefined();
      const invoice = shiftKey(key, r.installmentNumber! - at!);
      const w = windowOf(invoice, effective);
      const day = iso(r.date);
      expect(day >= w.start && day <= w.end, `${name}: ${series} n=${r.installmentNumber} on ${day} must be inside ${w.start}..${w.end}`).toBe(true);
      const invoices = seen.get(series) ?? new Set<string>();
      expect(invoices.has(`${invoice.year}-${invoice.month}`), 'one installment per invoice').toBe(false);
      invoices.add(`${invoice.year}-${invoice.month}`);
      seen.set(series, invoices);
    }
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: stored.id } })).date.toISOString().slice(0, 10)).toBe(addDays(win.start, 10));
  });

  it('the purchase day is kept in the notes of the created installment and of its futures', async () => {
    const card = await cardOf('Cartao origem', 2, 9);
    const tag = `${seq += 1}`;
    const buffer = ofx([{ fitid: `o${tag}`, date: '20260815', amount: '-100.00', memo: 'Curso Alfa - Parcela 3/6' }], '20261002', '20261102');
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });
    await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group), periodEnd: preview.period.end }) as never,
      account: card as never,
    });
    const rows = await prisma.transaction.findMany({ where: { accountId: card.id, installmentNumber: { not: null } }, orderBy: { installmentNumber: 'asc' } });
    expect(rows.length).toBe(4);
    for (const r of rows) expect(r.notes ?? '').toContain('Compra original: 2026-08-15');
  });

  it('3/10 of a purchase on 15/08 in a statement of December: held back, with a warning naming the installment, the purchase day and the expected invoice', async () => {
    const card = await cardOf('Cartao fatura errada', 2, 9);
    const tag = `${seq += 1}`;
    const buffer = ofx([{ fitid: `w${tag}`, date: '20260815', amount: '-100.00', memo: 'Curso Alfa - Parcela 3/10' }], '20261202', '20270102');
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });

    expect(preview.proposals[0]).toMatchObject({ kind: 'create', defaultSelected: false, reason: 'installment-invoice-differs', expectedInvoice: '2026-11' });
    const text = preview.warnings.join(' ');
    expect(text).toMatch(/parcela 3\/10/);
    expect(text).toContain('15/08/2026');
    expect(text).toContain('2026-11');
  });

  it('two purchases with the same value and total: the line of the second never takes the series of the first', async () => {
    const card = await cardOf('Cartao duas series', 2, 9);
    const tag = `${seq += 1}`;
    const future = (id: string, date: string, origin: string) =>
      prisma.transaction.create({
        data: { householdId, accountId: card.id, type: 'EXPENSE', amount: 100, date: new Date(`${date}T00:00:00Z`), description: `Compra ${id} - Parcela 3/10`, paid: true,
          sourceRef: `ofx:${id}${tag}:0a1b2c3d:f2`, installmentId: `ofx:${id}${tag}`, installmentNumber: 3, totalInstallments: 10, notes: `Compra original: ${origin}` } as never,
      });
    const a = await future('a', '2026-11-15', '2026-08-02');
    const b = await future('b', '2026-11-20', '2026-08-20');
    const buffer = ofx([{ fitid: `x${tag}`, date: '20260820', amount: '-100.00', memo: 'Loja X - Parcela 3/10' }], '20261102', '20261202');

    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });

    expect(preview.proposals[0]).toMatchObject({ kind: 'consume-future', target: { transactionId: b.id } });
    void a;
  });

  // The monthly sheet dates every row on the 1st of its tab and its installmentId (maxfin:<slug>:<total>) is not unique per purchase:
  // neither is a purchase day. A MaxFin series without a "Compra original" note must reconcile as it did before.
  const sheetRow = (cardId: string, line: number, description: string, n: number, total: number, slug: string, extra: Record<string, unknown> = {}) =>
    prisma.transaction.create({
      data: { householdId, accountId: cardId, type: 'EXPENSE', amount: 100, date: new Date('2026-12-01T00:00:00Z'), description, paid: true, categoryName: 'OTHER_EXPENSES',
        sourceRef: `maxfin:2026-12:credit:${seq * 10 + line}`, installmentId: `maxfin:${slug}:${total}`, installmentNumber: n, totalInstallments: total, ...extra } as never,
    });

  it('sheet 1/3 against the bank line 1/3 on its real day: reconciles (enrich-exact, ticked), no second purchase', async () => {
    const card = await cardOf('Cartao planilha 1', 2, 9);
    const tag = `${seq += 1}`;
    await sheetRow(card.id, 1, 'Loja Alfa 1/3', 1, 3, `lojaalfa${tag}`);
    const preview = await ofxService.buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: `m${tag}`, date: '20261115', amount: '-100.00', memo: 'Loja Alfa - Parcela 1/3' }], '20261102', '20261202'),
    });

    expect(preview.proposals.map((p) => [p.kind, p.defaultSelected])).toEqual([['enrich-exact', true]]);
  });

  it('the same with installment 3/6 dated by the bank before the window', async () => {
    const card = await cardOf('Cartao planilha 3', 2, 9);
    const tag = `${seq += 1}`;
    await sheetRow(card.id, 1, 'Loja Beta 3/6', 3, 6, `lojabeta${tag}`);
    await sheetRow(card.id, 2, 'Loja Beta 2/6', 2, 6, `lojabeta${tag}`, { date: new Date('2026-11-01T00:00:00Z'), sourceRef: `maxfin:2026-11:credit:${seq * 10 + 2}` });
    const preview = await ofxService.buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: `n${tag}`, date: '20260815', amount: '-100.00', memo: 'Loja Beta - Parcela 3/6' }], '20261102', '20261202'),
    });

    expect(preview.proposals.map((p) => [p.kind, p.defaultSelected])).toEqual([['enrich-exact', true]]);
  });

  it('two "Loja Zeta 3x" purchases of the sheet with the same slug and total: nothing becomes a second purchase', async () => {
    const card = await cardOf('Cartao duas lojazeta', 2, 9);
    const tag = `${seq += 1}`;
    await sheetRow(card.id, 1, 'Loja Zeta 1/3', 1, 3, `lojazeta${tag}`);
    await sheetRow(card.id, 2, 'Loja Zeta 1/3', 1, 3, `lojazeta${tag}`);
    const preview = await ofxService.buildCardOfxPreview({
      account: card,
      buffer: ofx(
        [
          { fitid: `a1${tag}`, date: '20261110', amount: '-100.00', memo: 'Loja Zeta - Parcela 1/3' },
          { fitid: `a2${tag}`, date: '20261120', amount: '-100.00', memo: 'Loja Zeta - Parcela 1/3' },
        ],
        '20261102', '20261202',
      ),
    });

    expect(preview.proposals.map((p) => p.kind)).toEqual(['enrich-exact', 'enrich-exact']);
    expect(preview.proposals.some((p) => p.kind === 'create')).toBe(false);
  });

  it('a series with a note that disagrees with another row\'s note has no origin: not checked', async () => {
    const card = await cardOf('Cartao notas', 2, 9);
    const tag = `${seq += 1}`;
    const id = `ofx:nt${tag}`;
    const future = (n: number, date: string, note: string) =>
      prisma.transaction.create({
        data: { householdId, accountId: card.id, type: 'EXPENSE', amount: 100, date: new Date(`${date}T00:00:00Z`), description: `Compra nt - Parcela ${n}/10`, paid: true,
          sourceRef: `ofx:nt${tag}:0a1b2c3d:f${n}`, installmentId: id, installmentNumber: n, totalInstallments: 10, notes: note } as never,
      });
    await future(3, '2026-11-15', 'Compra original: 2026-05-02');
    await future(4, '2026-12-15', 'Compra original: 2026-06-30');
    const preview = await ofxService.buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: `nt${tag}`, date: '20260815', amount: '-100.00', memo: 'Compra nt - Parcela 3/10' }], '20261002', '20261102'),
    });

    expect(preview.proposals[0]!.kind).toBe('consume-future');
  });
});

