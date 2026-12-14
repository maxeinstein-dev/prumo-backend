import { describe, expect, it, vi } from 'vitest';

import { checkCards, compareBills } from './open-finance.cards.js';
import { PluggyError, type PluggyBill, type PluggyClient } from './pluggy.client.js';

// Invented values only.
const bill = (dueDate: string, totalAmount: number, closingDate: string | null = null): PluggyBill => ({ id: `b-${dueDate}`, dueDate, closingDate, totalAmount });

/** Prumo invoices by month: the due day of each and its statement total (reais). */
const invoices: Record<string, { dueDate: string; statementTotal: number; state: string }> = {
  '2026-10': { dueDate: '2026-10-08', statementTotal: 98.7, state: 'paid' },
  '2026-11': { dueDate: '2026-11-08', statementTotal: 1212.56, state: 'paid' },
  '2026-12': { dueDate: '2026-12-08', statementTotal: 800, state: 'open' },
};
const loadInvoice = vi.fn(async (month: string) => invoices[month] ?? { dueDate: `${month}-08`, statementTotal: 0, state: 'open' });

describe('compareBills', () => {
  it('matches each bank bill with the Prumo invoice of the same due day (its month or the one before) and compares the totals', async () => {
    const lines = await compareBills([bill('2026-11-08', 1234.56), bill('2026-10-09', 98.7)], loadInvoice);
    expect(lines).toEqual([
      { dueDate: '2026-11-08', month: '2026-11', bankCents: 123456, prumoCents: 121256, diffCents: 2200, state: 'paid' },
      { dueDate: '2026-10-09', month: '2026-10', bankCents: 9870, prumoCents: 9870, diffCents: 0, state: 'paid' },
    ]);
  });

  it('only the last 4 bills, newest first; a bill with no Prumo invoice near its due day says so', async () => {
    const many = ['2026-07-08', '2026-08-08', '2026-09-08', '2026-10-08', '2026-11-08'].map((d) => bill(d, 10));
    const lines = await compareBills(many, async () => ({ dueDate: '2030-01-01', statementTotal: 0, state: 'open' }));
    expect(lines.map((l) => l.dueDate)).toEqual(['2026-11-08', '2026-10-08', '2026-09-08', '2026-08-08']);
    expect(lines[0]).toMatchObject({ month: null, prumoCents: null, diffCents: null });
  });
});

describe('checkCards', () => {
  const db = {
    openFinanceLink: {
      findMany: async () => [
        { pluggyItemId: 'item-n', pluggyAccountId: 'pc', accountId: 'acc-card' },
        { pluggyItemId: 'item-n', pluggyAccountId: 'pb', accountId: 'acc-bank' },
      ],
    },
    account: { findMany: async () => [{ id: 'acc-card', name: 'Cartão Exemplo', type: 'CREDIT', totalBalance: '1500.00', creditLimit: '5000.00' }] },
    transaction: { findMany: async () => [] },
    installmentIgnore: { findMany: async () => [] },
  };
  const client = (status = 'UPDATED'): PluggyClient =>
    ({
      getItem: async (id: string) => ({ id, status, executionStatus: status === 'UPDATED' ? 'SUCCESS' : 'USER_AUTHORIZATION_EXPIRED', consentExpiresAt: null, connectorName: null }),
      listCards: async () => [{ id: 'pc', balance: 2400.5, closeDate: '2026-12-01', dueDate: '2026-12-08', creditLimit: 5000, availableCreditLimit: 2599.5, minimumPayment: null }],
      listBills: async () => [bill('2026-11-08', 1234.56)],
      listTransactions: async () => [],
    }) as unknown as PluggyClient;

  it('for each link to a card: the bank balance and limit beside Prumo, and the bills compared', async () => {
    const result = await checkCards({ householdId: 'hh', db: db as never, client: client(), loadInvoice: async (_acc, month) => loadInvoice(month) });
    expect(result).toEqual([
      {
        prumoAccountId: 'acc-card',
        accountName: 'Cartão Exemplo',
        blocked: null,
        card: { bankBalanceCents: 240050, prumoBalanceCents: 150000, bankLimitCents: 500000, bankAvailableCents: 259950, prumoLimitCents: 500000, closeDate: '2026-12-01', dueDate: '2026-12-08' },
        bills: [{ dueDate: '2026-11-08', month: '2026-11', bankCents: 123456, prumoCents: 121256, diffCents: 2200, state: 'paid' }],
        installments: { matched: 0, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] },
      },
    ]);
  });

  it('the installments of the card are checked against the bank, from the last closed invoice (the one before the open one) on', async () => {
    const calls: Array<{ accountId: string; range: { from: string; to: string } }> = [];
    const findMany = vi.fn(async () => [
      { id: 'p-1', description: 'Loja Inventada', date: new Date('2027-01-01T00:00:00Z'), amount: '50.00', installmentNumber: 2, totalInstallments: 3 },
      { id: 'p-2', description: 'Loja Inventada', date: new Date('2027-02-01T00:00:00Z'), amount: '50.00', installmentNumber: 3, totalInstallments: 3 },
    ]);
    const withTx = {
      ...db,
      account: { findMany: async () => [{ id: 'acc-card', name: 'Cartão Exemplo', type: 'CREDIT', totalBalance: '0', creditLimit: '0', closingDay: 2, dueDay: 9 }] },
      transaction: { findMany },
    };
    const bankClient = {
      ...client(),
      listTransactions: async (accountId: string, range: { from: string; to: string }) => {
        calls.push({ accountId, range });
        return [
          { id: 'b-1', accountId, date: '2026-12-20', description: 'LOJA INVENTADA', amount: 50, type: 'DEBIT', status: 'PENDING', installment: { number: 2, total: 3, billMonth: '2027-01' } },
          { id: 'b-2', accountId, date: '2026-12-20', description: 'PAGAMENTO', amount: -50, type: 'CREDIT', status: 'POSTED', installment: { number: 3, total: 3, billMonth: '2027-02' } },
          { id: 'b-3', accountId, date: '2026-12-20', description: 'UMA VEZ', amount: 80, type: 'DEBIT', status: 'POSTED' },
        ];
      },
    } as unknown as PluggyClient;

    const [check] = await checkCards({ householdId: 'hh', db: withTx as never, client: bankClient, loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-10' });
    expect(calls).toEqual([{ accountId: 'pc', range: { from: '2026-10-02', to: '2027-12-01' } }]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          householdId: 'hh',
          accountId: 'acc-card',
          type: 'EXPENSE',
          totalInstallments: { gt: 1 },
          installmentNumber: { not: null },
          date: { gte: new Date('2026-11-02T00:00:00.000Z'), lte: new Date('2027-12-01T00:00:00.000Z') },
        }),
      }),
    );
    expect(check).toMatchObject({
      installments: {
        matched: 1,
        waiting: 0,
        divergences: [{ kind: 'ONLY_PRUMO', number: 3, total: 3, amountCents: 5000, prumoMonth: '2027-02', bankMonth: null, transactionId: 'p-2' }],
      },
    });
  });

  it('the refunds of the bank (CREDIT lines) cancel the leftover installments, and a recent notification purchase waits for the bank', async () => {
    const withTx = {
      ...db,
      account: { findMany: async () => [{ id: 'acc-card', name: 'Cartão Exemplo', type: 'CREDIT', totalBalance: '0', creditLimit: '0', closingDay: 2, dueDay: 9 }] },
      transaction: {
        findMany: async (args: { where: { type: string } }) => args.where.type === 'INCOME' ? [] : [
          { id: 'p-n', description: 'Loja Recente', date: new Date('2026-12-13T00:00:00Z'), amount: '44.00', installmentNumber: 1, totalInstallments: 3, sourceRef: 'notif:abc', createdAt: new Date('2026-12-14T12:55:00Z') },
          { id: 'p-s', description: 'Loja Antiga', date: new Date('2026-12-13T00:00:00Z'), amount: '70.00', installmentNumber: 1, totalInstallments: 3, sourceRef: 'maxfin:2026-12:credit:3', createdAt: new Date('2026-12-14T12:55:00Z') },
        ],
      },
    };
    const bankClient = {
      ...client(),
      listTransactions: async (accountId: string) => [
        { id: 'b-1', accountId, date: '2026-11-09', description: 'LOJA ESTORNADA', amount: 90, type: 'DEBIT', status: 'PENDING', installment: { number: 2, total: 2, billMonth: '2026-12' } },
        { id: 'b-2', accountId, date: '2026-10-22', description: 'Estorno de LOJA ESTORNADA', amount: 90, type: 'CREDIT', status: 'POSTED' },
      ],
    } as unknown as PluggyClient;
    const [check] = await checkCards({ householdId: 'hh', db: withTx as never, client: bankClient, loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-14' });
    expect(check).toMatchObject({
      installments: { matched: 0, awaitingBank: 1, refunded: 1, divergences: [{ kind: 'ONLY_PRUMO', description: 'Loja Antiga' }] },
    });
  });

  it('each installment check read from the bank is handed to `record` (the log of differences)', async () => {
    const record = vi.fn(async () => {});
    await checkCards({ householdId: 'hh', db: db as never, client: client(), loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-10', record });
    expect(record).toHaveBeenCalledWith('acc-card', { matched: 0, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] });
    const failing = { ...client(), listTransactions: async () => { throw new PluggyError('http', 502); } } as unknown as PluggyClient;
    record.mockClear();
    await checkCards({ householdId: 'hh', db: db as never, client: failing, loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-10', record });
    expect(record).not.toHaveBeenCalled(); // nothing was read: nothing to record
  });

  it('a failure while recording does not break the check', async () => {
    const record = vi.fn(async () => { throw new Error('database down'); });
    const result = await checkCards({ householdId: 'hh', db: db as never, client: client(), loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-10', record });
    expect(result).toHaveLength(1);
  });

  it('when the bank transactions cannot be read, the bills still come and the installments say so', async () => {
    const failing = { ...client(), listTransactions: async () => { throw new PluggyError('http', 502); } } as unknown as PluggyClient;
    const [check] = await checkCards({ householdId: 'hh', db: db as never, client: failing, loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-10' });
    expect(check).toMatchObject({ bills: [{ dueDate: '2026-11-08' }], installments: null });
  });

  it('a bug while reading the installments is not hidden as "could not read"', async () => {
    const broken = { ...client(), listTransactions: async () => { throw new TypeError('bug'); } } as unknown as PluggyClient;
    await expect(checkCards({ householdId: 'hh', db: db as never, client: broken, loadInvoice: async (_a, m) => loadInvoice(m), today: '2026-12-10' })).rejects.toThrow('bug');
  });

  it('an expired authorization is reported, not read', async () => {
    const result = await checkCards({ householdId: 'hh', db: db as never, client: client('LOGIN_ERROR'), loadInvoice: async () => { throw new Error('no'); } });
    expect(result).toEqual([{ prumoAccountId: 'acc-card', accountName: 'Cartão Exemplo', blocked: 'A autorização deste banco venceu: reconecte no Meu Pluggy.' }]);
  });

  it('an expired authorization is reported in the language of the account asking (fase 5 do inglês)', async () => {
    const result = await checkCards({ householdId: 'hh', db: db as never, client: client('LOGIN_ERROR'), loadInvoice: async () => { throw new Error('no'); }, locale: 'en-US' });
    expect(result).toEqual([{ prumoAccountId: 'acc-card', accountName: 'Cartão Exemplo', blocked: "This bank's authorization expired: reconnect it in Meu Pluggy." }]);
  });
});


describe('checkCards: refunds outside the old window, refunds Prumo has, ignored series (14/12/2026)', () => {
  const link = { findMany: async () => [{ pluggyItemId: 'item-n', pluggyAccountId: 'pc', accountId: 'acc-card' }] };
  const account = { findMany: async () => [{ id: 'acc-card', name: 'Cartão Exemplo', type: 'CREDIT', totalBalance: '0', creditLimit: '0', closingDay: 2, dueDay: 9 }] };
  const base = (over: Record<string, unknown> = {}) => ({
    openFinanceLink: link,
    account,
    transaction: { findMany: async () => [] },
    installmentIgnore: { findMany: async () => [] },
    ...over,
  });
  // Series of 6 at the bank: this is installment 3, due 2026-12, so installment 1 was bought around September.
  const leftover = { id: 'b-1', accountId: 'pc', date: '2026-12-01', description: 'LOJA TESTE', amount: 90, type: 'DEBIT', status: 'POSTED', installment: { number: 3, total: 6, billMonth: '2026-12' } };
  const oldRefund = { id: 'b-2', accountId: 'pc', date: '2026-09-10', description: 'Estorno de LOJA TESTE', amount: 90, type: 'CREDIT', status: 'POSTED' };
  const clientWith = (listTransactions: (id: string, q: { from: string; to: string }) => Promise<unknown[]>) =>
    ({
      getItem: async (id: string) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null }),
      listCards: async () => [],
      listBills: async () => [],
      listTransactions,
    }) as unknown as PluggyClient;
  const run = (db: unknown, client: PluggyClient) =>
    checkCards({ householdId: 'hh', db: db as never, client, loadInvoice: async () => ({ dueDate: '2026-12-09', statementTotal: 0, state: 'open' }), today: '2026-12-14' });

  it('a refund older than the usual window is found: the window goes back to the purchase of the series', async () => {
    const calls: Array<{ from: string; to: string }> = [];
    const client = clientWith(async (_id, q) => {
      calls.push(q);
      return q.from <= '2026-09-10' ? [leftover, oldRefund] : [leftover];
    });
    const [check] = await run(base(), client);
    expect(check).toMatchObject({ installments: { refunded: 1, divergences: [] } });
    expect(calls.length).toBe(2);
    expect(calls[1].from <= '2026-09-01').toBe(true);
  });

  it('control: with no refund anywhere the series stays a divergence, and the bank is asked only for the older credits once', async () => {
    const calls: Array<{ from: string; to: string }> = [];
    const client = clientWith(async (_id, q) => {
      calls.push(q);
      return [leftover];
    });
    const [check] = await run(base(), client);
    expect(check).toMatchObject({ installments: { refunded: 0, divergences: [{ kind: 'ONLY_BANK' }] } });
    expect(calls.length).toBe(2);
  });

  it('control: when nothing is only at the bank the older window is not asked for', async () => {
    const calls: unknown[] = [];
    const [check] = await run(base(), clientWith(async (...args) => { calls.push(args); return []; }));
    expect(check).toMatchObject({ installments: { divergences: [] } });
    expect(calls.length).toBe(1);
  });

  it('a refund Prumo has on the card (isRefund) cancels the series even when the bank does not list the refund', async () => {
    const db = base({
      transaction: {
        findMany: async (args: { where: { type: string; isRefund?: boolean } }) =>
          args.where.type === 'INCOME' && args.where.isRefund ? [{ id: 'p-r', description: 'Loja Teste', date: new Date('2026-09-10T00:00:00Z'), amount: '90.00' }] : [],
      },
    });
    const [check] = await run(db, clientWith(async () => [leftover]));
    expect(check).toMatchObject({ installments: { refunded: 1, divergences: [] } });
  });

  it('a series the user ignored leaves the divergences; with another amount at the bank it comes back', async () => {
    const ignored = base({ installmentIgnore: { findMany: async () => [{ description: 'loja teste', total: 6, amountCents: 9000 }] } });
    const [gone] = await run(ignored, clientWith(async () => [leftover]));
    expect(gone).toMatchObject({ installments: { divergences: [] } });
    const [back] = await run(ignored, clientWith(async () => [{ ...leftover, amount: 95 }]));
    expect(back).toMatchObject({ installments: { divergences: [{ kind: 'ONLY_BANK', amountCents: 9500 }] } });
  });
});
