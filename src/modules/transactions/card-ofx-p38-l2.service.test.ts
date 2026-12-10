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
    selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group),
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
      defaultSelected: false,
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
