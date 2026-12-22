import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P50 12: the refund item of the card OFX check ("Falta no Prumo") reads the probable purchase it gives back (the rule of
 * P50 07, capture-refund-origin.ts) and "Lançar o estorno" records the credit linked to it (P48 01), against a real
 * PostgreSQL (invented stores and amounts). Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a
 * throwaway server.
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

function ofx(trns: Trn[]): Buffer {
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
      '<DTSTART>20260902000000[-3:BRT]</DTSTART>', '<DTEND>20261001000000[-3:BRT]</DTEND>',
      body, '</BANKTRANLIST>', '</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>', '</OFX>',
    ].join('\n'),
    'utf8',
  );
}

describe.skipIf(!adminUrl)('card OFX check: the refund linked to its purchase (P50 12)', () => {
  const scratch = `prumo_test_ofxrefund_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let ofxService: typeof import('./card-ofx-import.service.js');
  let householdId: string;
  let seq = 0;

  async function newCard() {
    seq += 1;
    const name = `Cartao estorno ${seq}`;
    const card = await prisma.account.create({
      data: { householdId, name, type: 'CREDIT', closingDay: 2, dueDay: 9, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 },
    });
    return { id: card.id, name, type: 'CREDIT' as never, householdId, dueDay: 9, closingDay: 2 };
  }

  const purchase = (cardId: string, amount: number, day: string, description = 'Streaming Ficticio', extra: Record<string, unknown> = {}) =>
    prisma.transaction.create({
      data: { householdId, accountId: cardId, type: 'EXPENSE', amount, date: new Date(`${day}T00:00:00Z`), description, categoryName: 'ENTERTAINMENT', paid: true, ...extra } as never,
    });

  const refundLine = (amount: string): Trn => ({ fitid: `est${(seq += 1)}`, date: '20260920', amount, memo: 'Estorno de Streaming Ficticio' });

  const requestFor = (preview: Awaited<ReturnType<typeof ofxService.buildCardOfxPreview>>, over: Record<string, unknown>) => ({
    accountId: preview.accountId,
    monthKey: preview.monthKey,
    lines: preview.lines.map(({ status: _s, group: _g, ...line }) => line),
    ledgerBalance: preview.ledgerBalance,
    paymentLineRef: preview.payment?.ref ?? null,
    periodStart: preview.period.start,
    periodEnd: preview.period.end,
    selectedGroups: [] as string[],
    categoryMap: [],
    payment: null,
    ...over,
  });

  const refundItem = (preview: Awaited<ReturnType<typeof ofxService.buildCardOfxPreview>>) => {
    const refundRef = preview.lines.find((l) => l.kind === 'refund')!.ref;
    return preview.check.missing.find((m) => m.refs.includes(refundRef))!;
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
    ofxService = await import('./card-ofx-import.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('one candidate: the item reads it, and "Lançar o estorno" records the credit linked to the purchase', async () => {
    const card = await newCard();
    const bought = await purchase(card.id, 39.9, '2026-09-10');

    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([refundLine('39.90')]) });
    const item = refundItem(preview);
    expect(item.action).toBe('create');
    expect(item.refund).toEqual({
      origin: { transactionId: bought.id, description: 'Streaming Ficticio', date: '2026-09-10', amountCents: 3990, categoryName: 'ENTERTAINMENT' },
      candidates: [{ transactionId: bought.id, description: 'Streaming Ficticio', date: '2026-09-10', amountCents: 3990, categoryName: 'ENTERTAINMENT' }],
    });

    const result = await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: [item.group], refundOf: [{ group: item.group, transactionId: bought.id }] }) as never,
      account: card as never,
    });
    expect(result.created).toBe(1);
    const credit = await prisma.transaction.findFirstOrThrow({ where: { accountId: card.id, type: 'INCOME' } });
    expect(credit.isRefund).toBe(true);
    expect(credit.refundOfTransactionId).toBe(bought.id);
    // The credit offsets that spending: the purchase's category.
    expect(credit.categoryName).toBe('ENTERTAINMENT');
  });

  it('two equal purchases: no origin is picked, both are offered', async () => {
    const card = await newCard();
    const a = await purchase(card.id, 39.9, '2026-08-10');
    const b = await purchase(card.id, 39.9, '2026-09-10');

    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([refundLine('39.90')]) });
    const item = refundItem(preview);
    expect(item.refund!.origin).toBeNull();
    expect(item.refund!.candidates.map((c) => c.transactionId)).toEqual([b.id, a.id]);
  });

  it('a purchase in installments counts as its series (installment 1, the whole total), and the credit links to it', async () => {
    const card = await newCard();
    const series = { installmentId: `serie-${seq}`, totalInstallments: 2 };
    const first = await purchase(card.id, 20, '2026-08-25', 'Streaming Ficticio', { ...series, installmentNumber: 1 });
    await purchase(card.id, 20, '2026-09-25', 'Streaming Ficticio', { ...series, installmentNumber: 2 });

    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([refundLine('40.00')]) });
    const item = refundItem(preview);
    expect(item.refund!.origin).toMatchObject({ transactionId: first.id, amountCents: 4000, date: '2026-08-25' });

    await ofxService.confirmCardOfxImport({
      request: requestFor(preview, { selectedGroups: [item.group], refundOf: [{ group: item.group, transactionId: first.id }] }) as never,
      account: card as never,
    });
    const credit = await prisma.transaction.findFirstOrThrow({ where: { accountId: card.id, type: 'INCOME' } });
    expect(credit.refundOfTransactionId).toBe(first.id);
  });

  it('the purchase is a line of the same file, not recorded yet: no candidate', async () => {
    const card = await newCard();
    const preview = await ofxService.buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: `cmp${(seq += 1)}`, date: '20260910', amount: '-39.90', memo: 'Streaming Ficticio' }, refundLine('15.00')]),
    });
    const item = refundItem(preview);
    // The partial credit still names the file's line as where it comes from (category and note), but there is nothing to link to.
    expect(preview.proposals.find((p) => p.group === item.group)!.origin).toMatchObject({ source: 'file' });
    expect(item.refund).toEqual({ origin: null, candidates: [] });
  });

  it('a refund over what is left of the purchase is refused with the P48 code and nothing is written', async () => {
    const card = await newCard();
    const bought = await purchase(card.id, 30, '2026-09-10');
    await prisma.transaction.create({
      data: { householdId, accountId: card.id, type: 'INCOME', amount: 20, date: new Date('2026-09-12T00:00:00Z'), description: 'Estorno parcial', categoryName: 'ENTERTAINMENT', paid: true, isRefund: true, refundOfTransactionId: bought.id } as never,
    });
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([refundLine('15.00')]) });
    const item = refundItem(preview);
    // No room left for it: not a candidate.
    expect(item.refund).toEqual({ origin: null, candidates: [] });
    const before = await prisma.transaction.count({ where: { accountId: card.id } });
    const refs = await prisma.transactionExternalRef.count({ where: { householdId } });

    await expect(
      ofxService.confirmCardOfxImport({
        request: requestFor(preview, { selectedGroups: [item.group], refundOf: [{ group: item.group, transactionId: bought.id }] }) as never,
        account: card as never,
      }),
    ).rejects.toMatchObject({ code: 'TRANSACTION_REFUND_OVER_PURCHASE', params: { remaining: 10 } });
    expect(await prisma.transaction.count({ where: { accountId: card.id } })).toBe(before);
    expect(await prisma.transactionExternalRef.count({ where: { householdId } })).toBe(refs);
  });

  it('refundOf only on a selected refund item; a client without it records the credit loose, as before', async () => {
    const card = await newCard();
    const bought = await purchase(card.id, 39.9, '2026-09-10');
    const preview = await ofxService.buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: `nova${(seq += 1)}`, date: '20260915', amount: '-12.34', memo: 'Banca Inventada' }, refundLine('39.90')]),
    });
    const item = refundItem(preview);
    const other = preview.check.missing.find((m) => m.group !== item.group)!;
    // Not selected.
    await expect(
      ofxService.confirmCardOfxImport({
        request: requestFor(preview, { selectedGroups: [other.group], refundOf: [{ group: item.group, transactionId: bought.id }] }) as never,
        account: card as never,
      }),
    ).rejects.toMatchObject({ code: 'CARD_OFX_SELECTION_INVALID' });
    // Not a refund.
    await expect(
      ofxService.confirmCardOfxImport({
        request: requestFor(preview, { selectedGroups: [other.group], refundOf: [{ group: other.group, transactionId: bought.id }] }) as never,
        account: card as never,
      }),
    ).rejects.toMatchObject({ code: 'CARD_OFX_SELECTION_INVALID' });
    expect(await prisma.transaction.count({ where: { accountId: card.id } })).toBe(1);

    await ofxService.confirmCardOfxImport({ request: requestFor(preview, { selectedGroups: [item.group] }) as never, account: card as never });
    const credit = await prisma.transaction.findFirstOrThrow({ where: { accountId: card.id, type: 'INCOME' } });
    expect(credit.isRefund).toBe(true);
    expect(credit.refundOfTransactionId).toBeNull();
  });

  it('P50 16: a refund typed by hand, linked to its purchase and dated later, matches the bank line: neither missing nor extra; closing records only the ref', async () => {
    const card = await newCard();
    const bought = await purchase(card.id, 39.9, '2026-08-20');
    const refund = await purchase(card.id, 39.9, '2026-09-27', 'Devolveram a assinatura', { type: 'INCOME', isRefund: true, refundOfTransactionId: bought.id });

    const buffer = ofx([refundLine('39.90')]);
    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer });
    expect(preview.check.missing).toEqual([]);
    expect(preview.check.extra).toEqual([]);
    expect(preview.check.matched).toMatchObject([{ transactionId: refund.id, pending: true }]);
    expect(preview.proposals[0]!.result).toMatchObject({ date: '2026-09-20', description: 'Devolveram a assinatura' });

    expect(await ofxService.confirmCardOfxImport({ request: requestFor(preview, { refsOnly: true }) as never, account: card as never })).toMatchObject({ refsRecorded: 1, skipped: 0 });
    expect(await prisma.transaction.count({ where: { accountId: card.id } })).toBe(2);
    expect((await ofxService.buildCardOfxPreview({ account: card, buffer })).check.matched).toMatchObject([{ transactionId: refund.id, pending: false }]);
  });

  it('P50 19: two equal pairs of a ".com" store: each refund reads the purchase of its FITID, never the other one', async () => {
    const card = await newCard();
    const tag = card.id.slice(0, 8);
    const a = await purchase(card.id, 39.9, '2026-09-04', 'Lojaficticia.Com');
    const b = await purchase(card.id, 39.9, '2026-09-14', 'Lojaficticia.Com');
    const lines: Trn[] = [
      { fitid: `a${tag}`, date: '20260904', amount: '-39.90', memo: 'Lojaficticia.Com' },
      { fitid: `b${tag}`, date: '20260914', amount: '-39.90', memo: 'Lojaficticia.Com' },
      { fitid: `a${tag}`, date: '20260916', amount: '39.90', memo: 'Estorno de compra (Lojaficticia)' },
      { fitid: `b${tag}`, date: '20260917', amount: '39.90', memo: 'Estorno de compra (Lojaficticia)' },
    ];
    const originsOf = (preview: Awaited<ReturnType<typeof ofxService.buildCardOfxPreview>>) =>
      preview.lines
        .filter((l) => l.kind === 'refund')
        .map((l) => preview.check.missing.find((m) => m.refs.includes(l.ref)))
        .map((m) => (m ? (m.refund?.origin?.transactionId ?? null) : 'matched'));

    expect(originsOf(await ofxService.buildCardOfxPreview({ account: card, buffer: ofx(lines) }))).toEqual([a.id, b.id]);

    // The refund of the first one typed by hand: its line matches it, the other still reads its own purchase.
    const typed = await purchase(card.id, 39.9, '2026-09-27', 'Devolveram', { type: 'INCOME', isRefund: true, refundOfTransactionId: a.id });
    const one = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx(lines) });
    expect(originsOf(one)).toEqual(['matched', b.id]);
    expect(one.check.matched.some((m) => m.transactionId === typed.id)).toBe(true);
    expect(one.check.extra).toEqual([]);

    // Typed outside the invoice: the first purchase has nothing left to give back, and the second is not offered as its origin.
    await prisma.transaction.update({ where: { id: typed.id }, data: { date: new Date('2026-10-05T00:00:00Z') } });
    expect(originsOf(await ofxService.buildCardOfxPreview({ account: card, buffer: ofx(lines) }))).toEqual([null, b.id]);
  });

  it('P50 16: a refund with no purchase, of another store or outside the invoice is not taken', async () => {
    const card = await newCard();
    const other = await purchase(card.id, 39.9, '2026-08-20', 'Farmacia Inventada');
    const same = await purchase(card.id, 39.9, '2026-08-20');
    await purchase(card.id, 39.9, '2026-09-27', 'Solto', { type: 'INCOME', isRefund: true });
    await purchase(card.id, 39.9, '2026-09-27', 'De outra loja', { type: 'INCOME', isRefund: true, refundOfTransactionId: other.id });
    await purchase(card.id, 39.9, '2026-10-02', 'Da outra fatura', { type: 'INCOME', isRefund: true, refundOfTransactionId: same.id });

    const preview = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([refundLine('39.90')]) });
    expect(preview.check.matched).toEqual([]);
    expect(preview.check.missing).toHaveLength(1);
    expect(preview.check.extra).toHaveLength(2);
  });

  it('P50 16: the same FITID on another day matches the row it created, without a warning; the ref is recorded and applying the pair moves the day', async () => {
    const card = await newCard();
    const line = (date: string): Trn => ({ fitid: `muda${card.id.slice(0, 8)}`, date, amount: '-23.45', memo: 'Banca Inventada' });
    const first = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([line('20260911')]) });
    await ofxService.confirmCardOfxImport({ request: requestFor(first, { selectedGroups: [first.check.missing[0]!.group] }) as never, account: card as never });
    const row = await prisma.transaction.findFirstOrThrow({ where: { accountId: card.id } });

    const moved = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([line('20260912')]) });
    expect(moved.check).toMatchObject({ missing: [], extra: [], matched: [{ transactionId: row.id, pending: true }] });
    expect(moved.warnings).toEqual([]);
    expect(await ofxService.confirmCardOfxImport({ request: requestFor(moved, { refsOnly: true }) as never, account: card as never })).toMatchObject({ refsRecorded: 1, skipped: 0 });
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: row.id } })).date.toISOString().slice(0, 10)).toBe('2026-09-11');

    const again = await ofxService.buildCardOfxPreview({ account: card, buffer: ofx([line('20260913')]) });
    expect(await ofxService.confirmCardOfxImport({ request: requestFor(again, { selectedGroups: [again.check.matched[0]!.group] }) as never, account: card as never })).toMatchObject({ enriched: 1, skipped: 0 });
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: row.id } })).date.toISOString().slice(0, 10)).toBe('2026-09-13');
    expect(await prisma.transaction.count({ where: { accountId: card.id } })).toBe(1);
  });
});
