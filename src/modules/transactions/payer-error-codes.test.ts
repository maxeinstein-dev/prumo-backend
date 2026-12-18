import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 03: every refusal of "who paid" (P44) carries its own code, with the same English sentence and the same
 * status as before. The app translates by the code, never by the sentence. One case per refusal point of the four
 * files (payer-expense, payer-conversion, payer-settle, recurring-payer). No database: the rows are fakes. Invented data.
 */
const state = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  probe: null as Record<string, unknown> | null,
  person: null as Record<string, unknown> | null,
  account: null as Record<string, unknown> | null,
}));

vi.mock('../../shared/db/prisma.js', () => {
  const tx = {
    $queryRaw: async () => [{ id: 'row' }],
    transaction: { findUniqueOrThrow: async () => state.row, findFirst: async () => state.probe },
    person: { findFirst: async () => state.person },
  };
  return { prisma: { ...tx, $transaction: async (run: (db: typeof tx) => unknown) => run(tx) } };
});
vi.mock('./transactions.service.js', () => ({ resolveAccountForTransaction: vi.fn(async () => state.account) }));
vi.mock('../../shared/services/balance.service.js', () => ({ updateBalanceForNormalTransaction: vi.fn() }));
vi.mock('../../shared/db/lock-accounts.js', () => ({ lockAccountsInOrder: vi.fn() }));
vi.mock('../recurring-transactions/recurring-follow.js', () => ({ followLastAmountInTx: vi.fn() }));

const { assertPayerExpenseCreate, assertPayerExpenseUpdate, assertPayerUsable } = await import('./payer-expense.js');
const { convertPayer } = await import('./payer-conversion.js');
const { settlePayer } = await import('./payer-settle.js');
const { assertRecurringPayerUsable } = await import('../recurring-transactions/recurring-payer.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HOUSEHOLD = 'casa-teste';
const ROW = 'linha-teste';
const PERSON = 'pessoa-teste';
const ACCOUNT = 'conta-teste';
const OTHER_ACCOUNT = 'outra-conta-teste';
const USER = 'usuario-teste';

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

/** An ordinary paid expense of 40 on a bank account, "I paid": every conversion check passes unless a case changes it. */
const plainRow = (patch: Record<string, unknown> = {}) => ({
  type: 'EXPENSE', amount: 40, paid: true, accountId: ACCOUNT, paidByPersonId: null, sourceRef: null, isSplit: false, isRefund: false,
  installmentId: null, installmentNumber: null, totalInstallments: null, attachmentUrl: null, invoicePaymentAccountId: null,
  account: { id: ACCOUNT, name: 'Conta Teste', type: 'CHECKING' }, settlement: null,
  _count: { externalRefs: 0, capturePayments: 0, capturedNotifications: 0, shares: 0, splits: 0 },
  recurringTransactionId: null, date: new Date('2026-12-05T12:00:00Z'),
  ...patch,
});
const count = (patch: Record<string, number>) => ({ _count: { ...plainRow()._count, ...patch } });

beforeEach(() => {
  state.row = plainRow();
  state.probe = null;
  state.person = { id: PERSON, name: 'Pessoa Teste', isActive: true, userId: null };
  state.account = { id: ACCOUNT, name: 'Conta Teste', type: 'CHECKING' };
});

type Case = [label: string, code: string, status: number, message: string, run: () => unknown];

const toPerson = () => convertPayer(HOUSEHOLD, ROW, { paidByPersonId: PERSON }, USER);
const withRow = (patch: Record<string, unknown>) => () => {
  state.row = plainRow(patch);
  return toPerson();
};
const pendingWithPayer = (patch: Record<string, unknown> = {}) => plainRow({ paid: false, accountId: null, account: null, paidByPersonId: PERSON, ...patch });

const cases: Case[] = [
  // payer-expense.ts: creating
  ['create: an income', 'PAYER_ONLY_EXPENSE', 400, 'Only an expense can be paid by another person', () => assertPayerExpenseCreate({ type: 'INCOME' })],
  ['create: an account', 'PAYER_NO_ACCOUNT', 400, 'An expense paid by another person leaves no account: do not send an account', () => assertPayerExpenseCreate({ type: 'EXPENSE', accountId: ACCOUNT })],
  ['create: a split', 'PAYER_SPLIT_NOT_ALLOWED', 400, 'An expense paid by another person cannot also be split with other people', () => assertPayerExpenseCreate({ type: 'EXPENSE', isSplit: true })],
  ['create: an installment', 'PAYER_INSTALLMENT', 400, 'An expense paid by another person cannot be an installment', () => assertPayerExpenseCreate({ type: 'EXPENSE', totalInstallments: 3 })],
  ['create: an invoice mark', 'PAYER_INVOICE_PAYMENT', 400, 'An expense paid by another person cannot carry a card invoice mark or attachment link', () => assertPayerExpenseCreate({ type: 'EXPENSE', attachmentUrl: 'invoice-payment:x' })],
  ['create: a refund', 'PAYER_REFUND', 400, 'An expense paid by another person cannot be a refund', () => assertPayerExpenseCreate({ type: 'EXPENSE', isRefund: true })],
  // payer-expense.ts: editing
  ['edit: becoming an income', 'PAYER_ONLY_EXPENSE', 400, 'An expense paid by another person must stay an expense: it cannot become an income', () => assertPayerExpenseUpdate({ paidByPersonId: PERSON }, { type: 'INCOME' })],
  ['edit: an account', 'PAYER_NO_ACCOUNT', 400, 'An expense paid by another person leaves no account: it cannot be moved to one', () => assertPayerExpenseUpdate({ paidByPersonId: PERSON }, { accountId: ACCOUNT })],
  ['edit: an installment', 'PAYER_INSTALLMENT', 400, 'An expense paid by another person cannot be an installment', () => assertPayerExpenseUpdate({ paidByPersonId: PERSON }, { installmentId: 'serie-teste' })],
  ['edit: an invoice mark', 'PAYER_INVOICE_PAYMENT', 400, 'An expense paid by another person cannot carry a card invoice mark or attachment link', () => assertPayerExpenseUpdate({ paidByPersonId: PERSON }, { attachmentUrl: 'invoice-payment:x' })],
  ['edit: a refund', 'PAYER_REFUND', 400, 'An expense paid by another person cannot be a refund', () => assertPayerExpenseUpdate({ paidByPersonId: PERSON }, { isRefund: true })],

  // payer-conversion.ts: PUT /transactions/:id/payer
  ['convert: an account sent with a person', 'PAYER_NO_ACCOUNT', 400, 'An expense paid by another person leaves no account: do not send an account', () => convertPayer(HOUSEHOLD, ROW, { paidByPersonId: PERSON, accountId: ACCOUNT }, USER)],
  ['convert: back to "I paid" with no account', 'PAYER_ACCOUNT_REQUIRED', 400, 'Say which account paid: accountId is required to go back to "I paid"', () => {
    state.probe = { paidByPersonId: PERSON, accountId: null };
    return convertPayer(HOUSEHOLD, ROW, { paidByPersonId: null }, USER);
  }],
  ['convert: back to a card', 'PAYER_BACK_TO_CARD', 400, 'An expense paid by another person cannot go back to a credit card in this version: choose a bank account', () => {
    state.account = { id: ACCOUNT, name: 'Cartao Teste', type: 'CREDIT' };
    return convertPayer(HOUSEHOLD, ROW, { paidByPersonId: null, accountId: ACCOUNT }, USER);
  }],
  ['convert: already "I paid", another account', 'PAYER_ALREADY_SELF', 400, 'This expense is already paid by you: to change its account edit the transaction', () => convertPayer(HOUSEHOLD, ROW, { paidByPersonId: null, accountId: OTHER_ACCOUNT }, USER)],
  ['convert: an income', 'PAYER_ONLY_EXPENSE', 400, 'Only an expense can be paid by another person', withRow({ type: 'INCOME' })],
  ['convert: a refund', 'PAYER_REFUND', 400, 'An expense paid by another person cannot be a refund', withRow({ isRefund: true })],
  ['convert: an installment', 'PAYER_INSTALLMENT', 400, 'An expense paid by another person cannot be an installment', withRow({ installmentId: 'serie-teste', installmentNumber: 1, totalInstallments: 3 })],
  ['convert: an invoice payment', 'PAYER_INVOICE_PAYMENT', 400, 'The payment of a card invoice cannot be paid by another person', withRow({ invoicePaymentAccountId: OTHER_ACCOUNT })],
  ['convert: a card purchase', 'PAYER_CARD_PURCHASE', 400, 'A card purchase cannot be paid by another person in this version', withRow({ account: { id: ACCOUNT, name: 'Cartao Teste', type: 'CREDIT' } })],
  ['convert: a capture (notif: sourceRef)', 'PAYER_FROM_BANK', 409, 'This expense came from the bank or from a notification: the money really left the account, so it cannot be converted', withRow({ sourceRef: 'notif:teste:abc' })],
  ['convert: a capture payment', 'PAYER_FROM_BANK', 409, 'This expense came from the bank or from a notification: the money really left the account, so it cannot be converted', withRow(count({ capturePayments: 1 }))],
  ['convert: linked to a settlement', 'PAYER_LINKED_TO_SETTLEMENT', 409, 'This expense is linked to a settlement: unlink it before choosing who paid', withRow({ settlement: { id: 'acerto-teste' } })],
  ['convert: with a split', 'PAYER_HAS_SPLIT', 409, 'Remove the split of this expense before choosing who paid', withRow(count({ shares: 1 }))],

  // payer-settle.ts: POST /transactions/:id/settle-payer
  ['settle: "I paid" on a card', 'PAYER_SETTLE_ON_CARD', 400, 'The baixa of an expense paid by you cannot go to a credit card in this version: choose a bank account', () => {
    state.account = { id: ACCOUNT, name: 'Cartao Teste', type: 'CREDIT' };
    return settlePayer(HOUSEHOLD, ROW, { payer: 'me', amount: 7, accountId: ACCOUNT }, USER);
  }],
  ['settle: a paid row that never had a payer', 'PAYER_NOTHING_TO_SETTLE', 400, 'This expense has no payer to settle', () => {
    state.row = plainRow();
    return settlePayer(HOUSEHOLD, ROW, { payer: 'person', amount: 7 }, USER);
  }],
  ['settle: a pending row with no payer', 'PAYER_NOTHING_TO_SETTLE', 400, 'This expense has no payer to settle', () => {
    state.row = plainRow({ paid: false });
    return settlePayer(HOUSEHOLD, ROW, { payer: 'person', amount: 7 }, USER);
  }],
  ['settle: an income', 'PAYER_ONLY_EXPENSE', 400, 'Only an expense can be paid by another person', () => {
    state.row = pendingWithPayer({ type: 'INCOME' });
    return settlePayer(HOUSEHOLD, ROW, { payer: 'person', amount: 7 }, USER);
  }],
  ['settle: with a split', 'PAYER_HAS_SPLIT', 409, 'Remove the split of this expense before settling who paid', () => {
    state.row = pendingWithPayer(count({ splits: 1 }));
    return settlePayer(HOUSEHOLD, ROW, { payer: 'person', amount: 7 }, USER);
  }],

  // recurring-payer.ts: the default payer of a recurrence
  ['recurrence: an income', 'RECURRING_PAYER_ONLY_EXPENSE', 400, 'Only an expense can have a person who pays it', () =>
    assertRecurringPayerUsable({} as never, HOUSEHOLD, { paidByPersonId: PERSON, payerChanged: false, isIncome: true, accountType: 'CHECKING', hasDefaultShares: false })],
  ['recurrence: a default split', 'RECURRING_PAYER_WITH_DEFAULT_SPLIT', 400, 'A recurrence paid by a person cannot also have a default split: remove one of them', () =>
    assertRecurringPayerUsable({} as never, HOUSEHOLD, { paidByPersonId: PERSON, payerChanged: false, isIncome: false, accountType: 'CHECKING', hasDefaultShares: true })],
  ['recurrence: a card as reference', 'RECURRING_PAYER_ON_CARD', 400, 'A recurrence paid by a person cannot use a credit card as its reference account: choose a bank account', () =>
    assertRecurringPayerUsable({} as never, HOUSEHOLD, { paidByPersonId: PERSON, payerChanged: false, isIncome: false, accountType: 'CREDIT', hasDefaultShares: false })],
];

describe('P49 03: the refusals of "who paid" carry their own code, with the same sentence and status', () => {
  it.each(cases)('%s -> %s', async (_label, code, status, message, run) => {
    const error = await refusal(run);
    expect(error).toMatchObject({ code, statusCode: status, message });
    expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status, `${code} in the catalog`).toBe(status);
  });

  it('an inactive person: PAYER_PERSON_INACTIVE with the name in params (choosing, converting and settling)', async () => {
    state.person = { id: PERSON, name: 'Pessoa Teste', isActive: false, userId: null };
    const sentence = 'Pessoa Teste is inactive: reactivate the person before choosing them as who paid';
    const expected = { code: 'PAYER_PERSON_INACTIVE', statusCode: 400, message: sentence, params: { name: 'Pessoa Teste' } };

    expect(await refusal(() => assertPayerUsable({ person: { findFirst: async () => state.person } } as never, HOUSEHOLD, PERSON, USER))).toMatchObject(expected);
    expect(await refusal(toPerson)).toMatchObject(expected);
    state.row = pendingWithPayer();
    expect(await refusal(() => settlePayer(HOUSEHOLD, ROW, { payer: 'person', amount: 7 }, USER))).toMatchObject(expected);
  });
});
