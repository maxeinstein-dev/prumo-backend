import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountType } from '../../shared/enums/index.js';

/**
 * P49 ticket 09: every refusal of cards and invoices (pay an invoice, undo and edit a payment, the statement of a card)
 * and of the purchase simulator carries its own code, with the same sentence and the same status as before. A limit the
 * sentence names goes in `params`. No database: the rows are fakes held in maps. Invented data only.
 */
type Row = Record<string, unknown>;
const decimal = (value: number) => ({ toNumber: () => value });
const state = vi.hoisted(() => ({ accounts: new Map<string, Record<string, unknown>>(), payment: null as Record<string, unknown> | null }));

vi.mock('../../shared/db/prisma.js', () => {
  const byId = async (args: { where: { id: string } }) => state.accounts.get(args.where.id) ?? null;
  const account = { findFirst: vi.fn(byId), findUnique: vi.fn(byId), update: vi.fn(async () => ({})) };
  const transaction = {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(async () => state.payment),
    findUnique: vi.fn(async () => state.payment),
    count: vi.fn(async () => 0),
    create: vi.fn(async (args: { data: Row }) => ({ id: 'pagamento-novo', ...args.data })),
    update: vi.fn(async () => ({})),
    updateMany: vi.fn(async () => ({ count: 0 })),
    deleteMany: vi.fn(async () => ({ count: 1 })),
  };
  const db = { account, transaction, recurringTransaction: { findMany: async () => [] }, $queryRaw: async () => [] };
  return { prisma: { ...db, $transaction: async (run: (tx: typeof db) => unknown) => run(db) } };
});
vi.mock('../../shared/services/balance.service.js', () => ({
  recalculateCreditCardLimit: vi.fn(),
  applyTransfer: vi.fn(),
  applyDeallocation: vi.fn(),
  updateBalanceForNormalTransaction: vi.fn(),
}));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(async () => ({})),
  ensurePersonalHousehold: vi.fn(async () => 'casa-teste'),
  getUserByFirebaseUid: vi.fn(),
}));

const invoice = await import('./credit-card-invoice.service.js');
const { splitInstallmentCents } = await import('../dashboard/purchase-simulation.js');
const { loadPurchaseSimulation } = await import('../dashboard/purchase-simulation.loader.js');
const { transactionRoutes } = await import('./transactions.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HOUSEHOLD = 'casa-teste';
const CARD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_CARD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const BANK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAYMENT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const card = (id: string): Row => ({ id, householdId: HOUSEHOLD, type: AccountType.CREDIT, isActive: true, closingDay: 10, dueDay: 25, balance: decimal(0) });
const bank = (id: string): Row => ({ id, householdId: HOUSEHOLD, type: AccountType.CHECKING, isActive: true, balance: decimal(100) });
/** A payment of `cardId` from the bank account, for the invoice of November. */
const payment = (cardId: string, patch: Row = {}): Row => ({
  id: PAYMENT, householdId: HOUSEHOLD, accountId: BANK, type: 'EXPENSE', categoryName: 'Pagamento de Fatura', amount: decimal(50), paid: true,
  attachmentUrl: null, invoicePaymentAccountId: cardId, invoicePaymentMonth: '2026-11', ...patch,
});

beforeEach(() => {
  state.accounts.clear();
  for (const row of [card(CARD), card(OTHER_CARD), bank(BANK)]) state.accounts.set(row.id as string, row);
  state.payment = payment(CARD);
});

/** A date some days after today (São Paulo): a payment cannot be dated in the future. */
const tomorrow = () => new Date(Date.now() + 3 * 86_400_000);
const pay = (patch: Row = {}) => ({ householdId: HOUSEHOLD, accountId: CARD, sourceAccountId: BANK, amount: 12.34, month: '2026-11', ...patch });

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

type Case = [label: string, code: string, status: number, message: string, run: () => unknown, params?: Record<string, number>];
const FUTURE = 'A data do pagamento não pode ser futura.';
const NOT_A_PAYMENT_ANYMORE =
  'Este lançamento é o pagamento de uma fatura de cartão e não pode virar outro tipo de lançamento. Desfaça o pagamento antes.';
const cases: Case[] = [
  // credit-card-invoice.service.ts: paying an invoice
  ['pay: a date in the future', 'INVOICE_PAYMENT_DATE_FUTURE', 400, FUTURE, () => invoice.payCreditCardInvoice(pay({ paymentDate: tomorrow() }) as never)],
  ['pay: no household', 'REQUEST_INCOMPLETE', 400, 'householdId is required', () => invoice.payCreditCardInvoice(pay({ householdId: undefined }) as never)],
  ['pay: no card', 'REQUEST_INCOMPLETE', 400, 'accountId is required', () => invoice.payCreditCardInvoice(pay({ accountId: undefined }) as never)],
  ['pay: the account is not a card', 'ACCOUNT_NOT_CREDIT_CARD', 400, 'Account is not a credit card', () =>
    invoice.payCreditCardInvoice(pay({ accountId: BANK }) as never)],
  ['pay: from a card', 'INVOICE_PAY_FROM_CARD', 400, 'Cannot pay invoice from credit card', () =>
    invoice.payCreditCardInvoice(pay({ sourceAccountId: OTHER_CARD }) as never)],
  ['pay: zero', 'INVOICE_PAYMENT_ZERO', 400, 'Payment amount must be greater than zero', () => invoice.payCreditCardInvoice(pay({ amount: 0 }) as never)],
  // the statement of a card
  ['statement: the account is not a card', 'ACCOUNT_NOT_CREDIT_CARD', 400, 'Account is not a credit card', () =>
    invoice.calculateCreditCardInvoice(BANK, '2026-11', HOUSEHOLD)],
  // undoing and deleting a payment
  ['take back: the account is not a card', 'ACCOUNT_NOT_CREDIT_CARD', 400, 'Account is not a credit card', async () =>
    invoice.reverseInvoicePayment((await import('../../shared/db/prisma.js')).prisma as never, payment(BANK) as never, BANK)],
  ['take back: a payment with no source account', 'INVOICE_NOT_A_PAYMENT', 400, 'Payment transaction must have a source account', async () =>
    invoice.reverseInvoicePayment((await import('../../shared/db/prisma.js')).prisma as never, payment(CARD, { accountId: null }) as never, CARD)],
  ['undo: a payment of another card', 'INVOICE_NOT_A_PAYMENT', 400, 'Transaction is not a payment for this credit card', () => {
    state.payment = payment(OTHER_CARD);
    return invoice.undoCreditCardPayment({ accountId: CARD, transactionId: PAYMENT }, HOUSEHOLD);
  }],
  ['undo: a payment whose month cannot be read', 'INVOICE_NOT_A_PAYMENT', 400, 'Invalid payment transaction format', () => {
    state.payment = payment(CARD, { invoicePaymentAccountId: null, invoicePaymentMonth: null, attachmentUrl: `invoice_pay:${CARD}:mes-ilegivel` });
    return invoice.undoCreditCardPayment({ accountId: CARD, transactionId: PAYMENT }, HOUSEHOLD);
  }],
  // editing a payment
  ['edit: a date in the future', 'INVOICE_PAYMENT_DATE_FUTURE', 400, FUTURE, () => invoice.updateInvoicePayment(PAYMENT, HOUSEHOLD, CARD, { date: tomorrow() })],
  ['edit: the row is not a payment of this card', 'INVOICE_PAYMENT_KEEPS_TYPE', 400, NOT_A_PAYMENT_ANYMORE, () => {
    state.payment = payment(OTHER_CARD);
    return invoice.updateInvoicePayment(PAYMENT, HOUSEHOLD, CARD, { amount: 20 });
  }],
  ['edit: turning it into an income', 'INVOICE_PAYMENT_KEEPS_TYPE', 400, NOT_A_PAYMENT_ANYMORE, () =>
    invoice.updateInvoicePayment(PAYMENT, HOUSEHOLD, CARD, { type: 'INCOME' })],
  ['edit: paying from a card', 'INVOICE_PAY_FROM_CARD', 400, 'Cannot pay invoice from credit card', () =>
    invoice.updateInvoicePayment(PAYMENT, HOUSEHOLD, CARD, { accountId: OTHER_CARD })],
  // purchase-simulation.ts
  ['simulator: amount zero', 'PURCHASE_SIM_AMOUNT_INVALID', 400, 'The purchase amount must be a positive value in whole cents', () => splitInstallmentCents(0, 2)],
  ['simulator: too many installments', 'PURCHASE_SIM_INSTALLMENTS_OUT_OF_RANGE', 400, 'The number of installments must be between 1 and 24', () =>
    splitInstallmentCents(1000, 25), { max: 24 }],
  ['simulator: less than a cent each', 'INSTALLMENT_AMOUNT_TOO_SMALL', 400, 'The amount is too small for that many installments', () => splitInstallmentCents(2, 3)],
  // purchase-simulation.loader.ts
  ['simulator: first installment in a past month', 'PURCHASE_SIM_FIRST_MONTH_PAST', 400, 'The first installment cannot be in a past month', () =>
    loadPurchaseSimulation({ householdId: HOUSEHOLD, totalAmount: 10, installments: 1, firstMonth: '2026-10', today: new Date('2026-11-15T12:00:00Z') })],
  ['simulator: first installment too far ahead', 'PURCHASE_SIM_FIRST_MONTH_TOO_FAR', 400, 'The first installment is too far ahead (at most 24 months)', () =>
    loadPurchaseSimulation({ householdId: HOUSEHOLD, totalAmount: 10, installments: 1, firstMonth: '2028-12', today: new Date('2026-11-15T12:00:00Z') }), { max: 24 }],
];

describe('P49 09: the refusals of cards, invoices and the purchase simulator carry their own code, same sentence and status', () => {
  it.each(cases)('%s -> %s', async (_label, code, status, message, run, params) => {
    const error = await refusal(run);
    expect(error).toMatchObject({ code, statusCode: status, message });
    expect(error.params).toEqual(params);
    expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status, `${code} in the catalog`).toBe(status);
  });
});

describe('P49 09: the invoice routes answer the code, the same sentence and status', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(transactionRoutes, { prefix: '/transactions' });
    await app.ready();
  });
  afterAll(() => app.close());

  it('POST pay-invoice dated tomorrow: 400 INVOICE_PAYMENT_DATE_FUTURE', async () => {
    const day = tomorrow().toISOString().slice(0, 10);
    const res = await app.inject({
      method: 'POST',
      url: `/transactions/credit-cards/${CARD}/pay-invoice`,
      payload: { sourceAccountId: BANK, month: '2026-11', amount: 12.34, paymentDate: day },
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ success: false, error: { code: 'INVOICE_PAYMENT_DATE_FUTURE', message: FUTURE } });
  });

  it('POST pay-invoice from a card: 400 INVOICE_PAY_FROM_CARD', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/transactions/credit-cards/${CARD}/pay-invoice`,
      payload: { sourceAccountId: OTHER_CARD, month: '2026-11', amount: 12.34 },
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ success: false, error: { code: 'INVOICE_PAY_FROM_CARD', message: 'Cannot pay invoice from credit card' } });
  });

  it('DELETE undo-payment of another card: 400 INVOICE_NOT_A_PAYMENT', async () => {
    state.payment = payment(OTHER_CARD);
    const res = await app.inject({
      method: 'DELETE',
      url: `/transactions/credit-cards/${CARD}/undo-payment/${PAYMENT}`,
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ success: false, error: { code: 'INVOICE_NOT_A_PAYMENT', message: 'Transaction is not a payment for this credit card' } });
  });
});
