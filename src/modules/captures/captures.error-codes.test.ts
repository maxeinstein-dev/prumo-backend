import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 05: every refusal of the capture box (confirm, link, transfer pair, dismiss, restore, the phone's confirm)
 * carries its own code, with the same English sentence and the same status as before. The app translates by the code,
 * never by the sentence. One case per refusal point of captures.service.ts, plus the CaptureTransactionRemovedError.
 * No database: the rows are fakes. Invented data only.
 */
type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  captures: {} as Record<string, Row>,
  /** What the next claims (updateMany on captures) answer, in order; when empty the fake decides by the status. */
  claims: [] as number[],
  person: null as Row | null,
  account: null as Row | null,
  target: null as Row | null,
  sameEntry: 1,
  taken: 0,
  owner: null as Row | null,
  /** The type the fake createTransaction says it wrote (the installments recheck it). */
  createdType: 'EXPENSE',
  /** createTransaction / createTransfer fail with a unique violation (a confirm that lost the race). */
  uniqueViolation: false,
  /** Runs right before the unique violation (another request changes the capture meanwhile). */
  meanwhile: null as (() => void) | null,
}));

vi.mock('../../shared/db/prisma.js', () => {
  const capturedNotification = {
    findFirst: async ({ where }: { where: { id?: string; dedupKey?: string } }) => {
      const found = Object.values(state.captures).find((c) => (where.id ? c.id === where.id : c.dedupKey === where.dedupKey));
      return found ? { ...found } : null;
    },
    updateMany: async ({ where, data }: { where: { id: string | { in: string[] }; status: string }; data: Row }) => {
      if (state.claims.length) return { count: state.claims.shift()! };
      const ids = typeof where.id === 'string' ? [where.id] : where.id.in;
      let count = 0;
      for (const id of ids) {
        const c = state.captures[id];
        if (c && c.status === where.status) {
          Object.assign(c, data);
          count += 1;
        }
      }
      return { count };
    },
    count: async () => state.taken,
  };
  const tx = {
    $queryRaw: async () => [],
    capturedNotification,
    capturePayment: { count: async () => 0 },
    transaction: { findFirst: async () => state.target, count: async () => state.sameEntry },
    settlement: { create: async () => ({}) },
  };
  const prisma = {
    ...tx,
    transaction: { findFirst: async (args: { where: { sourceRef?: string } }) => (args.where.sourceRef ? state.owner : state.target), count: async () => state.sameEntry },
    person: { findMany: async () => (state.person ? [state.person] : []) },
    $transaction: async (run: (db: typeof tx) => unknown) => run(tx),
  };
  return { prisma };
});

vi.mock('../transactions/transactions.service.js', async () => {
  const { prisma } = await import('../../shared/db/prisma.js');
  const unique = () => Object.assign(new Error('unique'), { code: 'P2002' });
  return {
    resolveAccountForTransaction: vi.fn(async () => state.account),
    createTransaction: vi.fn(async (input: Row, _userId: string, hooks?: { inTransaction?: (tx: unknown, created: Row) => Promise<void> }) => {
      if (state.uniqueViolation) {
        state.meanwhile?.();
        throw unique();
      }
      const row = { id: 'lancamento-teste', ...input, type: state.createdType };
      await hooks?.inTransaction?.(prisma, row);
      return row;
    }),
    createTransfer: vi.fn(async (_input: Row, hooks?: { inTransaction?: (tx: unknown, created: Row) => Promise<void> }) => {
      if (state.uniqueViolation) throw unique();
      const row = { id: 'transferencia-teste' };
      await hooks?.inTransaction?.(prisma, row);
      return row;
    }),
    createInstallmentRowsInTx: vi.fn(async () => []),
    getTransactionWithHousehold: vi.fn(async (id: string) => ({ id })),
  };
});

const service = await import('./captures.service.js');
const { confirmCaptureSchema } = await import('./captures.schema.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'casa-teste';
const SCOPE = { householdId: HH, userId: 'usuario-teste' };
const CARD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CHECKING = '22222222-2222-4222-8222-222222222222';
const PERSON = '33333333-3333-4333-8333-333333333333';
const TX = '44444444-4444-4444-8444-444444444444';
const POSTED = new Date('2026-11-20T15:00:00Z');

const capture = (id: string, patch: Row = {}): Row => ({
  id, householdId: HH, dedupKey: `chave-${id}`, status: 'PENDING', transactionId: null, postedAt: POSTED,
  package: 'com.exemplo.banco', parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 3719 }, ...patch,
});
const put = (...rows: Row[]) => {
  for (const row of rows) state.captures[row.id as string] = row;
};

beforeEach(() => {
  state.captures = {};
  state.claims = [];
  state.person = { id: PERSON, name: 'Pessoa Teste', isActive: true, userId: null };
  state.account = { id: CARD, type: 'CREDIT', closingDay: 5 };
  state.target = { id: TX, type: 'EXPENSE', installmentId: null, isRefund: false };
  state.sameEntry = 1;
  state.taken = 0;
  state.owner = null;
  state.createdType = 'EXPENSE';
  state.uniqueViolation = false;
  state.meanwhile = null;
  put(capture('cap'));
});

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

const body = (over: Row = {}) =>
  confirmCaptureSchema.parse({ type: 'EXPENSE', accountId: CARD, categoryName: 'FOOD', amount: 37.19, description: 'Loja Exemplo', date: '2026-11-20', ...over });
const confirm = (over: Row = {}) => service.confirmCapture(SCOPE, 'cap', body(over));
const link = () => service.linkCaptureToTransaction(SCOPE, 'cap', TX);
const withStatus = (status: string, run: () => unknown) => () => {
  put(capture('cap', { status }));
  return run();
};

/** An outflow and an own income of the same Pix (the transfer pair). */
const pair = (outPatch: Row = {}, inPatch: Row = {}) => {
  put(
    capture('saida', { parsed: { kind: 'PIX_OUT', type: 'EXPENSE', amountCents: 6137 }, ...outPatch }),
    capture('entrada', { parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 6137, warning: 'POSSIBLE_OWN_TRANSFER' }, ...inPatch }),
  );
};
const transfer = () =>
  service.confirmTransferPair(HH, { outCaptureId: 'saida', inCaptureId: 'entrada', fromAccountId: CHECKING, toAccountId: CARD, amount: 61.37, date: new Date(2026, 10, 20) } as never);

type Case = [label: string, code: string, status: number, message: string, run: () => unknown, params?: Record<string, string>];

const cases: Case[] = [
  // confirm (the box, and the phone's notice)
  ['confirm: a dismissed capture', 'CAPTURE_NOT_PENDING', 409, 'A dismissed capture cannot be confirmed', withStatus('DISMISSED', () => confirm()), { status: 'dismissed' }],
  ['confirm: an ignored capture', 'CAPTURE_NOT_PENDING', 409, 'A ignored capture cannot be confirmed', withStatus('IGNORED', () => confirm()), { status: 'ignored' }],
  ['confirm: an XP draft', 'CAPTURE_IS_XP', 400, 'An XP capture is confirmed as an investment movement (POST /captures/:id/confirm-investment), not as a transaction',
    () => { put(capture('cap', { parsed: { kind: 'XP_INCOME' } })); return confirm(); }],
  ['confirm: a refund as a settlement', 'CAPTURE_REFUND_NOT_SETTLEMENT', 400, 'A refund is not a settlement with a person',
    () => { put(capture('cap', { parsed: { kind: 'REFUND', type: 'INCOME', amountCents: 3719 } })); return confirm({ type: 'INCOME', settlement: { personId: PERSON } }); }],
  ['confirm: a settlement with an inactive person', 'CAPTURE_SETTLEMENT_PERSON_INACTIVE', 400, 'Pessoa Teste is inactive: reactivate the person before a settlement with them',
    () => { state.person = { ...state.person, isActive: false }; return confirm({ settlement: { personId: PERSON } }); }, { name: 'Pessoa Teste' }],
  ['confirm: claimed elsewhere at the same moment', 'CAPTURE_CHANGED_ELSEWHERE', 409, 'The capture is no longer pending', () => { state.claims = [0]; return confirm(); }],
  ['confirm: lost the race and the capture changed', 'CAPTURE_CHANGED_ELSEWHERE', 409, 'The capture was changed by another request',
    () => {
      state.uniqueViolation = true;
      state.owner = { id: 'outro-lancamento' };
      state.meanwhile = () => { state.captures.cap!.status = 'DISMISSED'; };
      return confirm();
    }],
  ['phone confirm: a dismissed capture', 'CAPTURE_NOT_PENDING', 409, 'A dismissed capture cannot be confirmed', withStatus('DISMISSED', () => service.confirmFromDevice(SCOPE, 'chave-cap')), { status: 'dismissed' }],

  // confirm in installments
  ['installments: a refund', 'CAPTURE_INSTALLMENTS_ONLY_EXPENSE', 400, 'Installments are only for an expense: this capture is a refund',
    () => { put(capture('cap', { parsed: { kind: 'REFUND', type: 'INCOME', amountCents: 3719 } })); return confirm({ type: 'INCOME', installments: 3 }); }],
  ['installments: an income', 'CAPTURE_INSTALLMENTS_ONLY_EXPENSE', 400, 'Installments are only for an expense', () => confirm({ type: 'INCOME', installments: 3 })],
  ['installments: written as something else', 'CAPTURE_INSTALLMENTS_ONLY_EXPENSE', 400, 'Installments are only for an expense', () => { state.createdType = 'INCOME'; return confirm({ installments: 3 }); }],
  ['installments: a reference month', 'CAPTURE_INSTALLMENTS_NO_REFERENCE_MONTH', 400, 'A purchase in installments has no single reference month: its installments are dated one per month',
    () => confirm({ installments: 3, competenceMonth: '2026-12' })],
  ['installments: not a credit card', 'INSTALLMENT_ONLY_CARD', 400, 'Installments are only for a credit card account',
    () => { state.account = { id: CHECKING, type: 'CHECKING' }; return confirm({ accountId: CHECKING, installments: 3 }); }],
  ['installments: too small', 'INSTALLMENT_AMOUNT_TOO_SMALL', 400, 'The amount is too small to be divided in that many installments', () => confirm({ amount: 0.01, installments: 3 })],
  ['installments: claimed elsewhere at the same moment', 'CAPTURE_CHANGED_ELSEWHERE', 409, 'The capture is no longer pending', () => { state.claims = [0]; return confirm({ installments: 3 }); }],

  // link to a transaction already in the books ("É o mesmo")
  ['link: confirmed as another transaction', 'CAPTURE_CONFIRMED_AS_OTHER', 409, 'The capture was already confirmed as another transaction',
    () => { put(capture('cap', { status: 'CONFIRMED', transactionId: 'outro-lancamento' })); return link(); }],
  ['link: a dismissed capture', 'CAPTURE_NOT_PENDING', 409, 'A dismissed capture cannot be linked', withStatus('DISMISSED', link), { status: 'dismissed' }],
  ['link: an XP draft', 'CAPTURE_IS_XP', 400, 'An XP capture is confirmed as an investment movement, not linked to a transaction',
    () => { put(capture('cap', { parsed: { kind: 'XP_INCOME' } })); return link(); }],
  ['link: a transfer', 'CAPTURE_LINK_ONLY_INCOME_OR_EXPENSE', 400, 'Only an income or an expense can be linked to a capture', () => { state.target = { ...state.target, type: 'TRANSFER' }; return link(); }],
  ['link: an installment', 'CAPTURE_LINK_INSTALLMENT_OR_REFUND', 400, 'A part of a purchase in installments or a refund cannot be linked to a capture',
    () => { state.target = { ...state.target, installmentId: 'plano-teste' }; return link(); }],
  ['link: does not look like the capture', 'CAPTURE_LINK_MISMATCH', 409, 'This transaction does not look like the capture: the amount, the type or the day differ', () => { state.sameEntry = 0; return link(); }],
  ['link: belongs to another capture', 'CAPTURE_LINK_TAKEN', 409, 'This transaction already belongs to another capture', () => { state.taken = 1; return link(); }],
  ['link: claimed elsewhere at the same moment', 'CAPTURE_CHANGED_ELSEWHERE', 409, 'The capture is no longer pending', () => { state.claims = [0]; return link(); }],

  // transfer pair (P27)
  ['transfer: a side not pending', 'CAPTURE_TRANSFER_NOT_PENDING', 409, 'Both captures must be pending to be confirmed as a transfer', () => { pair({}, { status: 'DISMISSED' }); return transfer(); }],
  ['transfer: not an outflow and an own income', 'CAPTURE_TRANSFER_PAIR_INVALID', 400, 'The captures are not an outflow and an own income of the same amount',
    () => { pair({}, { parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 6129, warning: 'POSSIBLE_OWN_TRANSFER' } }); return transfer(); }],
  ['transfer: a side claimed at the same moment', 'CAPTURE_TRANSFER_NOT_PENDING', 409, 'One of the captures is no longer pending', () => { pair(); state.claims = [1]; return transfer(); }],
  ['transfer: lost the race', 'CAPTURE_CHANGED_ELSEWHERE', 409, 'The outflow was already confirmed some other way', () => { pair(); state.uniqueViolation = true; return transfer(); }],

  // dismiss and restore
  ['dismiss: a confirmed capture', 'CAPTURE_NOT_PENDING', 409, 'A confirmed capture cannot be dismissed',
    () => { put(capture('cap', { status: 'CONFIRMED', transactionId: TX })); return service.dismissCapture(HH, 'cap'); }, { status: 'confirmed' }],
  ['restore: a pending capture', 'CAPTURE_NOT_DISMISSED', 409, 'Only a dismissed capture can be restored (this one is pending)', () => service.restoreCapture(HH, 'cap'), { status: 'pending' }],
  // P50 04: the hidden mark of a bank line that a notification took
  ['restore: a bank line merged into a notification', 'CAPTURE_MERGED', 409, 'This bank line was merged into another capture and cannot be restored',
    () => { put(capture('cap', { status: 'DISMISSED', package: 'open-finance', parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 5990, mergedInto: 'outra-captura' } })); return service.restoreCapture(HH, 'cap'); }],

  // the transaction of a confirmed capture was deleted
  ['confirm: its transaction was deleted', 'CAPTURE_TRANSACTION_REMOVED', 409, 'The transaction created from this capture was deleted; the capture stays confirmed and cannot be confirmed again',
    withStatus('CONFIRMED', () => confirm())],
  ['link: its transaction was deleted', 'CAPTURE_TRANSACTION_REMOVED', 409, 'The transaction created from this capture was deleted; the capture stays confirmed and cannot be confirmed again',
    withStatus('CONFIRMED', link)],
  ['phone confirm: its transaction was deleted', 'CAPTURE_TRANSACTION_REMOVED', 409, 'The transaction created from this capture was deleted; the capture stays confirmed and cannot be confirmed again',
    withStatus('CONFIRMED', () => service.confirmFromDevice(SCOPE, 'chave-cap'))],
];

describe('captures: every refusal carries its own code (P49 ticket 05)', () => {
  it.each(cases)('%s → %s', async (_label, code, status, message, run, params) => {
    const error = await refusal(run);
    expect(error.code).toBe(code);
    expect(error.statusCode).toBe(status);
    expect(error.message).toBe(message);
    expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
    if (params) expect(error.params).toEqual(params);
    else expect(error.params).toBeUndefined();
  });
});
