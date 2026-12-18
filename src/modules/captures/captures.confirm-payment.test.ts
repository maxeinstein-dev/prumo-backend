import { beforeEach, describe, expect, it, vi } from 'vitest';

// One bank debit confirmed as the payment of bills: a card invoice, occurrences of recurrences (generated and pending, or
// not generated yet) and rows already paid in the app. The capture writes no expense of its own and is linked to every
// row it paid. Invented data only.
type Row = Record<string, any>;
const HH = 'hh-1';
const BANK = '11111111-1111-4111-8111-111111111111';
const CARD = '22222222-2222-4222-8222-222222222222';
const CONDO = '33333333-3333-4333-8333-333333333333';
const EXTRA = '44444444-4444-4444-8444-444444444444';
const PAID = '55555555-5555-4555-8555-555555555555';
const PENDING_OCC = '66666666-6666-4666-8666-666666666666';
const KEY = 'b'.repeat(40);
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });

const s = vi.hoisted(() => ({
  capture: null as Row | null,
  txs: [] as Row[],
  recurrences: [] as Row[],
  accounts: [] as Row[],
  links: [] as Row[],
  claims: [] as Row[],
  calls: [] as string[],
  events: [] as Row[],
  invoices: {} as Record<string, Row>,
  failOn: null as string | null,
}));

const where = (row: Row, w: Row): boolean =>
  Object.entries(w).every(([k, c]) => {
    if (k === 'OR') return (c as Row[]).some((alt) => where(row, alt));
    if (k === 'capturePayments' || k === 'capturedNotifications') return !s.links.some((l) => l.transactionId === row.id);
    if (c && typeof c === 'object' && !(c instanceof Date)) {
      if ('not' in c) return (row[k] ?? null) !== c.not;
      if ('in' in c) return (c.in as unknown[]).includes(row[k]);
      if ('gte' in c || 'lte' in c || 'lt' in c) {
        const t = (row[k] as Date).getTime();
        return (!c.gte || t >= c.gte.getTime()) && (!c.lte || t <= c.lte.getTime()) && (!c.lt || t < c.lt.getTime());
      }
      if ('startsWith' in c) return typeof row[k] === 'string' && row[k].startsWith(c.startsWith);
      return true;
    }
    return (row[k] ?? null) === c;
  });

vi.mock('../../shared/db/prisma.js', () => {
  const capturedNotification = {
    findFirst: vi.fn(async () => (s.capture ? { ...s.capture } : null)),
    updateMany: vi.fn(async (args: Row) => {
      s.claims.push(args);
      if (s.capture?.status !== 'PENDING') return { count: 0 };
      Object.assign(s.capture, args.data);
      return { count: 1 };
    }),
    count: vi.fn(async () => 0),
  };
  const capturePayment = {
    createMany: vi.fn(async ({ data }: { data: Row[] }) => {
      for (const d of data) {
        if (s.links.some((l) => l.transactionId === d.transactionId)) throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      s.links.push(...data);
      return { count: data.length };
    }),
    findMany: vi.fn(async ({ where: w }: { where: Row }) => s.links.filter((l) => l.captureId === w.captureId)),
  };
  const transaction = {
    findFirst: vi.fn(async ({ where: w }: { where: Row }) => s.txs.find((t) => where(t, w)) ?? null),
    findMany: vi.fn(async ({ where: w }: { where: Row }) => s.txs.filter((t) => where(t, w))),
  };
  const recurringTransaction = {
    findFirst: vi.fn(async ({ where: w }: { where: Row }) => s.recurrences.find((r) => where(r, w)) ?? null),
    findMany: vi.fn(async ({ where: w }: { where: Row }) => s.recurrences.filter((r) => where(r, w))),
  };
  const account = {
    findFirst: vi.fn(async ({ where: w }: { where: Row }) => s.accounts.find((a) => where(a, w)) ?? null),
    findMany: vi.fn(async ({ where: w }: { where: Row }) => s.accounts.filter((a) => where(a, w))),
  };
  const tx = { capturedNotification, capturePayment, transaction, $queryRaw: vi.fn(async () => []) };
  return { prisma: { capturedNotification, capturePayment, transaction, recurringTransaction, account, $transaction: async (cb: (t: unknown) => unknown) => cb(tx) } };
});

vi.mock('../transactions/transactions.service.js', () => ({
  createTransaction: vi.fn(),
  createTransfer: vi.fn(),
  createInstallmentRowsInTx: vi.fn(),
  resolveAccountForTransaction: vi.fn(),
  getTransactionWithHousehold: vi.fn(async (id: string) => ({ id })),
  payCreditCardInvoice: vi.fn(async (input: Row, options: Row) => {
    s.calls.push(`invoice:${input.accountId}:${input.month}:${input.amount}:${options.sourceRef}`);
    if (s.failOn === 'invoice') throw new Error('invoice failed');
    const row = { id: 'pay-new', householdId: HH, amount: dec(input.amount), paid: true, invoicePaymentAccountId: input.accountId, sourceRef: options.sourceRef };
    s.txs.push(row);
    return { paymentTransaction: row };
  }),
  updateTransaction: vi.fn(async (id: string, _hh: string, input: Row) => {
    s.calls.push(`paid:${id}:${input.amount}:${input.paid}:${input.accountId}`);
    const row = s.txs.find((t) => t.id === id)!;
    Object.assign(row, { paid: input.paid, amount: dec(input.amount) });
    return row;
  }),
  calculateCreditCardInvoice: vi.fn(async (_card: string, month: string) => {
    const invoice = s.invoices[month];
    if (!invoice) throw new Error('no invoice');
    return { data: invoice };
  }),
}));
vi.mock('../recurring-transactions/recurring-transactions.service.js', () => ({
  payNextOccurrence: vi.fn(async (recurringId: string, _hh: string, input: Row) => {
    s.calls.push(`next:${recurringId}:${input.amount}:${input.accountId}`);
    if (s.failOn === 'next') throw Object.assign(new Error('This month already has an occurrence of the recurrence'), { statusCode: 409 });
    const row = { id: `occ-${recurringId.slice(0, 4)}`, householdId: HH, amount: dec(input.amount), paid: true, recurringTransactionId: recurringId };
    s.txs.push(row);
    return { transaction: row };
  }),
}));
vi.mock('../dashboard/cash-flow.loader.js', () => ({
  recurrenceEvents: vi.fn(async () => s.events),
}));

const { confirmCapturePayment, capturePaymentOptions } = await import('./captures.payment.js');
const { confirmCapturePaymentSchema } = await import('./captures.schema.js');

const scope = { householdId: HH, userId: 'u1' };
const capture = (cents: number, over: Row = {}) => ({
  id: 'cap-1', householdId: HH, status: 'PENDING', transactionId: null, dedupKey: KEY, package: 'com.bank.test',
  postedAt: new Date('2026-12-02T15:00:00.000Z'),
  parsed: { kind: 'PIX_OUT', type: 'EXPENSE', amountCents: cents, amount: cents / 100, description: 'CONDOMINIO TESTE' },
  ...over,
});
const body = (items: Row[], over: Row = {}) => confirmCapturePaymentSchema.parse({ sourceAccountId: BANK, date: '2026-12-02', items, ...over });

beforeEach(() => {
  s.capture = capture(98000);
  s.txs = [];
  s.recurrences = [
    { id: CONDO, householdId: HH, isActive: true, description: 'Condomínio', accountId: BANK, nextRunAt: new Date('2026-12-10T00:00:00.000Z') },
    { id: EXTRA, householdId: HH, isActive: true, description: 'Condomínio, taxa extra', accountId: BANK, nextRunAt: new Date('2026-12-10T00:00:00.000Z') },
  ];
  s.accounts = [
    { id: BANK, householdId: HH, isActive: true, type: 'CHECKING', name: 'Conta Teste' },
    { id: CARD, householdId: HH, isActive: true, type: 'CREDIT', name: 'Cartão Teste' },
  ];
  s.links = [];
  s.claims = [];
  s.calls = [];
  s.events = [];
  s.invoices = {};
  s.failOn = null;
});

describe('confirmCapturePayment', () => {
  it('one boleto pays two recurrences not generated yet: both occurrences paid, the capture linked to both, no expense of its own', async () => {
    const result = await confirmCapturePayment(scope, 'cap-1', body([
      { kind: 'recurrence', recurringId: CONDO, amount: 800 },
      { kind: 'recurrence', recurringId: EXTRA, amount: 180 },
    ]));
    expect(s.calls).toEqual([`next:${CONDO}:800:${BANK}`, `next:${EXTRA}:180:${BANK}`]);
    expect(s.links.map((l) => [l.captureId, l.transactionId])).toEqual([['cap-1', 'occ-3333'], ['cap-1', 'occ-4444']]);
    expect(s.capture).toMatchObject({ status: 'CONFIRMED', transactionId: 'occ-3333' });
    expect(result).toMatchObject({ created: true, capture: { status: 'CONFIRMED' }, transactionIds: ['occ-3333', 'occ-4444'] });
  });

  it('a recurrence already paid in the app is matched, the other occurrence (generated, pending) is marked paid', async () => {
    s.txs = [
      { id: PAID, householdId: HH, amount: dec(760), paid: true, recurringTransactionId: CONDO },
      { id: PENDING_OCC, householdId: HH, amount: dec(180), paid: false, recurringTransactionId: EXTRA },
    ];
    s.capture = capture(94000);
    await confirmCapturePayment(scope, 'cap-1', body([
      { kind: 'existing', transactionId: PAID },
      { kind: 'occurrence', transactionId: PENDING_OCC, amount: 180 },
    ]));
    expect(s.calls).toEqual([`paid:${PENDING_OCC}:180:true:${BANK}`]);
    expect(s.links.map((l) => l.transactionId)).toEqual([PAID, PENDING_OCC]);
  });

  it('a card invoice is paid with a reference of its own (a repeated confirm cannot pay it twice)', async () => {
    s.capture = capture(54321);
    await confirmCapturePayment(scope, 'cap-1', body([{ kind: 'invoice', cardAccountId: CARD, month: '2026-12', amount: 543.21 }]));
    expect(s.calls).toEqual([`invoice:${CARD}:2026-12:543.21:notif:${KEY}:p0`]);
    expect(s.links.map((l) => l.transactionId)).toEqual(['pay-new']);
  });

  it('refuses items that do not add up to the debit (400), writing nothing', async () => {
    await expect(confirmCapturePayment(scope, 'cap-1', body([{ kind: 'recurrence', recurringId: CONDO, amount: 800 }]))).rejects.toMatchObject({ statusCode: 400 });
    expect(s.calls).toEqual([]);
    expect(s.capture!.status).toBe('PENDING');
  });

  it('refuses a row another capture already paid (409) and a row of another household (404), writing nothing', async () => {
    s.capture = capture(76000);
    s.txs = [{ id: PAID, householdId: HH, amount: dec(760), paid: true, recurringTransactionId: CONDO }];
    s.links = [{ captureId: 'other', transactionId: PAID }];
    await expect(confirmCapturePayment(scope, 'cap-1', body([{ kind: 'existing', transactionId: PAID }]))).rejects.toMatchObject({ statusCode: 409 });
    s.txs = [{ id: PAID, householdId: 'hh-2', amount: dec(760), paid: true, recurringTransactionId: CONDO }];
    s.links = [];
    await expect(confirmCapturePayment(scope, 'cap-1', body([{ kind: 'existing', transactionId: PAID }]))).rejects.toMatchObject({ statusCode: 404 });
    expect(s.claims).toHaveLength(0);
  });

  it('an existing row must be paid already (a pending one is an "occurrence" item)', async () => {
    s.capture = capture(18000);
    s.txs = [{ id: PENDING_OCC, householdId: HH, amount: dec(180), paid: false, recurringTransactionId: EXTRA }];
    await expect(confirmCapturePayment(scope, 'cap-1', body([{ kind: 'existing', transactionId: PENDING_OCC }]))).rejects.toMatchObject({ statusCode: 400 });
  });

  it('paying needs a cash account the money left from (not a card)', async () => {
    await expect(confirmCapturePayment(scope, 'cap-1', body([
      { kind: 'recurrence', recurringId: CONDO, amount: 800 }, { kind: 'recurrence', recurringId: EXTRA, amount: 180 },
    ], { sourceAccountId: CARD }))).rejects.toMatchObject({ statusCode: 400 });
    expect(s.calls).toEqual([]);
  });

  it('a step that fails leaves the capture pending, and what was paid shows as paid on the next try', async () => {
    s.failOn = 'next';
    await expect(confirmCapturePayment(scope, 'cap-1', body([
      { kind: 'recurrence', recurringId: CONDO, amount: 800 }, { kind: 'recurrence', recurringId: EXTRA, amount: 180 },
    ]))).rejects.toMatchObject({ statusCode: 409 });
    expect(s.capture!.status).toBe('PENDING');
    expect(s.links).toHaveLength(0);
  });

  it('a card purchase cannot pay bills (400)', async () => {
    s.capture = capture(98000, { parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 98000, amount: 980 } });
    await expect(confirmCapturePayment(scope, 'cap-1', body([{ kind: 'recurrence', recurringId: CONDO, amount: 980 }]))).rejects.toMatchObject({ statusCode: 400 });
  });

  it('an already confirmed capture answers its rows again, writing nothing', async () => {
    s.capture = capture(98000, { status: 'CONFIRMED', transactionId: 'occ-3333' });
    s.links = [{ captureId: 'cap-1', transactionId: 'occ-3333' }, { captureId: 'cap-1', transactionId: 'occ-4444' }];
    const result = await confirmCapturePayment(scope, 'cap-1', body([{ kind: 'recurrence', recurringId: CONDO, amount: 980 }]));
    expect(result).toMatchObject({ created: false, transactionIds: ['occ-3333', 'occ-4444'] });
    expect(s.calls).toEqual([]);
  });

  it('the body is strict, names a kind per item and never repeats one', () => {
    const parse = (items: Row[]) => confirmCapturePaymentSchema.safeParse({ sourceAccountId: BANK, date: '2026-12-02', items }).success;
    expect(parse([])).toBe(false);
    expect(parse([{ kind: 'existing', transactionId: PAID, amount: 1 }])).toBe(false);
    expect(parse([{ kind: 'existing', transactionId: PAID }, { kind: 'existing', transactionId: PAID }])).toBe(false);
    expect(parse([{ kind: 'recurrence', recurringId: CONDO, amount: 1 }, { kind: 'recurrence', recurringId: CONDO, amount: 1 }])).toBe(false);
    expect(parse([{ kind: 'invoice', cardAccountId: CARD, month: '2026-13', amount: 1 }])).toBe(false);
  });
});

describe('capturePaymentOptions', () => {
  it('offers the bills of the month and suggests the two recurrences whose values add up to the debit', async () => {
    s.events = [
      { source: 'recurrence', sourceId: CONDO, date: '2026-12-10', description: 'Condomínio', amountCents: -80000, accountId: BANK },
      { source: 'recurrence', sourceId: EXTRA, date: '2026-12-10', description: 'Condomínio, taxa extra', amountCents: -18000, accountId: BANK },
      { source: 'recurrence', sourceId: CONDO, date: '2027-01-10', description: 'Condomínio', amountCents: -80000, accountId: BANK },
      { source: 'recurrence', sourceId: 'salary', date: '2026-12-05', description: 'Salário', amountCents: 500000, accountId: BANK },
    ];
    const options = await capturePaymentOptions(HH, 'cap-1');
    expect(options.eligible).toBe(true);
    const recurrences = options.candidates.filter((c) => c.kind === 'recurrence');
    // only the next occurrence of each recurrence can be paid now; an income is never a bill
    expect(recurrences.map((c) => [c.recurringId, c.amount, c.date])).toEqual([[CONDO, 800, '2026-12-10'], [EXTRA, 180, '2026-12-10']]);
    expect(options.suggestion).toEqual(recurrences.map((c) => c.key));
  });

  it('a pending occurrence and an occurrence already paid near the day are offered too', async () => {
    s.txs = [
      { id: PENDING_OCC, householdId: HH, type: 'EXPENSE', accountId: BANK, amount: dec(180), paid: false, recurringTransactionId: EXTRA, description: 'Condomínio, taxa extra', date: new Date('2026-11-28T00:00:00.000Z') },
      { id: PAID, householdId: HH, type: 'EXPENSE', accountId: BANK, amount: dec(760), paid: true, recurringTransactionId: CONDO, description: 'Condomínio', date: new Date('2026-12-01T00:00:00.000Z') },
    ];
    s.capture = capture(94000);
    const options = await capturePaymentOptions(HH, 'cap-1');
    expect(options.candidates.map((c) => [c.kind, c.transactionId, c.amount])).toEqual(expect.arrayContaining([
      ['occurrence', PENDING_OCC, 180],
      ['existing', PAID, 760],
    ]));
    expect(options.suggestion?.length).toBe(2);
  });

  it('an open invoice of the same value is a candidate (and the suggestion)', async () => {
    s.capture = capture(54321);
    s.invoices = { '2026-12': { total: 543.21, remainingToPay: 543.21, statementTotal: 543.21, dueDate: '2026-12-10' }, '2026-11': { total: 0, remainingToPay: 0, statementTotal: 400, dueDate: '2026-11-10' } };
    const options = await capturePaymentOptions(HH, 'cap-1');
    const invoices = options.candidates.filter((c) => c.kind === 'invoice');
    expect(invoices.map((c) => [c.cardAccountId, c.month, c.amount])).toEqual([[CARD, '2026-12', 543.21]]);
    expect(options.suggestion).toEqual([invoices[0]!.key]);
  });

  it('the invoice candidate carries what is left of that invoice, not the running debt of the card (P30)', async () => {
    s.capture = capture(76490);
    s.invoices = { '2026-12': { total: 1979.7, remainingToPay: 764.9, statementTotal: 764.9, dueDate: '2026-12-10' } };
    const options = await capturePaymentOptions(HH, 'cap-1');
    expect(options.candidates.filter((c) => c.kind === 'invoice').map((c) => [c.month, c.amount])).toEqual([['2026-12', 764.9]]);
  });

  it('a card purchase gets no options', async () => {
    s.capture = capture(98000, { parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 98000, amount: 980 } });
    expect(await capturePaymentOptions(HH, 'cap-1')).toMatchObject({ eligible: false, candidates: [], suggestion: null });
  });
});

/**
 * P49 ticket 06: every refusal of the capture as the payment of bills carries its own code, with the same English
 * sentence and the same status as before. The difference between the bills and the debit goes in `params` (reais) with
 * its direction, so the app shows it formatted. Invented data only.
 */
describe('P49 ticket 06: the refusals of the payment of bills carry their own code', () => {
  async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
    try {
      await run();
    } catch (error) {
      return error as Record<string, unknown>;
    }
    throw new Error('expected a refusal');
  }
  const pay = (items: Row[], over: Row = {}) => refusal(() => confirmCapturePayment(scope, 'cap-1', body(items, over)));

  it('two bills that add up to more than the capture: CAPTURE_BILLS_SUM_MISMATCH (400), difference and direction in params', async () => {
    const error = await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 800 }, { kind: 'recurrence', recurringId: EXTRA, amount: 300.5 }]);
    expect(error).toMatchObject({
      code: 'CAPTURE_BILLS_SUM_MISMATCH', statusCode: 400,
      message: 'The bills add up to more than the captured value (difference of 120.5)',
      params: { difference: 120.5, direction: 'more' },
    });
    expect(s.calls).toEqual([]);
  });

  it('bills that add up to less than the capture: the same code with direction less', async () => {
    expect(await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 800 }])).toMatchObject({
      code: 'CAPTURE_BILLS_SUM_MISMATCH', statusCode: 400,
      message: 'The bills add up to less than the captured value (difference of 180)',
      params: { difference: 180, direction: 'less' },
    });
  });

  it('a bill another capture already paid: CAPTURE_BILL_ALREADY_PAID (409)', async () => {
    s.capture = capture(76000);
    s.txs = [{ id: PAID, householdId: HH, amount: dec(760), paid: true, recurringTransactionId: CONDO }];
    s.links = [{ captureId: 'other', transactionId: PAID }];
    expect(await pay([{ kind: 'existing', transactionId: PAID }])).toMatchObject({
      code: 'CAPTURE_BILL_ALREADY_PAID', statusCode: 409, message: 'This bill was already paid by another capture',
    });
  });

  it('a bill paid by another capture meanwhile: CAPTURE_BILL_ALREADY_PAID (409)', async () => {
    s.capture = capture(18000);
    s.txs = [{ id: PENDING_OCC, householdId: HH, amount: dec(180), paid: false, recurringTransactionId: EXTRA }];
    const service = await import('../transactions/transactions.service.js');
    vi.mocked(service.updateTransaction).mockImplementationOnce(async (id: string) => {
      s.links.push({ captureId: 'other', transactionId: id });
      return s.txs.find((t) => t.id === id) as never;
    });
    expect(await pay([{ kind: 'occurrence', transactionId: PENDING_OCC, amount: 180 }])).toMatchObject({
      code: 'CAPTURE_BILL_ALREADY_PAID', statusCode: 409, message: 'One of the bills was paid by another capture meanwhile',
    });
  });

  it('a capture that is not pending: CAPTURE_NOT_PENDING (409) with the status in params', async () => {
    s.capture = capture(98000, { status: 'DISMISSED' });
    expect(await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 980 }])).toMatchObject({
      code: 'CAPTURE_NOT_PENDING', statusCode: 409, message: 'A dismissed capture cannot be confirmed', params: { status: 'dismissed' },
    });
  });

  it('a card purchase: CAPTURE_PAYMENT_NOT_OUTFLOW (400)', async () => {
    s.capture = capture(98000, { parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 98000, amount: 980 } });
    expect(await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 980 }])).toMatchObject({
      code: 'CAPTURE_PAYMENT_NOT_OUTFLOW', statusCode: 400, message: 'Only an outflow with a value can be the payment of bills',
    });
  });

  it('a row already made that is not paid yet: CAPTURE_BILL_NOT_PAID_YET (400)', async () => {
    s.capture = capture(18000);
    s.txs = [{ id: PENDING_OCC, householdId: HH, amount: dec(180), paid: false, recurringTransactionId: EXTRA }];
    expect(await pay([{ kind: 'existing', transactionId: PENDING_OCC }])).toMatchObject({
      code: 'CAPTURE_BILL_NOT_PAID_YET', statusCode: 400, message: 'A row that is not paid yet is an occurrence to pay, not a payment already made',
    });
  });

  it('a row that is no bill (neither an invoice payment nor an occurrence): CAPTURE_BILL_NOT_PAYABLE (400)', async () => {
    s.capture = capture(18000);
    s.txs = [{ id: PAID, householdId: HH, amount: dec(180), paid: true, recurringTransactionId: null }];
    expect(await pay([{ kind: 'existing', transactionId: PAID }])).toMatchObject({
      code: 'CAPTURE_BILL_NOT_PAYABLE', statusCode: 400, message: 'Only an invoice payment or an occurrence of a recurrence can be linked',
    });
    expect(await pay([{ kind: 'occurrence', transactionId: PAID, amount: 180 }])).toMatchObject({
      code: 'CAPTURE_BILL_NOT_PAYABLE', statusCode: 400, message: 'The row is not an occurrence of a recurrence',
    });
  });

  it('paying without the account the money left from: CAPTURE_PAYMENT_ACCOUNT_REQUIRED (400)', async () => {
    expect(await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 800 }, { kind: 'recurrence', recurringId: EXTRA, amount: 180 }], { sourceAccountId: undefined })).toMatchObject({
      code: 'CAPTURE_PAYMENT_ACCOUNT_REQUIRED', statusCode: 400, message: 'Inform the account the money left from',
    });
  });

  it('paying from a credit card: CAPTURE_PAYMENT_FROM_CARD (400)', async () => {
    expect(await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 800 }, { kind: 'recurrence', recurringId: EXTRA, amount: 180 }], { sourceAccountId: CARD })).toMatchObject({
      code: 'CAPTURE_PAYMENT_FROM_CARD', statusCode: 400, message: 'Bills are paid from a cash account, not from a credit card',
    });
  });

  it('a capture claimed by another request meanwhile: CAPTURE_CHANGED_ELSEWHERE (409)', async () => {
    const recurring = await import('../recurring-transactions/recurring-transactions.service.js');
    vi.mocked(recurring.payNextOccurrence).mockImplementationOnce(async (recurringId: string, _hh: string, input?: Row) => {
      s.capture!.status = 'CONFIRMED';
      const row = { id: `occ-${recurringId.slice(0, 4)}`, householdId: HH, amount: dec(input?.amount), paid: true, recurringTransactionId: recurringId };
      s.txs.push(row);
      return { transaction: row } as never;
    });
    expect(await pay([{ kind: 'recurrence', recurringId: CONDO, amount: 800 }, { kind: 'recurrence', recurringId: EXTRA, amount: 180 }])).toMatchObject({
      code: 'CAPTURE_CHANGED_ELSEWHERE', statusCode: 409, message: 'The capture is no longer pending',
    });
  });
});
