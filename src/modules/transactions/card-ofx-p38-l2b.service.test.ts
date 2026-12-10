import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakePrisma, fakeServices, resetStore, seedAccount, seedPerson, seedShare, seedTransaction, store } from './__fixtures__/card-ofx-fake-db.js';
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

const PAYMENT_TAG = 'invoice_pay:card-1:2026-11';

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

const MERCADO: Trn[] = [{ fitid: 'm1', date: '20260912', amount: '-385.00', memo: 'Mercado Beta' }];

describe('card OFX import (P38 L2 review): a possible pair whose row cannot take a new amount', () => {
  let card: ResolvedCardAccount;
  const mercadoRow = (extra: Record<string, unknown> = {}) =>
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 420, date: '2026-09-12', description: 'Mercado Beta', categoryName: 'GROCERIES', ...extra });

  beforeEach(() => {
    card = seedCard();
  });

  it.each<[string, (id: string) => Record<string, unknown> | void, string, RegExp]>([
    ['split with a person', (id) => { seedShare(id, store.people[0]!.id); return {}; }, 'split', /dividido com Fulana; ajuste pelo Extrato/],
    ['isSplit flag', () => ({ isSplit: true }), 'split', /dividido; ajuste pelo Extrato/],
    ['installment', () => ({ installmentId: 'plan-1', installmentNumber: 2, totalInstallments: 5 }), 'installment', /parcela; ajuste pelo Extrato/],
    ['recurrence occurrence', () => ({ recurringTransactionId: 'rec-1' }), 'recurrence', /recorr[eê]ncia; ajuste pelo Extrato/],
  ])('%s: still a possible pair, "update" is not offered and the warning says why', async (_label, prepare, kind, text) => {
    seedPerson({ householdId: HH, name: 'Fulana' });
    const seeded = mercadoRow();
    const extra = prepare(seeded.id);
    if (extra) Object.assign(seeded, extra);

    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });

    expect(preview.proposals).toHaveLength(1);
    expect(preview.proposals[0]).toMatchObject({ kind: 'enrich-near', reason: 'value-differs', defaultSelected: false, updateBlocked: { kind } });
    expect(preview.warnings.join(' ')).toMatch(text);
  });

  it('refuses to apply "update" on such a row (400, nothing written) but accepts "create another" and "leave"', async () => {
    mercadoRow({ installmentId: 'plan-1', installmentNumber: 2, totalInstallments: 5 });
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });
    const group = preview.proposals[0]!.group;
    const before = JSON.stringify(store.transactions);

    await expect(confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [group] }), account: card })).rejects.toMatchObject({ statusCode: 400 });
    expect(JSON.stringify(store.transactions)).toBe(before);

    const apart = await confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [], createInstead: [group] }), account: card });
    expect(apart).toMatchObject({ created: 1, enriched: 0 });
    expect(store.transactions.find((t) => t.amount === 420)).toBeTruthy();
  });

  it('a row that is free still takes the update', async () => {
    mercadoRow();
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });
    expect(preview.proposals[0]!.updateBlocked).toBeNull();
    const result = await confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [preview.proposals[0]!.group] }), account: card });
    expect(result.enriched).toBe(1);
  });

  it('puts the line of a possible pair in the category map, so "create another" can pick a category', async () => {
    mercadoRow();
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx(MERCADO) });

    expect(preview.categoryMap.map((e) => e.key)).toContain('Mercado Beta');
    expect(preview.categoryMap.find((e) => e.key === 'Mercado Beta')).toMatchObject({ type: 'EXPENSE' });
  });
});

describe('card OFX import (P38 L2 review): an installment line the bank dated on the original purchase day', () => {
  it('keeps the card row inside the window (the bank day goes to the notes) and the closing is explained', async () => {
    const card = seedCard();
    seedTransaction({
      householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 100, date: '2026-10-01', description: 'Curso Alfa 3/10', sourceRef: 'maxfin:2026-10:credit:1',
      installmentId: 'maxfin:curso-alfa:10', installmentNumber: 3, totalInstallments: 10, categoryName: 'EDUCATION',
    });
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 5, date: '2026-08-01', description: 'Compra de agosto', sourceRef: 'maxfin:2026-08:credit:1' });

    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'ca', date: '20260615', amount: '-100.00', memo: 'Curso Alfa - Parcela 3/10' }]),
    });

    const proposal = preview.proposals.find((p) => p.target?.description === 'Curso Alfa 3/10')!;
    expect(proposal.result?.date).toBe('2026-10-01');
    expect(proposal.result?.notesAppend ?? '').toMatch(/15\/06|06-15|2026/);
    expect(preview.closing.components.outsideWindow).toBe(0);
    expect(preview.closing).toMatchObject({ recordedTotal: 100, delta: 0, explained: true });
  });
});

describe('card OFX import (P38 L2 review): a purchase paid in advance by someone else, equal values', () => {
  it('pairs the purchase closest to the payment (09/12, not 01/12)', async () => {
    const card = seedCard();
    seedAccount({ id: 'x', householdId: HH, name: 'x', type: 'CHECKING' });
    seedTransaction({ householdId: HH, accountId: BANK, type: 'EXPENSE', amount: 500, date: '2026-12-03', description: 'Pagamento de fatura - 12/2026', attachmentUrl: PAYMENT_TAG });
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx(
        [
          { fitid: 'pm', date: '20261203', amount: '500.00', memo: 'Pagamento recebido' },
          { fitid: 'a', date: '20261203', amount: '-50.00', memo: 'Loja Gama' },
          { fitid: 'b', date: '20261209', amount: '-50.00', memo: 'Loja Delta' },
          { fitid: 'pa', date: '20261210', amount: '50.00', memo: 'Pagamento recebido' },
        ],
        { start: '20261202', end: '20270102' },
      ),
    });

    const of = (memo: string) => preview.proposals.find((p) => preview.lines.find((l) => l.ref === p.refs[0])!.memo === memo && p.kind === 'create')!;
    expect(of('Loja Delta')).toMatchObject({ defaultSelected: false, reason: 'third-party-paid' });
    expect(of('Loja Gama')).toMatchObject({ defaultSelected: true, reason: null });
  });
});
