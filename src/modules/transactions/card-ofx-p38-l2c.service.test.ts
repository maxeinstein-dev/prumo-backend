import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeServices, resetStore, seedAccount, seedShare, seedTransaction, seedPerson, store, fakePrisma } from './__fixtures__/card-ofx-fake-db.js';
import { buildCardOfxPreview, confirmCardOfxImport, type ResolvedCardAccount } from './card-ofx-import.service.js';
import type { CardOfxConfirmRequest, CardOfxPreviewResponse } from './card-ofx-import.types.js';

vi.mock('../../shared/db/prisma.js', async () => ({ prisma: (await import('./__fixtures__/card-ofx-fake-db.js')).fakePrisma }));
vi.mock('./transactions.service.js', async () => {
  const { fakeServices: s } = await import('./__fixtures__/card-ofx-fake-db.js');
  return { createTransaction: s.createTransaction, deleteTransaction: s.deleteTransaction, updateTransaction: s.updateTransaction, payCreditCardInvoice: s.payCreditCardInvoice, undoCreditCardPayment: s.undoCreditCardPayment };
});
vi.mock('../recurring-transactions/recurring-follow.js', () => ({ followLastAmountInTx: vi.fn(async () => null) }));
vi.mock('../categories/categories.service.js', async () => ({ createCategory: (await import('./__fixtures__/card-ofx-fake-db.js')).fakeServices.createCategory }));

// P38 L2 second review. Invented data only.
const HH = 'hh-1';
const CARD = 'card-1';
const BANK = 'bank-1';

interface Trn { fitid: string; date: string; amount: string; memo: string }
function ofx(trns: Trn[], start: string, end: string): Buffer {
  const body = trns
    .map((t) => `<STMTTRN>\n<TRNTYPE>${t.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'}</TRNTYPE>\n<DTPOSTED>${t.date}000000[-3:BRT]</DTPOSTED>\n<TRNAMT>${t.amount}</TRNAMT>\n<FITID>${t.fitid}</FITID>\n<MEMO>${t.memo}</MEMO>\n</STMTTRN>`)
    .join('\n');
  return Buffer.from(
    ['OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'CHARSET:1252', '<OFX>', '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>', '<BANKTRANLIST>',
      `<DTSTART>${start}000000[-3:BRT]</DTSTART>`, `<DTEND>${end}000000[-3:BRT]</DTEND>`, body, '</BANKTRANLIST>', '</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>', '</OFX>'].join('\n'),
    'utf8',
  );
}

function cardWith(closingDay: number | null, dueDay: number): ResolvedCardAccount {
  const card = seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', dueDay, closingDay });
  seedAccount({ id: BANK, householdId: HH, name: 'Conta Teste', type: 'CHECKING' });
  return { id: card.id, name: card.name, type: 'CREDIT' as ResolvedCardAccount['type'], householdId: HH, dueDay, closingDay };
}

function confirmRequest(preview: CardOfxPreviewResponse, over: Partial<CardOfxConfirmRequest> = {}): CardOfxConfirmRequest {
  return {
    accountId: preview.accountId,
    monthKey: preview.monthKey,
    periodEnd: preview.period.end,
    lines: preview.lines.map(({ status: _s, group: _g, ...line }) => line),
    ledgerBalance: preview.ledgerBalance,
    paymentLineRef: preview.payment?.ref ?? null,
    selectedGroups: preview.proposals.filter((p) => p.defaultSelected).map((p) => p.group),
    categoryMap: preview.categoryMap.map((e) => ({ key: e.key, type: e.type, target: { kind: 'default' as const } })),
    payment: null,
    ...over,
  };
}

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

describe('card OFX import (L2 second review): the previous invoice follows the card\'s closing date, not the due month', () => {
  const rows = (start: string) => seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 729.9, date: start, description: 'Compra antiga' });

  it('due on the 3rd (closing derived as the 26th): a statement closing 26/09 pays the invoice of 08, compared with its own window (26/07..25/08)', async () => {
    const card = cardWith(null, 3);
    rows('2026-08-10');
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'p', date: '20260901', amount: '2224.90', memo: 'Pagamento recebido' }, { fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260826', '20260926'),
    });

    expect(preview.payment).toMatchObject({ invoiceMonthKey: '2026-08', invoiceAmount: 729.9, exceedsInvoice: true });
  });

  it('closing on the 28th, due on the 5th: the payment is compared with the previous invoice (08) and new installments fall in the right invoice', async () => {
    const card = cardWith(28, 5);
    rows('2026-08-10');
    const buffer = ofx(
      [{ fitid: 'p', date: '20260901', amount: '2224.90', memo: 'Pagamento recebido' }, { fitid: 'm', date: '20260910', amount: '-33.00', memo: 'Loja de Moveis - Parcela 1/3' }],
      '20260829', '20260928',
    );
    const preview = await buildCardOfxPreview({ account: card, buffer });
    expect(preview.payment).toMatchObject({ invoiceMonthKey: '2026-08', invoiceAmount: 729.9 });

    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });

    const plan = store.transactions.filter((t) => t.installmentId !== null).sort((a, b) => a.installmentNumber! - b.installmentNumber!);
    expect(plan.map((t) => t.date)).toEqual(['2026-09-10', '2026-10-10', '2026-11-10']);
  });

  it('closing on the 28th: applying the payment pays the invoice of 08 (the card\'s own key), not 09', async () => {
    const card = cardWith(28, 5);
    rows('2026-08-10');
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'p', date: '20260901', amount: '500.00', memo: 'Pagamento recebido' }, { fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260829', '20260928'),
    });

    await confirmCardOfxImport({ request: confirmRequest(preview, { payment: { apply: true, sourceAccountId: BANK } }), account: card });

    expect(fakeServices.payCreditCardInvoice).toHaveBeenCalledWith(expect.objectContaining({ month: '2026-08' }));
  });

  it('due on the 9th (closing 2): unchanged, the previous invoice is 09 for an October invoice', async () => {
    const card = cardWith(2, 9);
    rows('2026-08-10');
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'p', date: '20260903', amount: '500.00', memo: 'Pagamento recebido' }, { fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260902', '20261002'),
    });

    expect(preview.monthKey).toBe('2026-10');
    expect(preview.payment).toMatchObject({ invoiceMonthKey: '2026-09' });
  });
});

describe('card OFX import (L2 second review): future installments follow the recorded day', () => {
  it('3/10 dated by the bank on 15/08, imported in the statement closing 02/11: 4/10 is in the next invoice, not on 15/09', async () => {
    const card = cardWith(2, 9);
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 5, date: '2026-08-01', description: 'Compra de agosto', sourceRef: 'maxfin:2026-08:credit:1' });
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'ca', date: '20260815', amount: '-100.00', memo: 'Curso Alfa - Parcela 3/10' }], '20261002', '20261102'),
    });

    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });

    const plan = store.transactions.filter((t) => t.installmentId !== null).sort((a, b) => a.installmentNumber! - b.installmentNumber!);
    expect(plan.slice(0, 3).map((t) => [t.installmentNumber, t.date])).toEqual([[3, '2026-10-02'], [4, '2026-11-02'], [5, '2026-12-02']]);
    const invoices = plan.map((t) => t.date.slice(0, 7));
    expect(new Set(invoices).size).toBe(plan.length);
  });
});

describe('card OFX import (L2 second review): a consumed future keeps its day', () => {
  it('4/10 stored on 15/11 against a bank line of 15/08: the row stays on 15/11 and the closing is explained', async () => {
    const card = cardWith(2, 9);
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 5, date: '2026-08-01', description: 'Compra de agosto', sourceRef: 'maxfin:2026-08:credit:1' });
    seedTransaction({
      householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 100, date: '2026-10-15', description: 'Curso Alfa - Parcela 4/10', sourceRef: 'ofx:abc:0a1b2c3d:f1',
      installmentId: 'ofx:abc', installmentNumber: 4, totalInstallments: 10, notes: null,
    });
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'abc', date: '20260815', amount: '-100.00', memo: 'Curso Alfa - Parcela 4/10' }], '20261002', '20261102'),
    });

    const proposal = preview.proposals.find((p) => p.kind === 'consume-future')!;
    expect(proposal.result?.date).toBe('2026-10-15');
    expect(preview.closing).toMatchObject({ recordedTotal: 100, delta: 0, explained: true });
    await confirmCardOfxImport({ request: confirmRequest(preview), account: card });
    expect(store.transactions.find((t) => t.installmentNumber === 4)!.date).toBe('2026-10-15');
  });
});

describe('card OFX import (L2 second review): the row lock of the amount update', () => {
  it('a share that the recompute did not see (created after the preview) stops the update under the lock: skipped, amount stays', async () => {
    const card = cardWith(2, 9);
    seedPerson({ householdId: HH, name: 'Fulana' });
    const row = seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 420, date: '2026-09-12', description: 'Mercado Beta' });
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'm1', date: '20260912', amount: '-385.00', memo: 'Mercado Beta' }], '20260902', '20261002') });
    seedShare(row.id, store.people[0]!.id);
    // The confirm's recompute reads the shares through findMany: make it blind to this one, so only the lock can see it.
    vi.spyOn(fakePrisma.transactionShare, 'findMany').mockImplementation((() => Promise.resolve([])) as never);
    vi.spyOn(fakePrisma.settlement, 'findMany').mockImplementation((() => Promise.resolve([])) as never);

    const result = await confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [preview.proposals[0]!.group] }), account: card });

    expect(result).toMatchObject({ enriched: 0, skipped: 1 });
    expect(store.transactions.find((t) => t.id === row.id)!.amount).toBe(420);
  });
});

describe('card OFX import (L2 third review): month override, periodEnd coherence, clients without periodEnd', () => {
  const stmt = (card: ResolvedCardAccount, over?: { year: number; month: number }) =>
    buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'p', date: '20260901', amount: '500.00', memo: 'Pagamento recebido' }, { fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260829', '20260928'),
      ...(over ? { options: { monthOverride: over } } : {}),
    });

  it('a month chosen by hand moves the window and the previous invoice to that month, not to the file\'s closing', async () => {
    const card = cardWith(28, 5);
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 300, date: '2026-10-05', description: 'Compra de outubro' });

    const preview = await stmt(card, { year: 2026, month: 11 });

    expect(preview.monthSource).toBe('override');
    expect(preview.payment).toMatchObject({ invoiceMonthKey: '2026-10', invoiceAmount: 300 });
    expect(preview.closing).toMatchObject({ periodStart: '2026-10-28', periodEnd: '2026-11-28' });
  });

  it('confirm with an override and no periodEnd pays the same invoice as the preview showed', async () => {
    const card = cardWith(28, 5);
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 300, date: '2026-10-05', description: 'Compra de outubro' });
    const preview = await stmt(card, { year: 2026, month: 11 });

    await confirmCardOfxImport({ request: confirmRequest(preview, { periodEnd: undefined, monthSource: 'override', payment: { apply: true, sourceAccountId: BANK } }), account: card });

    expect(fakeServices.payCreditCardInvoice).toHaveBeenCalledWith(expect.objectContaining({ month: '2026-10' }));
  });

  it('refuses a periodEnd that does not lead to the monthKey by the preview\'s own rule (400, nothing written)', async () => {
    const card = cardWith(2, 9);
    const preview = await buildCardOfxPreview({ account: card, buffer: ofx([{ fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260902', '20261002') });
    const before = store.transactions.length;

    await expect(confirmCardOfxImport({ request: confirmRequest(preview, { periodEnd: '2026-12-02' }), account: card })).rejects.toMatchObject({ statusCode: 400 });
    expect(store.transactions).toHaveLength(before);
  });

  it('an old client (no periodEnd, no monthSource): a card with a closing day gets the preview\'s window; one whose closing is only derived from a due day before it is derived too, and refused only when a line sits on or after that day', async () => {
    const card = cardWith(28, 5);
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 729.9, date: '2026-08-10', description: 'Compra antiga' });
    const preview = await stmt(card);
    await confirmCardOfxImport({ request: confirmRequest(preview, { periodEnd: undefined, payment: { apply: true, sourceAccountId: BANK } }), account: card });
    expect(fakeServices.payCreditCardInvoice).toHaveBeenCalledWith(expect.objectContaining({ month: '2026-08' }));

    // A card with no closing day and a due day before its (derived) closing: the closing date is derived the same way. The confirm
    // refuses only when a line is dated on that derived closing day or after it (the file's real closing is then another one).
    resetStore();
    const derived = cardWith(null, 3);
    const quiet = await buildCardOfxPreview({ account: derived, buffer: ofx([{ fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260826', '20260926') });
    await expect(confirmCardOfxImport({ request: confirmRequest(quiet, { periodEnd: undefined }), account: derived })).resolves.toBeTruthy();

    resetStore();
    const risky = cardWith(null, 3);
    const edge = await buildCardOfxPreview({ account: risky, buffer: ofx([{ fitid: 'a', date: '20260926', amount: '-40.00', memo: 'Livraria Nova' }], '20260826', '20260927') });
    await expect(confirmCardOfxImport({ request: confirmRequest(edge, { periodEnd: undefined }), account: risky })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('card OFX import (L2 third review): an installment recorded by an earlier import in a past invoice', () => {
  it('names the series: "a parcela 3/10 foi gravada em 15/08/2026 por uma importação anterior"', async () => {
    const card = cardWith(2, 9);
    const buffer = ofx([{ fitid: 'ca', date: '20260815', amount: '-100.00', memo: 'Curso Alfa - Parcela 3/10' }], '20261002', '20261102');
    const first = await buildCardOfxPreview({ account: card, buffer });
    const ref = first.lines[0]!.ref;
    // What the old rule left behind: the row on the bank's day (15/08), tied to the line by its ref.
    seedTransaction({
      householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 100, date: '2026-08-15', description: 'Curso Alfa - Parcela 3/10', sourceRef: ref,
      installmentId: 'ofx:ca', installmentNumber: 3, totalInstallments: 10,
    });

    const again = await buildCardOfxPreview({ account: card, buffer });

    const text = again.warnings.join(' ');
    expect(text).toMatch(/parcela 3\/10/);
    expect(text).toContain('15/08/2026');
    expect(text).toMatch(/importação anterior/);
  });
});



describe('card OFX import (L2 fourth review): an adjust that undoes recorded payments is never ticked by default', () => {
  it('proposal adjust comes with defaultApply false and a warning saying what would be undone', async () => {
    const card = cardWith(2, 9);
    seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 600, date: '2026-08-10', description: 'Compra antiga' });
    seedTransaction({ householdId: HH, accountId: BANK, type: 'EXPENSE', amount: 480, date: '2026-09-03', description: 'Pagamento de fatura - 09/2026', attachmentUrl: 'invoice_pay:card-1:2026-8' });
    const preview = await buildCardOfxPreview({
      account: card,
      buffer: ofx([{ fitid: 'p', date: '20260903', amount: '500.00', memo: 'Pagamento recebido' }, { fitid: 'a', date: '20260910', amount: '-40.00', memo: 'Livraria Nova' }], '20260902', '20261002'),
    });

    expect(preview.payment).toMatchObject({ proposal: 'adjust', exceedsInvoice: false, defaultApply: false });
    expect(preview.warnings.join(' ')).toMatch(/desfaz o pagamento registrado.*vem desmarcado/);
  });
});
