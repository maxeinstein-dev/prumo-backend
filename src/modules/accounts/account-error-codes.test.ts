import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';

/**
 * P49 ticket 10: every refusal of accounts and balances (create and edit an account, transfer, the balance service,
 * the market value of an investment account) carries its own code, with the same English sentence and the same status
 * as before. Money that the sentence is about goes in `params` as a number. No database: the rows are fakes held in a
 * map, matched by the few `where` shapes these files use. Invented data only.
 */
type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({ accounts: new Map<string, Row>(), member: null as Row | null }));

vi.mock('../../shared/db/prisma.js', () => {
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, want]) => {
      if (key === 'id' && want && typeof want === 'object' && 'in' in want) return (want as { in: string[] }).in.includes(row.id as string);
      if (want && typeof want === 'object' && 'not' in want) return row[key] !== (want as { not: unknown }).not;
      return row[key] === want;
    });
  const all = () => [...state.accounts.values()];
  const db = {
    $queryRaw: async () => [],
    account: {
      findUnique: async ({ where }: { where: Row }) => all().find((row) => matches(row, where)) ?? null,
      findFirst: async ({ where }: { where: Row }) => all().find((row) => matches(row, where)) ?? null,
      findMany: async ({ where }: { where: Row }) => all().filter((row) => matches(row, where)),
      update: async () => ({}),
      create: async () => ({}),
    },
    householdMember: { findFirst: async () => state.member },
    transaction: { findMany: async () => [], create: async () => ({ id: 't' }) },
  };
  return { prisma: { ...db, $transaction: async (run: (tx: typeof db) => unknown) => run(db) } };
});
vi.mock('../../shared/db/lock-accounts.js', () => ({ lockAccountsInOrder: vi.fn() }));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'usuario-teste' })),
}));

const balance = await import('../../shared/services/balance.service.js');
const { createAccount, updateAccount, transferBetweenAccounts } = await import('./accounts.service.js');
const { saveValuation } = await import('./account-valuations.js');
const { loadPurchaseSimulation } = await import('../dashboard/purchase-simulation.loader.js');
const { accountRoutes } = await import('./accounts.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HOUSEHOLD = 'casa-teste';
const BANK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CARD = '33333333-3333-4333-8333-333333333333';
const dec = (n: number) => new Prisma.Decimal(n);

/** A bank account with 30 available and 4 set aside (total 34), unless a case changes it. */
const bank = (id: string, patch: Row = {}): Row => ({
  id, householdId: HOUSEHOLD, name: 'Conta Teste', type: 'CHECKING', currency: 'BRL', isActive: true, color: null,
  balance: dec(34), totalBalance: dec(34), availableBalance: dec(30), allocatedBalance: dec(4), totalLimit: null, ...patch,
});
const put = (...rows: Row[]) => {
  state.accounts.clear();
  for (const row of rows) state.accounts.set(row.id as string, row);
};

beforeEach(() => {
  put(bank(BANK), bank(OTHER, { name: 'Outra Conta Teste' }), bank(CARD, { type: 'CREDIT', name: 'Cartao Teste', totalLimit: dec(500) }));
  state.member = { id: 'membro-teste' };
});

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

const db = async () => (await import('../../shared/db/prisma.js')).prisma as never;

type Case = [label: string, code: string, status: number, message: string, run: () => unknown, params?: Record<string, number>];

const cases: Case[] = [
  // balance.service.ts: the invariants of an account balance
  ['invariants: negative available', 'ACCOUNT_BALANCE_INCONSISTENT', 400, `Available balance cannot be negative for account ${BANK}`, () => {
    put(bank(BANK, { availableBalance: dec(-1) }));
    return balance.validateBalanceInvariants(BANK);
  }],
  ['invariants: set aside above the total', 'ACCOUNT_BALANCE_INCONSISTENT', 400, `Allocated balance cannot exceed total balance for account ${BANK}`, () => {
    put(bank(BANK, { allocatedBalance: dec(40) }));
    return balance.validateBalanceInvariants(BANK);
  }],
  ['invariants: total is not available + set aside', 'ACCOUNT_BALANCE_INCONSISTENT', 400, `Balance inconsistency detected for account ${BANK}: total=50, available=30, allocated=4`, () => {
    put(bank(BANK, { totalBalance: dec(50) }));
    return balance.validateBalanceInvariants(BANK);
  }],
  // balance.service.ts: moving balances
  ['update balances: a missing account', 'ACCOUNT_UNAVAILABLE', 400, 'Account conta-sumida not found', async () =>
    balance.updateAccountBalances(await db(), [{ accountId: 'conta-sumida', availableBalanceChange: -1 }])],
  ['update balances: not enough available', 'ACCOUNT_INSUFFICIENT_BALANCE', 400, `Insufficient available balance in account ${BANK}`, async () =>
    balance.updateAccountBalances(await db(), [{ accountId: BANK, availableBalanceChange: -50 }]), { available: 30 }],
  ['update balances: not enough set aside', 'ACCOUNT_INSUFFICIENT_ALLOCATED', 400, `Allocated balance cannot be negative for account ${BANK}`, async () =>
    balance.updateAccountBalances(await db(), [{ accountId: BANK, allocatedBalanceChange: -10 }]), { allocated: 4 }],
  ['normal transaction: a missing account', 'ACCOUNT_UNAVAILABLE', 400, 'Account conta-sumida not found', async () =>
    balance.updateBalanceForNormalTransaction(await db(), 'conta-sumida', -1)],
  ['apply transfer: the same account', 'TRANSFER_SAME_ACCOUNT', 400, 'Cannot transfer to the same account', async () =>
    balance.applyTransfer(await db(), BANK, BANK, 10)],
  ['apply transfer: source gone', 'ACCOUNT_SOURCE_UNAVAILABLE', 400, 'Source account not found or inactive', async () => {
    put(bank(BANK, { isActive: false }), bank(OTHER));
    return balance.applyTransfer(await db(), BANK, OTHER, 10);
  }],
  ['apply transfer: destination gone', 'ACCOUNT_DESTINATION_UNAVAILABLE', 400, 'Destination account not found or inactive', async () => {
    put(bank(BANK), bank(OTHER, { isActive: false }));
    return balance.applyTransfer(await db(), BANK, OTHER, 10);
  }],
  ['apply transfer: not enough available', 'ACCOUNT_INSUFFICIENT_BALANCE', 400, 'Insufficient available balance', async () =>
    balance.applyTransfer(await db(), BANK, OTHER, 50), { available: 30 }],
  ['deallocation: source gone', 'ACCOUNT_SOURCE_UNAVAILABLE', 400, 'Source account not found or inactive', async () =>
    balance.applyDeallocation(await db(), 'conta-sumida', CARD, 1)],
  ['deallocation: not enough set aside', 'ACCOUNT_INSUFFICIENT_ALLOCATED', 400, 'Insufficient allocated balance for deallocation', async () =>
    balance.applyDeallocation(await db(), BANK, CARD, 10), { allocated: 4 }],
  ['deallocation: card gone', 'ACCOUNT_CARD_UNAVAILABLE', 400, 'Credit card not found or inactive', async () =>
    balance.applyDeallocation(await db(), BANK, 'cartao-sumido', 1)],
  ['card limit: not a card', 'ACCOUNT_NOT_CREDIT_CARD', 400, 'Account is not a credit card', async () =>
    balance.recalculateCreditCardLimit(await db(), BANK)],

  // accounts.service.ts: creating and editing an account
  ['create: no household', 'ACCOUNT_HOUSEHOLD_REQUIRED', 400, 'householdId is required', () =>
    createAccount({ name: 'Conta Nova', type: 'CHECKING', balance: 0 } as never)],
  ['create: card linked to a card', 'ACCOUNT_LINK_NOT_BANK', 400, 'Linked account must be a bank account (not a credit card)', () =>
    createAccount({ householdId: HOUSEHOLD, name: 'Cartao Novo', type: 'CREDIT', balance: 0, linkedAccountId: CARD, color: '#123456' } as never)],
  ['edit: card linked to a card', 'ACCOUNT_LINK_NOT_BANK', 400, 'Linked account must be a bank account (not a credit card)', () =>
    updateAccount(CARD, HOUSEHOLD, { linkedAccountId: CARD, color: '#123456' } as never)],
  ['edit: an owner on a bank account', 'ACCOUNT_OWNER_ONLY_INVESTMENT', 400, 'Only an investment account has an investment owner', () =>
    updateAccount(BANK, HOUSEHOLD, { investmentOwnerUserId: 'usuario-teste' } as never)],
  ['edit: an owner outside the household', 'ACCOUNT_OWNER_NOT_MEMBER', 400, 'The investment owner must be a member of the household', () => {
    put(bank(BANK, { type: 'INVESTMENT' }));
    state.member = null;
    return updateAccount(BANK, HOUSEHOLD, { investmentOwnerUserId: 'usuario-de-fora' } as never);
  }],
  // accounts.service.ts: transferring between accounts
  ['transfer: the same account', 'TRANSFER_SAME_ACCOUNT', 400, 'Cannot transfer to the same account', () =>
    transferBetweenAccounts(HOUSEHOLD, { fromAccountId: BANK, toAccountId: BANK, amount: 10 } as never)],
  ['transfer: different currencies', 'TRANSFER_CURRENCY_MISMATCH', 400, 'Cannot transfer between accounts with different currencies', () => {
    put(bank(BANK), bank(OTHER, { currency: 'USD' }));
    return transferBetweenAccounts(HOUSEHOLD, { fromAccountId: BANK, toAccountId: OTHER, amount: 10 } as never);
  }],
  ['transfer: not enough available', 'ACCOUNT_INSUFFICIENT_BALANCE', 400, 'Insufficient available balance', () =>
    transferBetweenAccounts(HOUSEHOLD, { fromAccountId: BANK, toAccountId: OTHER, amount: 50 } as never), { available: 30 }],

  // account-valuations.ts: the market value of an investment account
  ['market value: not an investment account', 'ACCOUNT_VALUATION_ONLY_INVESTMENT', 400, 'Only an investment account has a market value', () =>
    saveValuation(BANK, HOUSEHOLD, { date: '2026-09-30', amount: 100 })],
];

describe('P49 10: the refusals of accounts and balances carry their own code, with the same sentence and status', () => {
  it.each(cases)('%s -> %s', async (_label, code, status, message, run, params) => {
    const error = await refusal(run);
    expect(error).toMatchObject({ code, statusCode: status, message });
    expect(error.params).toEqual(params);
    expect((ERROR_CODES as Record<string, { status: number }>)[code]?.status, `${code} in the catalog`).toBe(status);
  });

  it('a purchase simulation on a missing account says "Account not found" once (the doubled sentence is gone)', async () => {
    const error = await refusal(() => loadPurchaseSimulation({ householdId: HOUSEHOLD, accountId: 'conta-sumida', totalAmount: 10, installments: 1 } as never));
    expect(error).toMatchObject({ code: 'ACCOUNT_NOT_FOUND', statusCode: 404, message: 'Account not found' });
  });
});

describe('P49 10: the account routes answer the code, the same sentence and status, and the params', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await app.register(accountRoutes, { prefix: '/accounts' });
    await app.ready();
  });
  afterAll(() => app.close());

  const transfer = (payload: Row) => app.inject({ method: 'POST', url: '/accounts/transfer', payload });

  it('POST /accounts/transfer to the same account: 400 TRANSFER_SAME_ACCOUNT', async () => {
    const res = await transfer({ fromAccountId: BANK, toAccountId: BANK, amount: 10 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ success: false, error: { code: 'TRANSFER_SAME_ACCOUNT', message: 'Cannot transfer to the same account' } });
  });

  it('POST /accounts/transfer above the available balance: 400 ACCOUNT_INSUFFICIENT_BALANCE with params.available', async () => {
    const res = await transfer({ fromAccountId: BANK, toAccountId: OTHER, amount: 50 });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      success: false,
      error: { code: 'ACCOUNT_INSUFFICIENT_BALANCE', message: 'Insufficient available balance', params: { available: 30 } },
    });
  });

  it('GET /accounts/available with no household: 400 ACCOUNT_HOUSEHOLD_REQUIRED', async () => {
    const res = await app.inject({ method: 'GET', url: '/accounts/available' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({ code: 'ACCOUNT_HOUSEHOLD_REQUIRED', message: 'householdId is required' });
  });
});
