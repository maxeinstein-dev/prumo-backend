import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakePrisma, resetStore, seedAccount, seedPerson, seedTransaction } from './__fixtures__/card-ofx-fake-db.js';
import {
  buildCardOfxPreview,
  confirmCardOfxImport,
  confirmClosingDate,
  parseMonthKey,
  parseSelectedGroups,
  resolveCardAccount,
  validateConfirmLines,
  type ResolvedCardAccount,
} from './card-ofx-import.service.js';
import { applyReviewActions } from './card-ofx-review.service.js';
import { assertNotCardInvoice, confirmImport, parseImportBuffer } from './import.service.js';
import { parseCardOfx } from './parsers/ofx-card.parser.js';
import type { CardOfxConfirmLine, CardOfxConfirmRequest, CardOfxPreviewResponse } from './card-ofx-import.types.js';
import type { MaxFinCategoryMapInput } from './maxfin-import.types.js';
import { ERROR_CODES } from '../../shared/errors/error-codes.js';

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

/**
 * P49 ticket 17: every refusal of the card bill import by OFX (preview, confirm), of the review of the bill and of the
 * statement import by OFX or CSV carries its own code, with the same English sentence and the same status as before. Data
 * the person needs to read (a count, a limit, a name, a description) goes in `params` too. No database: the fake of the
 * card OFX tests. Invented data only: stores, people, amounts and ids below are fictitious.
 */

const HH = 'hh-1';
const CARD = 'card-1';
const OTHER_CARD = 'card-2';
const BANK = 'bank-1';

interface Trn {
  fitid: string;
  date: string;
  amount: string;
  memo: string;
}

const stmttrn = (t: Trn) =>
  `<STMTTRN>\n<TRNTYPE>${t.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'}</TRNTYPE>\n<DTPOSTED>${t.date}000000[-3:BRT]</DTPOSTED>\n` +
  `<TRNAMT>${t.amount}</TRNAMT>\n<FITID>${t.fitid}</FITID>\n<MEMO>${t.memo}</MEMO>\n</STMTTRN>`;

/** An invented card bill (CCSTMTRS). */
function cardOfx(trns: Trn[]): Buffer {
  return Buffer.from(
    [
      'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'CHARSET:1252', '<OFX>',
      '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS>', '<BANKTRANLIST>',
      '<DTSTART>20260902000000[-3:BRT]</DTSTART>', '<DTEND>20261002000000[-3:BRT]</DTEND>',
      trns.map(stmttrn).join('\n'),
      '</BANKTRANLIST>', '</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>', '</OFX>',
    ].join('\n'),
    'utf8',
  );
}

/** An invented bank statement (STMTRS), optionally with a card statement in the same file. */
function bankOfx(trns: Trn[], withCard = false): Buffer {
  const card = withCard ? '<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><BANKTRANLIST></BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>' : '';
  return Buffer.from(
    [
      'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'CHARSET:1252', '<OFX>',
      '<BANKMSGSRSV1><STMTTRNRS><STMTRS>', '<BANKTRANLIST>', trns.map(stmttrn).join('\n'), '</BANKTRANLIST>',
      '</STMTRS></STMTTRNRS></BANKMSGSRSV1>', card, '</OFX>',
    ].join('\n'),
    'utf8',
  );
}

const OCTOBER: Trn[] = [
  { fitid: 'o1', date: '20260912', amount: '-385.00', memo: 'Mercado Beta' },
  { fitid: 'o2', date: '20260915', amount: '-90.00', memo: 'Loja Gama' },
];
/** A row of the card on the day of "Mercado Beta" with another amount: the line is a possible pair (value-differs). */
const mercadoRow = (extra: Record<string, unknown> = {}) =>
  seedTransaction({ householdId: HH, accountId: CARD, type: 'EXPENSE', amount: 420, date: '2026-09-12', description: 'Mercado Beta', categoryName: 'GROCERIES', ...extra });

function seedCard(): ResolvedCardAccount {
  const card = seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', dueDay: 9, closingDay: 2 });
  seedAccount({ id: OTHER_CARD, householdId: HH, name: 'Outro Cartao', type: 'CREDIT', dueDay: 9, closingDay: 2 });
  seedAccount({ id: BANK, householdId: HH, name: 'Conta Teste', type: 'CHECKING' });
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

const groupOf = (preview: CardOfxPreviewResponse, memo: string) => preview.lines.find((l) => l.memo.startsWith(memo))!.group!;

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

/** The code, the status (the error's and the catalog's), the same English sentence and the params. */
async function expectRefusal(
  run: () => unknown,
  code: string,
  status: number,
  message: string | RegExp,
  params?: Record<string, unknown>,
): Promise<void> {
  const error = await refusal(run);
  expect(error).toMatchObject({ code, statusCode: status });
  if (typeof message === 'string') expect(error.message).toBe(message);
  else expect(error.message).toMatch(message);
  expect(error.params).toEqual(params);
  expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status, `${code} in the catalog`).toBe(status);
}

let card: ResolvedCardAccount;
beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
  card = seedCard();
});

describe('P49 17: the file of the card bill (parser and preview)', () => {
  it('a bank statement sent as a card bill: IMPORT_FILE_NOT_CARD_OFX', async () => {
    await expectRefusal(() => parseCardOfx(bankOfx([{ fitid: 'b1', date: '20260910', amount: '-10.00', memo: 'Padaria Teste' }])), 'IMPORT_FILE_NOT_CARD_OFX', 400,
      'Not a credit card invoice: the OFX has no credit card statement (CCSTMTRS). Bank account statements go to POST /transactions/import/preview.');
  });

  it('a bill with no readable line: IMPORT_FILE_EMPTY', async () => {
    await expectRefusal(() => buildCardOfxPreview({ account: card, buffer: cardOfx([]) }), 'IMPORT_FILE_EMPTY', 400, 'No readable transactions found in the card invoice.');
  });

  it('a bill with more lines than one import takes: CARD_OFX_TOO_MANY_LINES with the count and the limit', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ({ fitid: `m${i}`, date: '20260910', amount: '-1.00', memo: `Loja ${i}` }));
    await expectRefusal(() => buildCardOfxPreview({ account: card, buffer: cardOfx(many) }), 'CARD_OFX_TOO_MANY_LINES', 400,
      'The invoice holds 1001 transactions; at most 1000 are imported at once.', { count: 1001, max: 1000 });
  });

  it('the account is not a card: ACCOUNT_NOT_CREDIT_CARD (ticket 10)', async () => {
    await expectRefusal(() => resolveCardAccount(BANK), 'ACCOUNT_NOT_CREDIT_CARD', 400,
      'Account "Conta Teste" is not a credit card: the card invoice import needs a CREDIT account.');
  });
});

describe('P49 17: the confirm of the card bill checks what the client echoes from the preview', () => {
  const line = (patch: Partial<CardOfxConfirmLine> = {}): CardOfxConfirmLine => ({
    ref: 'r1', fitid: 'f1', date: '2026-09-10', amount: 60, type: 'EXPENSE', kind: 'purchase', memo: 'Mercado Beta', merchant: 'Mercado Beta', installment: null, ...patch,
  } as CardOfxConfirmLine);

  it.each<[string, () => unknown, string | RegExp]>([
    ['a month that is not YYYY-MM', () => parseMonthKey('2026-13'), 'Invalid monthKey "2026-13" (expected YYYY-MM)'],
    ['the same ref twice', () => validateConfirmLines([line(), line()]), 'Duplicate ref in lines: r1'],
    ['a date that cannot be read', () => validateConfirmLines([line({ date: 'ontem' })]), 'Line r1: invalid date "ontem"'],
    ['a line that does not match its memo', () => validateConfirmLines([line({ kind: 'payment' as CardOfxConfirmLine['kind'] })]), 'Line r1 does not match its memo, amount and type'],
    ['a ref that is not the one of its content', () => validateConfirmLines([line()]), 'Line r1 does not carry the ref of its content'],
    ['a group id that cannot be read', () => parseSelectedGroups(['grupo-torto'], new Set(['r1'])), 'Malformed group id: grupo-torto'],
    ['a group that covers a line not sent', () => parseSelectedGroups(['create|r9|'], new Set(['r1'])), /^Group create\|r9\| covers r9, which is not in lines$/],
    ['a closing date that leads to another month', () => confirmClosingDate({ periodEnd: '2026-10-02' }, { year: 2026, month: 3 }, { dueDay: 9, closingDay: 2 }),
      'periodEnd 2026-10-02 does not lead to the invoice month 2026-03 (the preview\'s rule gives 2026-10).'],
    ['no closing date where the card cannot derive it', () => confirmClosingDate({}, { year: 2026, month: 10 }, { dueDay: 5, closingDay: null }, [{ date: '2026-09-30' }]),
      /^periodEnd is required: a line is dated on or after 2026-09-\d\d, the closing day derived for this card; send the preview's period\.end\.$/],
  ])('%s: CARD_OFX_PREVIEW_STALE', async (_label, run, message) => {
    await expectRefusal(run, 'CARD_OFX_PREVIEW_STALE', 400, message);
  });
});

describe('P49 17: the confirm of the card bill (marks, people, the payment)', () => {
  it('a group both ticked and kept apart, or kept apart without being a possible pair: CARD_OFX_SELECTION_INVALID', async () => {
    mercadoRow();
    const preview = await buildCardOfxPreview({ account: card, buffer: cardOfx(OCTOBER) });
    const pair = preview.proposals.find((p) => p.reason === 'value-differs')!;
    const create = groupOf(preview, 'Loja Gama');
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [pair.group], createInstead: [pair.group] }), account: card }),
      'CARD_OFX_SELECTION_INVALID', 400, `Group ${pair.group} is both selected and kept apart (createInstead)`);
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [], createInstead: [create] }), account: card }),
      'CARD_OFX_SELECTION_INVALID', 400, `Group ${create} is not a possible pair: createInstead applies to those only`);
  });

  it('a line of another person twice, or not ticked: CARD_OFX_SELECTION_INVALID', async () => {
    const bia = seedPerson({ householdId: HH, name: 'Bia Teste' });
    const preview = await buildCardOfxPreview({ account: card, buffer: cardOfx(OCTOBER) });
    const gama = groupOf(preview, 'Loja Gama');
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { otherPeople: [{ group: gama, personId: bia.id }, { group: gama, personId: bia.id }] }), account: card }),
      'CARD_OFX_SELECTION_INVALID', 400, 'A group can belong to only one person');
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [], otherPeople: [{ group: gama, personId: bia.id }] }), account: card }),
      'CARD_OFX_SELECTION_INVALID', 400, 'A line of another person must be in the selected groups');
  });

  it('a line that is not a new purchase given to another person: CARD_OFX_OTHER_PERSON_KIND', async () => {
    const bia = seedPerson({ householdId: HH, name: 'Bia Teste' });
    mercadoRow();
    const preview = await buildCardOfxPreview({ account: card, buffer: cardOfx(OCTOBER) });
    const beta = preview.proposals.find((p) => p.reason === 'value-differs')!;
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [beta.group], otherPeople: [{ group: beta.group, personId: bia.id }] }), account: card }),
      'CARD_OFX_OTHER_PERSON_KIND', 400, 'Only new purchases and advance payments can belong to another person');
  });

  it('an inactive person: CARD_OFX_PERSON_INACTIVE with the name', async () => {
    const caio = seedPerson({ householdId: HH, name: 'Caio Teste', isActive: false });
    const preview = await buildCardOfxPreview({ account: card, buffer: cardOfx(OCTOBER) });
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { otherPeople: [{ group: groupOf(preview, 'Loja Gama'), personId: caio.id }] }), account: card }),
      'CARD_OFX_PERSON_INACTIVE', 400, 'Caio Teste is inactive: reactivate the person before assigning lines to them', { name: 'Caio Teste' });
  });

  it('a possible pair whose row cannot take another amount: CARD_OFX_AMOUNT_UPDATE_BLOCKED with the description and why', async () => {
    mercadoRow({ installmentId: 'plano-1', installmentNumber: 2, totalInstallments: 5 });
    const preview = await buildCardOfxPreview({ account: card, buffer: cardOfx(OCTOBER) });
    const pair = preview.proposals.find((p) => p.reason === 'value-differs')!;
    await expectRefusal(() => confirmCardOfxImport({ request: confirmRequest(preview, { selectedGroups: [pair.group] }), account: card }),
      'CARD_OFX_AMOUNT_UPDATE_BLOCKED', 400,
      'The amount of "Mercado Beta" cannot be updated from the statement (é parcela; ajuste pelo Extrato): create another purchase or leave it as is.',
      { description: 'Mercado Beta', block: 'installment' });
  });

  describe('the payment of the previous bill', () => {
    const WITH_PAYMENT: Trn[] = [{ fitid: 'p1', date: '20260909', amount: '120.00', memo: 'Pagamento recebido' }, ...OCTOBER];
    const confirmPaying = async (payment: CardOfxConfirmRequest['payment']) => {
      const preview = await buildCardOfxPreview({ account: card, buffer: cardOfx(WITH_PAYMENT) });
      expect(preview.payment?.proposal).toBe('create');
      return () => confirmCardOfxImport({ request: confirmRequest(preview, { payment }), account: card });
    };

    it('no source account where the payment is created: CARD_OFX_PAYMENT_ACCOUNT_REQUIRED', async () => {
      await expectRefusal(await confirmPaying({ apply: true }), 'CARD_OFX_PAYMENT_ACCOUNT_REQUIRED', 400,
        'payment.sourceAccountId is required: no payment is recorded for that invoice.');
    });

    it('a source account that is gone: ACCOUNT_SOURCE_UNAVAILABLE (ticket 10)', async () => {
      await expectRefusal(await confirmPaying({ apply: true, sourceAccountId: 'conta-que-sumiu' }), 'ACCOUNT_SOURCE_UNAVAILABLE', 400,
        'payment.sourceAccountId: account not found or inactive in this household.');
    });

    it('a card as the source account: INVOICE_PAY_FROM_CARD (ticket 09)', async () => {
      await expectRefusal(await confirmPaying({ apply: true, sourceAccountId: OTHER_CARD }), 'INVOICE_PAY_FROM_CARD', 400,
        'payment.sourceAccountId: an invoice cannot be paid from a credit card.');
    });
  });
});

describe('P49 17: the review of the bill (keep, move, delete)', () => {
  const move = (transactionId: string, targetAccountId?: string) => ({ transactionId, action: 'move' as const, ...(targetAccountId ? { targetAccountId } : {}) });

  it.each<[string, () => unknown, string, number, string, Record<string, unknown>?]>([
    ['too many actions', () => applyReviewActions({ account: card, actions: Array.from({ length: 201 }, (_, i) => ({ transactionId: `t-${i}`, action: 'keep' as const })) }),
      'CARD_OFX_REVIEW_TOO_MANY', 400, 'At most 200 actions per request.', { max: 200 }],
    ['the same row twice', () => applyReviewActions({ account: card, actions: [{ transactionId: 't-1', action: 'keep' }, { transactionId: 't-1', action: 'delete' }] }),
      'CARD_OFX_REVIEW_ACTION_REPEATED', 400, 'Duplicate action for t-1'],
    ['a move with no account', () => applyReviewActions({ account: card, actions: [move('t-1')] }),
      'CARD_OFX_REVIEW_MOVE_NEEDS_ACCOUNT', 400, 'move needs targetAccountId (t-1)'],
    ['a move to an account that is gone', () => applyReviewActions({ account: card, actions: [move('t-1', 'conta-que-sumiu')] }),
      'ACCOUNT_DESTINATION_UNAVAILABLE', 400, 'targetAccountId: account not found or inactive in this household.'],
    ['a move to a card', () => applyReviewActions({ account: card, actions: [move('t-1', OTHER_CARD)] }),
      'CARD_OFX_REVIEW_MOVE_TO_CARD', 400, 'targetAccountId: a row cannot be moved to a credit card.'],
  ])('%s -> %s', async (_label, run, code, status, message, params) => {
    await expectRefusal(run, code, status, message, params);
  });
});

describe('P49 17: the statement import by OFX or CSV', () => {
  it.each<[string, () => unknown, string, number, string]>([
    ['a file that is neither OFX nor CSV', () => parseImportBuffer('extrato.pdf', Buffer.from('x')), 'IMPORT_FILE_TYPE_UNSUPPORTED', 400,
      'Unsupported file type ".pdf". Only .ofx and .csv files are accepted.'],
    ['a file with no readable row', () => parseImportBuffer('extrato.ofx', bankOfx([])), 'IMPORT_FILE_EMPTY', 400, 'No readable transactions found in the file.'],
    ['a card bill sent as a statement', () => assertNotCardInvoice('CHECKING', 'fatura.ofx', cardOfx(OCTOBER)), 'IMPORT_FILE_IS_CARD_INVOICE', 400,
      'This OFX is a credit card invoice (CCSTMTRS), not a bank statement: import it on the card\'s invoice screen ' +
        '(POST /transactions/import/card-ofx/preview), which reconciles it with the transactions already on the card ' +
        'instead of duplicating them. Nothing was read from this file.'],
    ['a bank statement and a card bill in one file', () => assertNotCardInvoice('CHECKING', 'misto.ofx', bankOfx([], true)), 'IMPORT_FILE_MIXED_OFX', 400,
      'This OFX holds both a bank statement (BANKMSGSRSV1) and a credit card statement (CCSTMTRS), so nothing was read from it: ' +
        'the card invoice goes through the invoice import (POST /transactions/import/card-ofx/preview), and the bank statement needs its own file.'],
    ['a column mapping that repeats a column', () => parseImportBuffer('extrato.csv', Buffer.from('Quando;O que;Quanto\n10/09/2026;Padaria Teste;-10,00\n'), { date: 0, description: 0, amount: 2 }),
      'IMPORT_CSV_COLUMNS_REPEATED', 400, 'The column mapping must pick different columns of the header (date, description and amount, and optionally a debit column).'],
    ['a column mapping for a CSV with no header', () => parseImportBuffer('extrato.csv', Buffer.from('10/09/2026;Padaria Teste;-10,00\n'), { date: 0, description: 1, amount: 2 }),
      'IMPORT_CSV_HEADER_MISSING', 400, 'The column mapping only applies to a CSV with a header line.'],
  ])('%s -> %s', async (_label, run, code, status, message) => {
    await expectRefusal(run, code, status, message);
  });

  it('a second confirm while one runs on the account: 409 IMPORT_ALREADY_RUNNING', async () => {
    fakePrisma.$queryRaw.mockResolvedValueOnce([{ locked: false }] as never);
    await expectRefusal(() => confirmImport(BANK, HH, []), 'IMPORT_ALREADY_RUNNING', 409, 'An import is already running for this account.');
  });
});
