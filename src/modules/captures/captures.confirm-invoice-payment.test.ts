import { beforeEach, describe, expect, it, vi } from 'vitest';

// The bank notification of the debit that pays a card invoice: confirmed as the payment itself (one row, with the same
// link "Pagar fatura" writes) or matched to the payment already written (no row at all). Never a second expense.
// Invented data only.
type Row = Record<string, unknown>;
const HH = 'hh-1';
const CARD = '22222222-2222-4222-8222-222222222222';
const BANK = '33333333-3333-4333-8333-333333333333';
const PAY = '44444444-4444-4444-8444-444444444444';
const KEY = 'a'.repeat(40);

const state = vi.hoisted(() => ({
  capture: null as Row | null,
  payment: null as Row | null,
  linkedCaptures: 0,
  claims: [] as Row[],
  paid: [] as { input: Row; options: Row }[],
  writtenPayments: [] as Row[],
  invoices: {} as Record<string, Row>,
  locked: [] as unknown[],
}));

vi.mock('../../shared/db/prisma.js', () => {
  const capturedNotification = {
    findFirst: vi.fn(async () => (state.capture ? { ...state.capture } : null)),
    updateMany: vi.fn(async (args: Row) => {
      state.claims.push(args);
      return { count: state.capture?.status === 'PENDING' ? 1 : 0 };
    }),
    count: vi.fn(async () => state.linkedCaptures),
  };
  const transaction = {
    findFirst: vi.fn(async () => (state.payment ? { ...state.payment } : null)),
    findMany: vi.fn(async () => state.writtenPayments),
  };
  const account = { findMany: vi.fn(async () => [{ id: CARD, name: 'Cartão Teste' }]) };
  const tx = { capturedNotification, transaction, $queryRaw: vi.fn(async (...args: unknown[]) => state.locked.push(args)) };
  return { prisma: { capturedNotification, transaction, account, $transaction: async (cb: (t: unknown) => unknown) => cb(tx) } };
});
vi.mock('../transactions/transactions.service.js', () => ({
  createTransaction: vi.fn(),
  createTransfer: vi.fn(),
  createInstallmentRowsInTx: vi.fn(),
  resolveAccountForTransaction: vi.fn(),
  getTransactionWithHousehold: vi.fn(async (id: string) => ({ id })),
  payCreditCardInvoice: vi.fn(async (input: Row, options: { inTransaction: (tx: unknown, p: { id: string }) => Promise<void> } & Row) => {
    state.paid.push({ input, options });
    const { prisma } = await import('../../shared/db/prisma.js');
    await options.inTransaction({ capturedNotification: prisma.capturedNotification }, { id: 'pay-new' });
    return { paymentTransaction: { id: 'pay-new' } };
  }),
  calculateCreditCardInvoice: vi.fn(async (_card: string, month: string) => {
    const invoice = state.invoices[month];
    if (!invoice) throw new Error('no invoice');
    return { data: invoice };
  }),
}));

const { confirmInvoicePaymentCapture, invoicePaymentOptions } = await import('./captures.invoice-payment.js');
const { confirmInvoicePaymentSchema } = await import('./captures.schema.js');

const pixOut = (over: Row = {}) => ({
  id: 'cap-1', householdId: HH, status: 'PENDING', transactionId: null, dedupKey: KEY, package: 'com.bank.test',
  postedAt: new Date('2026-12-02T15:00:00.000Z'),
  parsed: { kind: 'PIX_OUT', type: 'EXPENSE', amountCents: 54321, amount: 543.21, description: 'Banco Emissor' },
  ...over,
});
const scope = { householdId: HH, userId: 'u1' };
const match = () => confirmInvoicePaymentSchema.parse({ mode: 'match', transactionId: PAY });
const pay = (over: Row = {}) => confirmInvoicePaymentSchema.parse({ mode: 'pay', cardAccountId: CARD, month: '2026-12', sourceAccountId: BANK, amount: 543.21, date: '2026-12-02', ...over });

beforeEach(() => {
  state.capture = pixOut();
  state.payment = { id: PAY, amount: { toNumber: () => 543.21 } };
  state.linkedCaptures = 0;
  state.claims = [];
  state.paid = [];
  state.writtenPayments = [];
  state.invoices = {};
  state.locked = [];
});

describe('matching a capture to the invoice payment already written', () => {
  it('confirms the capture with the payment, creating nothing', async () => {
    const result = await confirmInvoicePaymentCapture(scope, 'cap-1', match());
    expect(state.paid).toHaveLength(0);
    expect(state.claims[0]).toMatchObject({ where: { id: 'cap-1', householdId: HH, status: 'PENDING' }, data: { status: 'CONFIRMED', transactionId: PAY } });
    expect(result).toMatchObject({ created: false, matched: true, capture: { id: 'cap-1', status: 'CONFIRMED', transactionId: PAY } });
    expect(state.locked).toHaveLength(1); // the payment row is locked: two captures cannot take it at once
  });

  it('refuses a transaction that is not an invoice payment of the household (404)', async () => {
    state.payment = null;
    await expect(confirmInvoicePaymentCapture(scope, 'cap-1', match())).rejects.toMatchObject({ statusCode: 404 });
  });

  it('refuses a payment of another value (400)', async () => {
    state.payment = { id: PAY, amount: { toNumber: () => 543.2 } };
    await expect(confirmInvoicePaymentCapture(scope, 'cap-1', match())).rejects.toMatchObject({ statusCode: 400 });
    expect(state.claims).toHaveLength(0);
  });

  it('refuses a payment another capture already took (409)', async () => {
    state.linkedCaptures = 1;
    await expect(confirmInvoicePaymentCapture(scope, 'cap-1', match())).rejects.toMatchObject({ statusCode: 409 });
    expect(state.claims).toHaveLength(0);
  });

  it('answers the same result again when the capture is already matched to that payment', async () => {
    state.capture = pixOut({ status: 'CONFIRMED', transactionId: PAY });
    const result = await confirmInvoicePaymentCapture(scope, 'cap-1', match());
    expect(result).toMatchObject({ created: false, capture: { transactionId: PAY } });
    expect(state.claims).toHaveLength(0);
  });
});

describe('confirming a capture as the invoice payment', () => {
  it('pays the invoice with the capture reference and claims the capture in the same database transaction', async () => {
    const result = await confirmInvoicePaymentCapture(scope, 'cap-1', pay());
    expect(state.paid).toHaveLength(1);
    expect(state.paid[0]!.input).toMatchObject({ householdId: HH, accountId: CARD, sourceAccountId: BANK, amount: 543.21, month: '2026-12' });
    expect(state.paid[0]!.input.paymentDate).toBeInstanceOf(Date);
    expect(state.paid[0]!.options).toMatchObject({ sourceRef: `notif:${KEY}` });
    expect(state.claims[0]).toMatchObject({ data: { status: 'CONFIRMED', transactionId: 'pay-new' } });
    expect(result).toMatchObject({ created: true, capture: { status: 'CONFIRMED', transactionId: 'pay-new' } });
  });

  it('a capture no longer pending writes nothing (409 from the claim)', async () => {
    state.capture = pixOut({ status: 'DISMISSED' });
    await expect(confirmInvoicePaymentCapture(scope, 'cap-1', pay())).rejects.toMatchObject({ statusCode: 409 });
    expect(state.paid).toHaveLength(0);
  });
});

describe('what cannot be an invoice payment', () => {
  it('a card purchase or an income is refused (400) in both modes', async () => {
    for (const parsed of [
      { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 54321, amount: 543.21 },
      { kind: 'PIX_IN', type: 'INCOME', amountCents: 54321, amount: 543.21 },
    ]) {
      state.capture = pixOut({ parsed });
      await expect(confirmInvoicePaymentCapture(scope, 'cap-1', pay()), parsed.kind).rejects.toMatchObject({ statusCode: 400 });
      await expect(confirmInvoicePaymentCapture(scope, 'cap-1', match()), parsed.kind).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(state.paid).toHaveLength(0);
    expect(state.claims).toHaveLength(0);
  });

  it('the body is strict and names one mode', () => {
    expect(confirmInvoicePaymentSchema.safeParse({ mode: 'match' }).success).toBe(false);
    expect(confirmInvoicePaymentSchema.safeParse({ mode: 'pay', cardAccountId: CARD, month: '2026-13', sourceAccountId: BANK, amount: 1, date: '2026-12-02' }).success).toBe(false);
    expect(confirmInvoicePaymentSchema.safeParse({ mode: 'match', transactionId: PAY, amount: 1 }).success).toBe(false);
  });
});

describe('invoicePaymentOptions', () => {
  const invoice = (total: number, statementTotal: number, dueDate: string) => ({ total, statementTotal, dueDate, isPaid: total === 0 });

  it('offers the payment already written with the same value and suggests matching it', async () => {
    state.writtenPayments = [
      { id: PAY, amount: { toNumber: () => 543.21 }, date: new Date('2026-12-02T00:00:00.000Z'), description: 'Pagamento de fatura - 2026-12', invoicePaymentAccountId: CARD, invoicePaymentMonth: '2026-12', attachmentUrl: null },
      { id: 'other', amount: { toNumber: () => 10 }, date: new Date('2026-12-02T00:00:00.000Z'), description: null, invoicePaymentAccountId: CARD, invoicePaymentMonth: '2026-11', attachmentUrl: null },
    ];
    state.invoices = { '2026-11': invoice(0, 0, '2026-11-25'), '2026-12': invoice(0, 543.21, '2026-12-25'), '2027-01': invoice(80, 80, '2027-01-25') };
    const options = await invoicePaymentOptions(HH, 'cap-1');
    expect(options.eligible).toBe(true);
    expect(options.existing).toEqual([expect.objectContaining({ transactionId: PAY, cardAccountId: CARD, cardName: 'Cartão Teste', month: '2026-12', amount: 543.21 })]);
    expect(options.suggestion).toEqual({ kind: 'existing', transactionId: PAY, cardAccountId: CARD, month: '2026-12' });
  });

  it('without a written payment, suggests the open invoice whose remaining value is the captured one', async () => {
    state.invoices = { '2026-11': invoice(0, 0, '2026-11-25'), '2026-12': invoice(543.21, 600, '2026-12-25'), '2027-01': invoice(80, 80, '2027-01-25') };
    const options = await invoicePaymentOptions(HH, 'cap-1');
    expect(options.invoices.map((i) => [i.month, i.remaining, i.matchesAmount])).toEqual([
      ['2026-11', 0, false],
      ['2026-12', 543.21, true],
      ['2027-01', 80, false],
    ]);
    expect(options.suggestion).toEqual({ kind: 'open', cardAccountId: CARD, month: '2026-12' });
    expect(options.day).toBe('2026-12-02');
  });

  it('an invoice that fails to compute is left out instead of failing the options', async () => {
    state.invoices = { '2026-12': invoice(543.21, 543.21, '2026-12-25') };
    const options = await invoicePaymentOptions(HH, 'cap-1');
    expect(options.invoices.map((i) => i.month)).toEqual(['2026-12']);
  });

  it('a card purchase is not eligible and gets no options', async () => {
    state.capture = pixOut({ parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 54321, amount: 543.21 } });
    const options = await invoicePaymentOptions(HH, 'cap-1');
    expect(options).toMatchObject({ eligible: false, existing: [], invoices: [], suggestion: null });
  });
});
