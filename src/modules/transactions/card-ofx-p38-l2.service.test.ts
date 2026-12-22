import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakePrisma, fakeServices, resetStore, seedAccount, seedTransaction, store } from './__fixtures__/card-ofx-fake-db.js';
import { buildCardOfxPreview, confirmCardOfxImport, type ResolvedCardAccount } from './card-ofx-import.service.js';
import type { CardOfxConfirmRequest, CardOfxPreviewResponse } from './card-ofx-import.types.js';
import type { MaxFinCategoryMapInput } from './maxfin-import.types.js';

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
vi.mock('../recurring-transactions/recurring-follow.js', () => ({ followLastAmountInTx: vi.fn(async () => null) }));
vi.mock('../categories/categories.service.js', async () => ({
  createCategory: (await import('./__fixtures__/card-ofx-fake-db.js')).fakeServices.createCategory,
}));

// P38 L2. Invented data only: stores, amounts and ids are fictitious. Card closes on the 2nd and is due on the 9th, so an
// OFX of 02/09..02/10 is the invoice of 2026-10 and the previous invoice (2026-09) runs from 02/08 to 01/09.

const HH = 'hh-1';
const CARD = 'card-1';
const BANK = 'bank-1';
const OTHER_BANK = 'bank-2';

interface Trn {
  fitid: string;
  date: string;
  amount: string;
  memo: string;
}

function ofx(trns: Trn[], opts: { start?: string; end?: string } = {}): Buffer {
  const body = trns
    .map(
      (t) =>
        `<STMTTRN>\n<TRNTYPE>${t.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'}</TRNTYPE>\n<DTPOSTED>${t.date}000000[-3:BRT]</DTPOSTED>\n` +
        `<TRNAMT>${t.amount}</TRNAMT>\n<FITID>${t.fitid}</FITID>\n<MEMO>${t.memo}</MEMO>\n</STMTTRN>`,
    )
    .join('\n');
  return Buffer.from(
    [
      'OFXHEADER:100',
      'DATA:OFXSGML',
      'VERSION:102',
      'CHARSET:1252',
      '<OFX>',
      '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>',
      '<BANKTRANLIST>',
      `<DTSTART>${opts.start ?? '20260902'}000000[-3:BRT]</DTSTART>`,
      `<DTEND>${opts.end ?? '20261002'}000000[-3:BRT]</DTEND>`,
      body,
      '</BANKTRANLIST>',
      '</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>',
      '</OFX>',
    ].join('\n'),
    'utf8',
  );
}

function seedCard(): ResolvedCardAccount {
  const card = seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', dueDay: 9, closingDay: 2 });
  seedAccount({ id: BANK, householdId: HH, name: 'Conta Teste', type: 'CHECKING' });
  seedAccount({ id: OTHER_BANK, householdId: HH, name: 'Outra Conta', type: 'CHECKING' });
  return { id: card.id, name: card.name, type: 'CREDIT' as ResolvedCardAccount['type'], householdId: HH, dueDay: card.dueDay, closingDay: card.closingDay };
}

function acceptedMap(preview: CardOfxPreviewResponse): MaxFinCategoryMapInput[] {
  return preview.categoryMap.map((entry) => {
    const s = entry.suggestion;
    const target: MaxFinCategoryMapInput['target'] = s.kind === 'system' ? { kind: 'system', categoryName: s.categoryName! } : { kind: 'default' };
    return { key: entry.key, type: entry.type, target };
  });
}

function confirmRequest(preview: CardOfxPreviewResponse, overrides: Partial<CardOfxConfirmRequest> = {}): CardOfxConfirmRequest {
  return {
    accountId: preview.accountId,
    monthKey: preview.monthKey,
    lines: preview.lines.map(({ status: _status, group: _group, ...line }) => line),
    ledgerBalance: preview.ledgerBalance,
    paymentLineRef: preview.payment?.ref ?? null,
    selectedGroups: preview.proposals.filter((p) => p.suggested).map((p) => p.group),
    categoryMap: acceptedMap(preview),
    payment: null,
    ...overrides,
  };
}

const PAYMENT_TAG = 'invoice_pay:card-1:2026-8';

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

describe('card OFX import (P38 L2): same day, similar name, another amount', () => {
  let card: ResolvedCardAccount;

  const MERCADO: Trn[] = [{ fitid: 'm1', date: '20260912', amount: '-385.00', memo: 'Mercado Beta' }];

  beforeEach(() => {
    card = seedCard();
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 420, date: '2026-09-12', description: 'Mercado Beta', categoryName: 'GROCERIES' });
  });

  it('answers a possible pair with difference 35, not a new purchase, and does not call the difference explained', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });

    expect(preview.proposals).toHaveLength(1);
    expect(preview.proposals[0]).toMatchObject({
      kind: 'enrich-near',
      reason: 'value-differs',
      suggested: false,
      difference: -35,
      target: { amount: 420, description: 'Mercado Beta', date: '2026-09-12' },
    });
    expect(preview.totals.create).toBe(0);
    expect(preview.closing).toMatchObject({ delta: -35, pendingPairs: 1, explained: false });
    expect(preview.warnings.join(' ')).toMatch(/possível par|possíveis pares/);
  });

  it('updates the app value to the bank value when the user ticks the pair', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });

    const result = await confirmCardOfxImport({
      request: confirmRequest(preview, { selectedGroups: [preview.proposals[0]!.group] }),
      account: card,
    });

    expect(result).toMatchObject({ enriched: 1, created: 0 });
    const cardRows = store.transactions.filter((t) => t.accountId === CARD);
    expect(cardRows).toHaveLength(1);
    expect(cardRows[0]).toMatchObject({ amount: 385, description: 'Mercado Beta' });
    const again = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });
    expect(again.lines.every((l) => l.status === 'reconciled')).toBe(true);
  });

  it('creates the line apart, keeping the 420, when the user chooses "create another" (createInstead)', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });

    const result = await confirmCardOfxImport({
      request: confirmRequest(preview, { selectedGroups: [], createInstead: [preview.proposals[0]!.group] }),
      account: card,
    });

    expect(result).toMatchObject({ created: 1, enriched: 0 });
    const amounts = store.transactions.filter((t) => t.accountId === CARD).map((t) => t.amount).sort();
    expect(amounts).toEqual([385, 420]);
  });

  it('refuses createInstead for a group that is not a possible pair, or one also ticked, writing nothing', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx([...MERCADO, { fitid: 'n1', date: '20260915', amount: '-40.00', memo: 'Livraria Nova' }]) });
    const pair = preview.proposals.find((p) => p.reason === 'value-differs')!;
    const create = preview.proposals.find((p) => p.kind === 'create')!;
    const before = store.transactions.length;

    await expect(
      confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [], createInstead: [create.group] }), account: card }),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [pair.group], createInstead: [pair.group] }), account: card }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(store.transactions).toHaveLength(before);
  });
});

describe('card OFX import (P38 L2): the payment against the invoice it pays', () => {
  let card: ResolvedCardAccount;

  beforeEach(() => {
    card = seedCard();
  });

  it('warns and does not tick a payment of 2.224,90 against a 729,90 invoice', async () => {
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 729.9, date: '2026-08-20', description: 'Compra de agosto' });
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([
        { fitid: 'p1', date: '20260909', amount: '2224.90', memo: 'Pagamento recebido' },
        { fitid: 'n1', date: '20260915', amount: '-40.00', memo: 'Livraria Nova' },
      ]),
    });

    expect(preview.payment).toMatchObject({ amount: 2224.9, proposal: 'create', invoiceAmount: 729.9, exceedsInvoice: true, defaultApply: false });
    expect(preview.warnings.join(' ')).toMatch(/2\.224,90.*729,90/);
  });

  it('keeps the payment ticked when it fits the invoice, or when the app holds no purchase of that invoice to compare', async () => {
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 729.9, date: '2026-08-20', description: 'Compra de agosto' });
    const fits = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'p1', date: '20260909', amount: '729.90', memo: 'Pagamento recebido' }, { fitid: 'n1', date: '20260915', amount: '-40.00', memo: 'Livraria Nova' }]) });
    expect(fits.payment).toMatchObject({ invoiceAmount: 729.9, exceedsInvoice: false, defaultApply: true });

    resetStore();
    const empty = seedCard();
    const unknown = await buildCardOfxPreview({ account: empty, buffer: ofx([{ fitid: 'p1', date: '20260909', amount: '2224.90', memo: 'Pagamento recebido' }, { fitid: 'n1', date: '20260915', amount: '-40.00', memo: 'Livraria Nova' }]) });
    expect(unknown.payment).toMatchObject({ invoiceAmount: null, exceedsInvoice: false, defaultApply: true });
  });

  it('leaves a payment already right alone: cash from the bank plus a refund recorded on the card itself', async () => {
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 1000, date: '2026-08-20', description: 'Compra de agosto' });
    seedTransaction({ householdId: HH, accountId: BANK, type: 'EXPENSE', amount: 900, date: '2026-09-09', description: 'Pagamento de fatura - 09/2026', attachmentUrl: PAYMENT_TAG });
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 100, date: '2026-09-09', description: 'Estorno abatido pelo banco', attachmentUrl: PAYMENT_TAG });
    const buffer = ofx([{ fitid: 'p1', date: '20260909', amount: '900.00', memo: 'Pagamento recebido' }, { fitid: 'n1', date: '20260915', amount: '-40.00', memo: 'Livraria Nova' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    expect(preview.payment).toMatchObject({ proposal: 'ok' });
    const text = preview.warnings.join(' ');
    expect(text).not.toMatch(/contas diferentes|pagamentos registrados|troca/);
    const result = await confirmCardOfxImport({ request: confirmRequest(preview, { payment: { apply: true, sourceAccountId: BANK } }), account: card });
    expect(result.payment).toBeNull();
    expect(fakeServices.undoCreditCardPayment).not.toHaveBeenCalled();
    expect(fakeServices.payCreditCardInvoice).not.toHaveBeenCalled();
  });

  it('does not call the card itself "another account" when payments from two bank accounts are replaced', async () => {
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 800, date: '2026-08-20', description: 'Compra de agosto' });
    seedTransaction({ householdId: HH, accountId: BANK, type: 'EXPENSE', amount: 300, date: '2026-09-08', description: 'Pagamento de fatura - 09/2026', attachmentUrl: PAYMENT_TAG });
    seedTransaction({ householdId: HH, accountId: OTHER_BANK, type: 'EXPENSE', amount: 400, date: '2026-09-09', description: 'Pagamento de fatura - 09/2026', attachmentUrl: PAYMENT_TAG });
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 100, date: '2026-09-09', description: 'Estorno abatido pelo banco', attachmentUrl: PAYMENT_TAG });

    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'p1', date: '20260909', amount: '650.00', memo: 'Pagamento recebido' }, { fitid: 'n1', date: '20260915', amount: '-40.00', memo: 'Livraria Nova' }]),
    });

    expect(preview.payment).toMatchObject({ proposal: 'adjust' });
    expect(preview.warnings.join(' ')).toMatch(/2 contas diferentes/);
    expect(preview.warnings.join(' ')).not.toMatch(/3 contas/);
  });
});

describe('card OFX import (P38 L2): a purchase paid in advance by someone else', () => {
  let card: ResolvedCardAccount;

  // Purchases of the holder (Padaria) and one made by a third person (Loja Gama, 90,00) who paid it the next day: the file
  // lists the purchase and a "Pagamento recebido" of exactly 90,00. The previous invoice's payment (500,00) is the other one.
  const THIRD: Trn[] = [
    { fitid: 'pay', date: '20260903', amount: '500.00', memo: 'Pagamento recebido' },
    { fitid: 'g1', date: '20260915', amount: '-90.00', memo: 'Loja Gama' },
    { fitid: 'adv', date: '20260916', amount: '90.00', memo: 'Pagamento recebido' },
    { fitid: 'd1', date: '20260920', amount: '-30.00', memo: 'Padaria Delta' },
  ];

  beforeEach(() => {
    card = seedCard();
    seedTransaction({ householdId: HH, accountId: BANK, type: 'EXPENSE', amount: 500, date: '2026-09-03', description: 'Pagamento de fatura - 09/2026', attachmentUrl: PAYMENT_TAG });
  });

  it('leaves both the purchase and its payment unticked by default and says so; the holder\'s own purchase stays ticked', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(THIRD) });

    const byMemo = (memo: string) => preview.proposals.find((p) => preview.lines.find((l) => l.ref === p.refs[0])!.memo === memo && (memo !== 'Pagamento recebido' || p.kind === 'advance-payment'))!;
    expect(byMemo('Loja Gama')).toMatchObject({ kind: 'create', suggested: false, reason: 'third-party-paid' });
    expect(byMemo('Pagamento recebido')).toMatchObject({ kind: 'advance-payment', suggested: false, reason: 'third-party-paid' });
    expect(byMemo('Padaria Delta')).toMatchObject({ kind: 'create', suggested: true, reason: null });

    const text = preview.warnings.join(' ');
    expect(text).toMatch(/terceiro/);
    expect(text).toMatch(/não lança|não são lançad/);
    // No sentence tells the user an advance payment WILL be recorded when none is ticked.
    expect(text).not.toMatch(/pagamento\(s\) antecipado\(s\) a registrar como crédito/);
  });

  it('does not call the difference "not explained": it is exactly what was left out on purpose', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(THIRD) });

    // P50 09: the holder's own purchase is not ticked either, so it is missing too (uncreated), but only the third person's is "on purpose".
    expect(preview.closing).toMatchObject({ ofxTotal: 120, recordedTotal: 0, delta: 120, explained: true, leftOutOnPurpose: 90 });
    expect(preview.closing.components).toMatchObject({ uncreated: 120, residual: 0 });
  });

  it('applies the default without writing the third person\'s purchase or payment', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(THIRD) });

    const result = await confirmCardOfxImport({ request: confirmRequest(preview), account: card });

    expect(result).toMatchObject({ created: 1, advancePayments: 0 });
    expect(store.transactions.filter((t) => t.accountId === CARD).map((t) => t.description)).toEqual(['Padaria Delta']);
  });

  it('pairs only equal values: a payment of another amount leaves the purchase ticked', async () => {
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([THIRD[0]!, THIRD[1]!, { ...THIRD[2]!, amount: '95.00' }, THIRD[3]!]),
    });

    const gama = preview.proposals.find((p) => preview.lines.find((l) => l.ref === p.refs[0])!.memo === 'Loja Gama')!;
    expect(gama).toMatchObject({ suggested: true, reason: null });
  });
});

describe('card OFX import (P38 L2): the warning about a line the statement changed says what changed', () => {
  const opts = { start: '20261002', end: '20261102' };
  let card: ResolvedCardAccount;

  beforeEach(() => {
    card = seedCard();
  });

  async function importFirst(trns: Trn[]) {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(trns, opts) });
    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });
  }

  it('no warning when only the day changed: the line takes the row that already holds it (P50 16)', async () => {
    await importFirst([{ fitid: 'c1', date: '20261006', amount: '-71.46', memo: 'Loja Beta' }]);

    const changed = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'c1', date: '20261007', amount: '-71.46', memo: 'Loja Beta' }], opts) });

    expect(changed.warnings.filter((w) => w.includes('mudaram'))).toEqual([]);
    expect(changed.check).toMatchObject({ missing: [], extra: [], matched: [{ pending: true }] });
    expect(changed.proposals).toMatchObject([{ kind: 'enrich-exact', result: { date: '2026-10-07' } }]);
  });

  it('names the day and the value when both changed, each with its two sides', async () => {
    await importFirst([{ fitid: 'c4', date: '20261006', amount: '-71.46', memo: 'Loja Beta' }]);

    const changed = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'c4', date: '20261007', amount: '-71.48', memo: 'Loja Beta' }], opts) });

    const text = changed.warnings.find((w) => w.includes('mudaram'))!;
    expect(text).toMatch(/mudou o valor e o dia/);
    expect(text).toContain('06/10/2026');
    expect(text).toContain('07/10/2026');
  });

  it('names the description when only the description changed', async () => {
    await importFirst([{ fitid: 'c2', date: '20261006', amount: '-71.46', memo: 'Loja Beta' }]);

    const changed = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'c2', date: '20261006', amount: '-71.46', memo: 'Loja Beta Centro' }], opts) });

    const text = changed.warnings.find((w) => w.includes('mudaram'))!;
    expect(text).toMatch(/mudou a descrição/);
    expect(text).toContain('Loja Beta Centro');
  });

  it('names the value when the value changed, with both values', async () => {
    await importFirst([{ fitid: 'c3', date: '20261006', amount: '-71.46', memo: 'Loja Beta' }]);

    const changed = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'c3', date: '20261006', amount: '-70.00', memo: 'Loja Beta' }], opts) });

    const text = changed.warnings.find((w) => w.includes('mudaram'))!;
    expect(text).toMatch(/mudou o valor/);
    expect(text).toContain('71,46');
    expect(text).toContain('70,00');
  });
});

describe('card OFX import (P38 L2): a partial credit ties to its purchase', () => {
  let card: ResolvedCardAccount;

  beforeEach(() => {
    card = seedCard();
  });

  it('shows the origin in the preview and records the credit in the purchase\'s category, noting where it came from', async () => {
    // The card already holds the purchase (typed by hand, with a category); the credit is the only new line.
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 149.9, date: '2026-09-03', description: 'Loja Mu', categoryName: 'ONLINE_SHOPPING' });
    const buffer = ofx([{ fitid: 'mu-c', date: '20260910', amount: '30.00', memo: 'Estorno de "Loja Mu" (Loja Mu)' }]);

    const preview = await buildCardOfxPreview({ account: card, buffer });

    const credit = preview.proposals[0]!;
    expect(credit).toMatchObject({ kind: 'create', origin: { source: 'card', description: 'Loja Mu', amount: 149.9, categoryName: 'ONLINE_SHOPPING' } });

    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });

    const created = store.transactions.find((t) => t.sourceRef?.startsWith('ofx:'))!;
    expect(created).toMatchObject({ type: 'INCOME', amount: 30, isRefund: true, categoryName: 'ONLINE_SHOPPING' });
    expect(created.notes).toContain('Loja Mu');
  });

  it('leaves the credit loose (no origin, no note) when no purchase is a clear candidate', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'mu-c', date: '20260910', amount: '30.00', memo: 'Estorno de "Loja Mu"' }]) });

    expect(preview.proposals[0]).toMatchObject({ kind: 'create', origin: null });
    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });
    expect(store.transactions.find((t) => t.sourceRef?.startsWith('ofx:'))!.notes).toBeNull();
  });

  it('uses the category of the purchase line of the same file when that is where the origin is', async () => {
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([
        { fitid: 'mu', date: '20260903', amount: '-149.90', memo: 'Loja Mu' },
        { fitid: 'mu-c', date: '20260910', amount: '30.00', memo: 'Estorno de "Loja Mu"' },
      ]),
    });
    const purchase = preview.categoryMap.find((e) => e.type === 'EXPENSE')!;
    const request = confirmRequest(preview, { categoryMap: [{ key: purchase.key, type: 'EXPENSE', target: { kind: 'system', categoryName: 'ONLINE_SHOPPING' } }] });

    await confirmCardOfxImport({ request, account: card });

    const credit = store.transactions.find((t) => t.type === 'INCOME' && t.sourceRef?.startsWith('ofx:'))!;
    expect(credit).toMatchObject({ isRefund: true, categoryName: 'ONLINE_SHOPPING' });
  });
});

describe('card OFX import (P38 L2): the preview compares with the real window of the invoice', () => {
  let card: ResolvedCardAccount;

  beforeEach(() => {
    card = seedCard();
  });

  // The card closes on the 2nd: Cartões counts 02/09..01/10 in the October invoice. This file lists a purchase on 02/10 too
  // (the bank put the closing day in this statement), which Cartões counts in the NEXT invoice.
  const CLOSING_DAY_LINE: Trn[] = [
    { fitid: 'a1', date: '20260910', amount: '-100.00', memo: 'Livraria Nova' },
    { fitid: 'b1', date: '20261002', amount: '-210.00', memo: 'Padaria Delta' },
  ];

  it('reproduction: the total "after importing" is what Cartões will show for that invoice, not the OFX period\'s', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(CLOSING_DAY_LINE) });
    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });

    // What Cartões counts for the invoice of 2026-10 (window 2026-09-02..2026-10-01): the card rows of the window.
    const windowTotal = store.transactions
      .filter((t) => t.accountId === CARD && t.attachmentUrl === null && t.date >= '2026-09-02' && t.date <= '2026-10-01')
      .reduce((total, t) => total + (t.type === 'EXPENSE' ? t.amount : -t.amount), 0);

    expect(windowTotal).toBe(100);
    // P50 09: the preview ticks no new purchase, so what it is missing inside the window is what Cartões shows once it is recorded.
    expect(preview.closing.recordedTotal).toBe(0);
    expect(preview.closing.components.uncreated).toBe(windowTotal);
    expect(preview.closing).toMatchObject({ periodStart: '2026-09-02', periodEnd: '2026-10-02', endInclusive: false });
    expect(preview.closing.components).toMatchObject({ outsideWindow: 210, residual: 0 });
    expect(preview.closing.delta).toBe(310);
    expect(preview.warnings.join(' ')).toMatch(/210,00.*fora da janela/);
  });

  it('a statement that fits the window has nothing outside it', async () => {
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx([CLOSING_DAY_LINE[0]!]) });

    expect(preview.closing.components.outsideWindow).toBe(0);
    expect(preview.warnings.join(' ')).not.toMatch(/fora da janela/);
  });
});

describe('card OFX import (P38 L2): the window comes from the card\'s closing day, not from the statement\'s dates', () => {
  it('a card that closes on the 5th counts 05/09..04/10 even though the statement says 02/09..02/10', async () => {
    resetStore();
    const card = seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', dueDay: 12, closingDay: 5 });
    seedAccount({ id: BANK, householdId: HH, name: 'Conta Teste', type: 'CHECKING' });
    const resolved: ResolvedCardAccount = { id: card.id, name: card.name, type: 'CREDIT' as ResolvedCardAccount['type'], householdId: HH, dueDay: 12, closingDay: 5 };
    const preview = await buildCardOfxPreview({
      account: resolved,
      buffer: ofx([
        { fitid: 'e1', date: '20260903', amount: '-30.00', memo: 'Livraria Nova' },
        { fitid: 'e2', date: '20260910', amount: '-100.00', memo: 'Padaria Delta' },
      ]),
    });

    // 03/09 is before the card's window (starts 05/09): it counts in the previous invoice, named apart.
    expect(preview.closing).toMatchObject({ periodStart: '2026-09-05', periodEnd: '2026-10-05' });
    expect(preview.closing.components.outsideWindow).toBe(30);
    expect(preview.warnings.join(' ')).toMatch(/30,00.*fora da janela/);
  });
});
