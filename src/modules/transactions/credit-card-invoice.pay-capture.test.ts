import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountType } from '../../shared/enums/index.js';

// A captured notification confirmed as the payment of an invoice goes through payCreditCardInvoice: the payment carries
// a reference of the capture (unique per household: a retried confirm cannot write it twice). Invented data only.
const decimal = (value: number) => ({ toNumber: () => value });
const CARD = { id: '22222222-2222-4222-8222-222222222222', householdId: 'house-1', type: AccountType.CREDIT, isActive: true, closingDay: 10, dueDay: 25, balance: decimal(0) };
const SOURCE = { id: 'bank-1', householdId: 'house-1', type: AccountType.CHECKING, isActive: true, balance: decimal(1000) };
const byId: Record<string, unknown> = { [CARD.id]: CARD, [SOURCE.id]: SOURCE };

const created = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
const tx = vi.hoisted(() => ({}) as Record<string, unknown>);

vi.mock('../../shared/db/prisma.js', () => {
  const account = {
    findFirst: vi.fn(async (args: { where: { id: string } }) => byId[args.where.id] ?? null),
    findUnique: vi.fn(async (args: { where: { id: string } }) => byId[args.where.id] ?? null),
    update: vi.fn(async () => ({})),
  };
  const transaction = {
    findMany: vi.fn(async () => []),
    findFirst: vi.fn(async () => null),
    count: vi.fn(async () => 0),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      created.rows.push(args.data);
      return { id: 'pay-new', ...args.data, date: args.data.date ?? new Date() };
    }),
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  Object.assign(tx, { account, transaction, $queryRaw: async () => [] });
  return { prisma: { account, transaction, recurringTransaction: { findMany: async () => [] }, $transaction: async (cb: (t: unknown) => unknown) => cb(tx) } };
});
vi.mock('../../shared/services/balance.service.js', () => ({
  recalculateCreditCardLimit: vi.fn(),
  applyTransfer: vi.fn(),
  applyAllocation: vi.fn(),
  applyDeallocation: vi.fn(),
  updateBalanceForNormalTransaction: vi.fn(),
}));

const { payCreditCardInvoice } = await import('./credit-card-invoice.service.js');

const input = { householdId: 'house-1', accountId: CARD.id, sourceAccountId: SOURCE.id, amount: 321.09, month: '2026-12', paymentDate: new Date('2026-12-02T00:00:00.000Z') };

beforeEach(() => {
  created.rows = [];
});

describe('payCreditCardInvoice for a captured notification', () => {
  it('writes the capture reference on the payment, with the same link as "Pagar fatura"', async () => {
    const result = await payCreditCardInvoice(input, { sourceRef: 'notif:abc:p0' });
    expect(created.rows[0]).toMatchObject({ sourceRef: 'notif:abc:p0', invoicePaymentAccountId: CARD.id, invoicePaymentMonth: '2026-12' });
    expect(result.paymentTransaction.id).toBe('pay-new');
  });

  it('without options the payment is written as before (no reference)', async () => {
    await payCreditCardInvoice(input);
    expect(created.rows[0]).not.toHaveProperty('sourceRef');
  });
});
