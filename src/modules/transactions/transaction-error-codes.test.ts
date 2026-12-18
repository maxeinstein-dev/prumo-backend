import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 04: every refusal of creating, editing and deleting a transaction (the form and the statement: refund,
 * installments, transfer, reference month, custom category, a row changed by someone else, splits with members, the
 * personal account of another member) carries its own code, with the same English sentence and the same status as
 * before. The app translates by the code, never by the sentence. One case per refusal point of transactions.service.ts,
 * transaction-splits.service.ts and categoryLock.ts. No database: the rows are fakes. Invented data only.
 */
const state = vi.hoisted(() => ({
  findAccount: (_args: Record<string, any>): unknown => null,
  accounts: [] as unknown[],
  currencies: {} as Record<string, string>,
  members: (_args: Record<string, any>): unknown[] => [],
  category: null as unknown,
  existing: null as unknown,
  fresh: null as unknown,
  split: null as unknown,
  queryRows: [] as unknown[],
}));

vi.mock('../../shared/db/prisma.js', () => {
  const db = {
    $queryRaw: async () => state.queryRows,
    account: {
      findFirst: async (args: Record<string, any>) => state.findAccount(args),
      findMany: async () => state.accounts,
      findUnique: async (args: { where: { id: string } }) => ({ type: 'CHECKING', currency: state.currencies[args.where.id] ?? 'BRL' }),
    },
    householdMember: { findMany: async (args: Record<string, any>) => state.members(args) },
    category: { findFirst: async () => state.category, findMany: async () => [] },
    transaction: { findFirst: async () => state.existing, create: async () => ({ id: 'lancamento-teste' }) },
    transactionSplit: { findUnique: async () => state.split, create: async () => ({}) },
  };
  const tx = { ...db, transaction: { ...db.transaction, findFirst: async () => state.fresh } };
  return { prisma: { ...db, $transaction: async (run: (client: typeof tx) => unknown) => run(tx) } };
});
vi.mock('../../shared/services/balance.service.js', () => ({
  applyTransfer: vi.fn(),
  applyDeallocation: vi.fn(),
  recalculateCreditCardLimit: vi.fn(),
  updateBalanceForNormalTransaction: vi.fn(),
}));
vi.mock('../../shared/db/lock-accounts.js', () => ({ lockAccountsInOrder: vi.fn() }));

const service = await import('./transactions.service.js');
const { updateTransactionSplit } = await import('./transaction-splits.service.js');
const { lockCustomCategory } = await import('../../shared/utils/categoryLock.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');
const { prisma } = await import('../../shared/db/prisma.js');

const HOUSEHOLD = 'casa-teste';
const ACCOUNT = 'conta-teste';
const OTHER_ACCOUNT = 'outra-conta-teste';
const USER = 'usuario-teste';
const MEMBER = 'membro-teste';
const CATEGORY = 'CUSTOM:11111111-2222-3333-4444-555555555555';
const DATE = new Date('2026-12-05T12:00:00Z');

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

/** A money value with the two methods the update compares with. */
const money = (value: number) => ({ toNumber: () => value, equals: (other: { toNumber(): number }) => other.toNumber() === value });

/** An ordinary paid expense of 40 with no account: the update reads it, and its fresh copy is the same unless a case changes it. */
const plainRow = (patch: Record<string, unknown> = {}) => ({
  id: 'lancamento-teste', householdId: HOUSEHOLD, type: 'EXPENSE', accountId: null, paid: true, categoryName: 'OTHER_EXPENSES',
  amount: money(40), competenceMonth: null, isRefund: false, date: DATE, attachmentUrl: null, invoicePaymentAccountId: null,
  paidByPersonId: null, ...patch,
});

beforeEach(() => {
  state.findAccount = () => null;
  state.accounts = [];
  state.currencies = {};
  state.members = () => [];
  state.category = null;
  state.existing = plainRow();
  state.fresh = plainRow();
  state.split = null;
  state.queryRows = [];
});

type Case = [label: string, code: string, status: number, message: string, run: () => unknown, params?: Record<string, unknown>];

const expense = { householdId: HOUSEHOLD, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: 40, description: 'Teste', date: DATE };
const splitWith = (members: (args: Record<string, any>) => unknown[]) => () => {
  state.members = members;
  return service.createTransaction({ ...expense, isSplit: true, splits: [{ userId: MEMBER, amount: 20 }] } as never);
};
const editor = { userId: MEMBER, role: 'EDITOR', sharedAccountIds: [], allowPersonalAccountAccess: false };
/** First call: the members of the household; second: the personal household of the member (by userId). */
const membersThen = (personal: unknown[]) => (args: Record<string, any>) => (args.where.userId ? personal : [editor]);
const transfer = { householdId: HOUSEHOLD, fromAccountId: ACCOUNT, toAccountId: OTHER_ACCOUNT, amount: 40, date: DATE };
const bothAccounts = () => {
  state.findAccount = (args) => ({ id: args.where.id, name: 'Conta Teste', type: 'CHECKING' });
};
/** The account is not in the household nor in the user's own: it is the personal account of another member. */
const personalOfAnother = (owner: { userId: string; householdId: string }, accountHousehold: string) => () => {
  let call = 0;
  state.findAccount = () => (++call === 3 ? { id: ACCOUNT, householdId: accountHousehold } : null);
  state.members = (args) => {
    if (args.where.userId === USER) return [{ userId: USER, household: { id: 'casa-pessoal-teste' } }];
    if (args.where.householdId) return [{ userId: USER, allowPersonalAccountAccess: false }, { userId: MEMBER, allowPersonalAccountAccess: true }];
    return [{ userId: owner.userId, household: { id: owner.householdId } }];
  };
  return service.resolveAccountForTransaction(HOUSEHOLD, ACCOUNT, USER);
};

const cases: Case[] = [
  // transactions.service.ts: refund and reference month (create and edit)
  ['a refund on an expense', 'TRANSACTION_REFUND_ONLY_INCOME', 400, 'Estorno só vale para receita. Lance como receita ou desmarque "É estorno".', () => service.assertValidRefund(true, 'EXPENSE')],
  ['a reference month on a transfer', 'TRANSACTION_COMPETENCE_TYPE', 400, 'competenceMonth only applies to INCOME and EXPENSE transactions', () => service.assertValidCompetence('2026-11', 'TRANSFER', DATE)],
  ['a reference month far from the date', 'TRANSACTION_COMPETENCE_OUT_OF_RANGE', 400, 'competenceMonth must be within 24 months of the transaction date', () => service.assertValidCompetence('2062-10', 'EXPENSE', DATE), { months: 24 }],

  // the household the route resolves (three entry points)
  ['create with no household', 'HOUSEHOLD_REQUIRED', 400, 'householdId is required', () => service.createTransaction({ ...expense, householdId: '' } as never)],
  ['installments with no household', 'HOUSEHOLD_REQUIRED', 400, 'householdId is required', () => service.createInstallmentPurchase({ ...expense, householdId: '', accountId: ACCOUNT, installments: 3 } as never)],
  ['a batch with no household', 'HOUSEHOLD_REQUIRED', 400, 'householdId is required', () => service.batchCreateTransactions({ householdId: '', transactions: [] } as never)],

  // a custom category that is gone (create, and the lock every write takes)
  ['create: a custom category of another household', 'CATEGORY_UNAVAILABLE', 400, 'Custom category not found or does not belong to this household', () => service.createTransaction({ ...expense, type: undefined, categoryName: CATEGORY } as never)],
  ['lock: a custom category with a broken id', 'CATEGORY_UNAVAILABLE', 400, 'Custom category not found or does not belong to this household', () => lockCustomCategory(prisma as never, HOUSEHOLD, 'CUSTOM:nao-e-uuid')],
  ['lock: a custom category deleted meanwhile', 'CATEGORY_UNAVAILABLE', 400, 'Custom category not found or does not belong to this household', () => lockCustomCategory(prisma as never, HOUSEHOLD, CATEGORY)],

  // the payment of a card invoice is made by the pay route only
  ['create: an invoice payment mark', 'INVOICE_PAYMENT_BY_PAY_ROUTE', 400, 'Pagamento de fatura só pode ser criado pela rota de pagar fatura (POST /transactions/credit-cards/:accountId/pay-invoice).', () => service.createTransaction({ ...expense, attachmentUrl: 'invoice_pay:abc' } as never)],
  ['edit: an invoice payment mark', 'INVOICE_PAYMENT_BY_PAY_ROUTE', 400, 'Pagamento de fatura só pode ser criado pela rota de pagar fatura (POST /transactions/credit-cards/:accountId/pay-invoice).', () => service.updateTransaction('lancamento-teste', HOUSEHOLD, { attachmentUrl: 'invoice_pay:abc' })],

  // splitting with members of the household
  ['split: not a member', 'SPLIT_USER_NOT_MEMBER', 400, `User ${MEMBER} is not a member of this household`, splitWith(() => []), { userId: MEMBER }],
  ['split: a viewer', 'SPLIT_USER_ROLE', 400, `User ${MEMBER} must be an EDITOR or OWNER to participate in splits`, splitWith(() => [{ ...editor, role: 'VIEWER' }]), { userId: MEMBER }],
  ['split: no personal household', 'SPLIT_USER_NO_HOUSEHOLD', 400, `User ${MEMBER} does not have a personal household`, splitWith(membersThen([])), { userId: MEMBER }],
  ['split: no shared account', 'SPLIT_USER_NO_SHARED_ACCOUNT', 400, `User ${MEMBER} must have at least one shared account or credit card to participate in splits. Please share an account in your account settings.`, splitWith(membersThen([{ household: { id: 'casa-pessoal-teste' } }])), { userId: MEMBER }],

  // installments
  ['installments: too small an amount', 'INSTALLMENT_AMOUNT_TOO_SMALL', 400, 'The amount is too small to be divided in that many installments', () => service.createInstallmentPurchase({ ...expense, accountId: ACCOUNT, amount: 0.05, installments: 12 } as never)],
  ['installments: a bank account', 'INSTALLMENT_ONLY_CARD', 400, 'Installments are only for a credit card account', () => {
    state.findAccount = () => ({ id: ACCOUNT, type: 'CHECKING', closingDay: null, dueDay: null });
    return service.createInstallmentPurchase({ ...expense, accountId: ACCOUNT, amount: 120, installments: 3 } as never);
  }],

  // editing
  ['edit: the row keeps changing under the call', 'TRANSACTION_BUSY', 409, 'A transação está sendo alterada por outra pessoa; tente de novo.', () => {
    state.fresh = plainRow({ paid: false });
    return service.updateTransaction('lancamento-teste', HOUSEHOLD, { description: 'Outra' });
  }],
  ['edit: the amount changed in another tab', 'TRANSACTION_CHANGED_ELSEWHERE', 409, 'A transação foi alterada por outra pessoa; recarregue e tente de novo.', () => {
    state.fresh = plainRow({ amount: money(45) });
    return service.updateTransaction('lancamento-teste', HOUSEHOLD, { amount: 50 });
  }],
  ['edit: an expense into a transfer', 'TRANSACTION_TYPE_CHANGE_NOT_ALLOWED', 400, 'Cannot change transaction type between internal operations (TRANSFER/ALLOCATION) and income/expense (INCOME/EXPENSE)', () => service.updateTransaction('lancamento-teste', HOUSEHOLD, { type: 'TRANSFER' } as never)],

  // a batch
  ['batch: an account that is not there', 'TRANSACTION_BATCH_UNKNOWN_ACCOUNT', 400, 'One or more accounts not found', () => service.batchCreateTransactions({ householdId: HOUSEHOLD, transactions: [{ ...expense, accountId: ACCOUNT }] } as never)],

  // transfers between accounts
  ['transfer: the same account', 'TRANSFER_SAME_ACCOUNT', 400, 'Cannot transfer to the same account', () => service.createTransfer({ ...transfer, toAccountId: ACCOUNT })],
  ['transfer: two currencies', 'TRANSFER_CURRENCY_MISMATCH', 400, 'Cannot transfer between accounts with different currencies', () => {
    bothAccounts();
    state.currencies = { [ACCOUNT]: 'BRL', [OTHER_ACCOUNT]: 'USD' };
    return service.createTransfer(transfer);
  }],
  ['transfer: an income category', 'TRANSFER_INCOME_CATEGORY', 400, 'The category of a transfer must be an expense category', () => {
    bothAccounts();
    state.queryRows = [{ id: 'categoria-teste', type: 'INCOME' }];
    return service.createTransfer({ ...transfer, categoryName: CATEGORY });
  }],

  // the personal account of another member (403)
  ['account: the owner is not among the allowed ones', 'ACCOUNT_USE_NOT_ALLOWED', 403, 'You do not have permission to use this account', personalOfAnother({ userId: MEMBER, householdId: 'casa-do-membro-teste' }, 'casa-desconhecida-teste')],
  ['account: the owner does not share', 'ACCOUNT_OWNER_NOT_SHARING', 403, 'The account owner has not allowed others to use their personal accounts', personalOfAnother({ userId: 'terceiro-teste', householdId: 'casa-do-terceiro-teste' }, 'casa-do-terceiro-teste')],

  // transaction-splits.service.ts: marking a split as paid
  ['split paid: the split of another person', 'SPLIT_NOT_YOURS', 403, 'You can only update your own transaction split', () => {
    state.split = { id: 'divisao-teste', userId: MEMBER, transaction: { householdId: HOUSEHOLD, isSplit: true } };
    return updateTransactionSplit('divisao-teste', USER, { paid: true });
  }],
  ['split paid: a row that is not split', 'TRANSACTION_NOT_SPLIT', 400, 'Transaction is not a split transaction', () => {
    state.split = { id: 'divisao-teste', userId: USER, transaction: { householdId: HOUSEHOLD, isSplit: false } };
    return updateTransactionSplit('divisao-teste', USER, { paid: true });
  }],
];

describe('transaction refusals carry their own code (P49 ticket 04)', () => {
  it.each(cases)('%s: %s', async (_label, code, status, message, run, params) => {
    const error = await refusal(run);
    expect(error.code).toBe(code);
    expect(error.statusCode).toBe(status);
    expect(error.message).toBe(message);
    if (params) expect(error.params).toEqual(params);
    expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
  });
});
