import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P34 L2: "atrasado" in the projection is decided against the Sao Paulo day. Between 21:00 and 24:00 in Sao Paulo the UTC
 * day is already the next one, so a bill due today used to come out overdue. Invented data only.
 */
const db = vi.hoisted(() => ({
  account: { findMany: vi.fn() },
  transaction: { findMany: vi.fn() },
  recurringTransaction: { findMany: vi.fn() },
  category: { findMany: vi.fn() },
  employment: { findMany: vi.fn() },
  savingsGoal: { findMany: vi.fn().mockResolvedValue([]) },
  savingsGoalContribution: { findMany: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../transactions/transactions.service.js', () => ({
  calculateCreditCardInvoice: vi.fn(),
  // The real helper: the UTC calendar day of the given instant
  utcToday: (now: Date = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
}));

import { loadCashFlow } from './cash-flow.loader.js';

const HH = '00000000-0000-4000-8000-0000000000f0';
const CHK = '00000000-0000-4000-8000-000000000001';
const utc = (day: string) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));
const dec = (n: number) => ({ toNumber: () => n });

const checking = {
  id: CHK,
  householdId: HH,
  name: 'Checking',
  type: 'CHECKING',
  balance: dec(1000),
  currency: 'BRL',
  isActive: true,
  linkedAccountId: null,
};

const pendingRent = (id: string, day: string) => ({
  id,
  accountId: CHK,
  type: 'EXPENSE',
  amount: dec(100),
  description: 'Rent',
  categoryName: 'HOUSING',
  date: utc(day),
  attachmentUrl: null,
  paid: false,
  recurringTransactionId: null,
  createdAt: utc('2026-11-01'),
  invoicePaymentForId: null,
  creditCardInvoiceMonth: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.account.findMany.mockResolvedValue([checking]);
  db.recurringTransaction.findMany.mockResolvedValue([]);
  db.category.findMany.mockResolvedValue([]);
  db.employment.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('loadCashFlow without a given "today": the Sao Paulo day decides "atrasado" (P34 L2)', () => {
  // 2026-12-09 01:30 UTC is 2026-12-08 22:30 in Sao Paulo
  const SAO_PAULO_22H30 = new Date('2026-12-09T01:30:00.000Z');

  it('a bill due today (Sao Paulo) is not overdue at 22:30 in Sao Paulo', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(SAO_PAULO_22H30);
    db.transaction.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.paid === false ? [pendingRent('hoje', '2026-12-08')] : []);

    const out = await loadCashFlow({ householdId: HH, days: 30 });

    expect(out.days[0]!.date).toBe('2026-12-08');
    expect(out.days[0]!.events[0]).toMatchObject({ sourceId: 'hoje', overdue: false });
  });

  it('a bill due yesterday (Sao Paulo) is overdue at 22:30 in Sao Paulo', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(SAO_PAULO_22H30);
    db.transaction.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      args.where.paid === false ? [pendingRent('ontem', '2026-12-07')] : []);

    const out = await loadCashFlow({ householdId: HH, days: 30 });

    expect(out.days[0]!.events[0]).toMatchObject({ sourceId: 'ontem', overdue: true, originalDate: '2026-12-07' });
  });
});
