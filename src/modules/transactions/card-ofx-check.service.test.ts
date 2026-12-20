import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetStore, seedAccount, seedRef, seedTransaction, store, type FakeTransaction } from './__fixtures__/card-ofx-fake-db.js';
import { buildCardOfxPreview, confirmCardOfxImport, type ResolvedCardAccount } from './card-ofx-import.service.js';
import type { CardOfxConfirmRequest, CardOfxPreviewResponse } from './card-ofx-import.types.js';

vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/card-ofx-fake-db.js')).fakePrisma,
}));
vi.mock('./transactions.service.js', async () => {
  const { fakeServices: s } = await import('./__fixtures__/card-ofx-fake-db.js');
  return {
    createTransaction: s.createTransaction,
    deleteTransaction: s.deleteTransaction,
    updateTransaction: s.updateTransaction,
    payCreditCardInvoice: s.payCreditCardInvoice,
    undoCreditCardPayment: s.undoCreditCardPayment,
  };
});
vi.mock('../categories/categories.service.js', async () => ({
  createCategory: (await import('./__fixtures__/card-ofx-fake-db.js')).fakeServices.createCategory,
}));

// P50 ticket 09: the card invoice OFX only checks. The preview answers what matches, what is missing in Prumo and what
// Prumo has that the file does not; nothing that creates, changes an amount, merges or deletes comes ticked; each
// correction is applied alone; closing the check records only the refs of what matches. Invented stores and amounts only.

const HH = 'hh-1';
const CARD = 'card-1';
const PLUGGY_LINE = 'f0e1d2c3-0000-4000-8000-00000000abcd';
const CAPTURE_REF = `notif:of:${PLUGGY_LINE}`;

interface Trn { fitid: string; date: string; amount: string; memo: string }

function ofx(trns: Trn[], start = '20260902', end = '20261002'): Buffer {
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

const STATEMENT: Trn[] = [
  { fitid: 'chk-1', date: '20260915', amount: '-73.41', memo: 'Mercado Exemplo' },
  { fitid: 'chk-2', date: '20260920', amount: '-26.17', memo: 'Banca Ficticia' },
];

function seedCard(): ResolvedCardAccount {
  const card = seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', dueDay: 9, closingDay: 2 });
  return { id: card.id, name: card.name, type: 'CREDIT' as ResolvedCardAccount['type'], householdId: HH, dueDay: card.dueDay, closingDay: card.closingDay };
}

/** What confirming an Open Finance capture leaves behind (P50 02): sourceRef `notif:of:<id>` and the ref `pluggy:<id>`. */
function seedFromPluggy(): FakeTransaction {
  const row = seedTransaction({
    householdId: HH, accountId: CARD, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 73.41, description: 'Mercado',
    date: '2026-09-15', sourceRef: CAPTURE_REF, paid: true,
  });
  seedRef({ householdId: HH, transactionId: row.id, ref: `pluggy:${PLUGGY_LINE}` });
  return row;
}

/** A card purchase typed by hand, in the period, with no line in the file. */
function seedTypedByHand(overrides: Partial<FakeTransaction> = {}): FakeTransaction {
  return seedTransaction({
    householdId: HH, accountId: CARD, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: 11.83, description: 'Cafe Inventado',
    date: '2026-09-22', sourceRef: null, paid: true, ...overrides,
  });
}

const refsOf = (id: string) => store.refs.filter((r) => r.transactionId === id).map((r) => r.ref).sort();
const onCard = () => store.transactions.filter((t) => t.accountId === CARD);

function request(preview: CardOfxPreviewResponse, overrides: Partial<CardOfxConfirmRequest> = {}): CardOfxConfirmRequest {
  return {
    accountId: preview.accountId,
    monthKey: preview.monthKey,
    lines: preview.lines.map(({ status: _status, group: _group, ...line }) => line),
    ledgerBalance: preview.ledgerBalance,
    paymentLineRef: preview.payment?.ref ?? null,
    periodStart: preview.period.start,
    periodEnd: preview.period.end,
    monthSource: preview.monthSource,
    selectedGroups: [],
    categoryMap: preview.categoryMap.map((entry) => ({ key: entry.key, type: entry.type, target: { kind: 'default' as const } })),
    payment: null,
    ...overrides,
  };
}

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

describe('card OFX check (P50 09)', () => {
  let card: ResolvedCardAccount;
  beforeEach(() => {
    card = seedCard();
  });

  it('answers what matches, what is missing and what is extra, with both totals; the new purchase comes unticked', async () => {
    const fromPluggy = seedFromPluggy();
    const typed = seedTypedByHand();

    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(STATEMENT) });

    expect(preview.check.matched).toHaveLength(1);
    expect(preview.check.matched[0]).toMatchObject({ transactionId: fromPluggy.id, pending: true });
    expect(preview.check.missing).toHaveLength(1);
    expect(preview.check.missing[0]).toMatchObject({ action: 'create', fix: null });
    expect(preview.check.extra.map((row) => row.transactionId)).toEqual([typed.id]);
    expect(preview.check.statementTotal).toBe(99.58);
    expect(preview.check.prumoTotal).toBe(85.24);
    const create = preview.proposals.find((p) => p.kind === 'create')!;
    expect(create.defaultSelected).toBe(false);
    expect(preview.check.missing[0]!.group).toBe(create.group);
    // Matched and missing cover every line of the file.
    const covered = [...preview.check.matched, ...preview.check.missing].flatMap((item) => item.refs).sort();
    expect(covered).toEqual(preview.lines.map((l) => l.ref).sort());
  });

  it('closing the check (refsOnly) records the ref of what matches and creates or changes nothing', async () => {
    const fromPluggy = seedFromPluggy();
    seedTypedByHand();
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(STATEMENT) });
    const before = JSON.stringify(onCard());

    const result = await confirmCardOfxImport({ request: request(preview, { refsOnly: true }), account: card, userId: 'user-1' });

    expect(result).toMatchObject({ refsRecorded: 1, created: 0, enriched: 0 });
    expect(JSON.stringify(onCard())).toBe(before);
    expect(refsOf(fromPluggy.id).filter((ref) => ref.startsWith('ofx:chk-1:'))).toHaveLength(1);

    // Re-importing the same file: what was resolved is matched (already reconciled), nothing left to record.
    const again = await buildCardOfxPreview({ account: card, buffer: ofx(STATEMENT) });
    expect(again.check.matched).toEqual([expect.objectContaining({ transactionId: fromPluggy.id, pending: false, group: null })]);
    expect(again.check.missing).toHaveLength(1);
  });

  it('refsOnly refuses groups ticked in the same call: refs and corrections never go together', async () => {
    seedFromPluggy();
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(STATEMENT) });
    const create = preview.proposals.find((p) => p.kind === 'create')!;

    await expect(
      confirmCardOfxImport({ request: request(preview, { refsOnly: true, selectedGroups: [create.group] }), account: card }),
    ).rejects.toMatchObject({ code: 'CARD_OFX_SELECTION_INVALID' });
    expect(onCard()).toHaveLength(1);
  });

  it('one correction at a time: launching the missing purchase creates only it, and the check comes back updated', async () => {
    const fromPluggy = seedFromPluggy();
    const typed = seedTypedByHand();
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(STATEMENT) });
    const missing = preview.check.missing[0]!;

    const result = await confirmCardOfxImport({ request: request(preview, { selectedGroups: [missing.group!] }), account: card, userId: 'user-1' });

    expect(result).toMatchObject({ created: 1, enriched: 0 });
    expect(refsOf(fromPluggy.id).some((ref) => ref.startsWith('ofx:'))).toBe(false);
    const after = await buildCardOfxPreview({ account: card, buffer: ofx(STATEMENT) });
    expect(after.check.missing).toHaveLength(0);
    expect(after.check.matched).toHaveLength(2);
    expect(after.check.extra.map((row) => row.transactionId)).toEqual([typed.id]);
  });

  it('the installment of a captured series matches by its month and only gets the ref', async () => {
    const plan = 'notif:of:a0b1c2d3-aaaa-bbbb-cccc-ddddeeeeffff';
    const base = {
      householdId: HH, accountId: CARD, type: 'EXPENSE' as const, categoryName: 'SHOPPING', description: 'Loja Inventada', paid: true,
      installmentId: plan, totalInstallments: 3,
    };
    seedTransaction({ ...base, amount: 31.27, date: '2026-08-20', sourceRef: plan, installmentNumber: 1 });
    const second = seedTransaction({ ...base, amount: 31.27, date: '2026-09-20', sourceRef: `${plan}:f1`, installmentNumber: 2 });
    seedTransaction({ ...base, amount: 31.27, date: '2026-10-20', sourceRef: `${plan}:f2`, installmentNumber: 3 });
    const buffer = ofx([{ fitid: 'chk-3', date: '20260820', amount: '-31.27', memo: 'Loja Inventada - Parcela 2/3' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    expect(preview.check.missing).toHaveLength(0);
    expect(preview.check.matched).toEqual([expect.objectContaining({ transactionId: second.id, pending: true })]);
    const before = JSON.stringify(onCard());
    await confirmCardOfxImport({ request: request(preview, { refsOnly: true }), account: card });
    expect(JSON.stringify(onCard())).toBe(before);
    expect(refsOf(second.id).some((ref) => ref.startsWith('ofx:chk-3:'))).toBe(true);
  });

  it('a purchase Prumo holds in cash that the bank charges in 2x: the missing installment points to "split it" on that row', async () => {
    const inCash = seedTypedByHand({ amount: 101.38, description: 'Loja Exemplo', date: '2026-09-10' });
    const buffer = ofx([{ fitid: 'chk-4', date: '20260910', amount: '-50.69', memo: 'Loja Exemplo - Parcela 1/2' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    expect(preview.check.missing).toEqual([
      expect.objectContaining({ action: 'create', fix: { kind: 'installments', transactionId: inCash.id, installments: 2 } }),
    ]);
    expect(preview.check.extra.map((row) => row.transactionId)).toEqual([inCash.id]);
    expect(preview.proposals.every((p) => !p.defaultSelected)).toBe(true);
  });

  it('P50 14: Prumo holds 57,95 in cash and the bank charges 2x of 29,00: "split it" with the bank installment (up to 5 cents each)', async () => {
    const inCash = seedTypedByHand({ amount: 57.95, description: 'Loja Exemplo', date: '2026-09-10' });
    const buffer = ofx([{ fitid: 'chk-14', date: '20260910', amount: '-29.00', memo: 'Loja Exemplo - Parcela 1/2' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    expect(preview.check.missing).toEqual([
      expect.objectContaining({ action: 'create', fix: { kind: 'installments', transactionId: inCash.id, installments: 2, installmentAmountCents: 2900 } }),
    ]);
  });

  it('P50 14: over 5 cents per installment there is no "split it" (the line is a purchase to launch)', async () => {
    seedTypedByHand({ amount: 57.89, description: 'Loja Exemplo', date: '2026-09-10' });
    const buffer = ofx([{ fitid: 'chk-15', date: '20260910', amount: '-29.00', memo: 'Loja Exemplo - Parcela 1/2' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    expect(preview.check.missing).toEqual([expect.objectContaining({ action: 'create', fix: null })]);
  });

  it('a refund the bank credited and Prumo does not have is missing, launched as a refund', async () => {
    seedFromPluggy();
    const buffer = ofx([...STATEMENT, { fitid: 'chk-5', date: '20260925', amount: '17.37', memo: 'Estorno de Streaming Ficticio' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    const refund = preview.check.missing.find((item) => item.refs.some((ref) => ref.startsWith('ofx:chk-5:')))!;
    expect(refund).toMatchObject({ action: 'create' });
    const proposal = preview.proposals.find((p) => p.group === refund.group)!;
    expect(proposal.defaultSelected).toBe(false);
    expect(preview.check.statementTotal).toBe(82.21);
  });
});
