import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ transaction: { findFirst: vi.fn() } }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('./transactions.service.js', () => ({
  calculateCreditCardInvoice: vi.fn(),
}));

import { buildCardDebt, getCardDebt, type CommitmentInput } from './credit-card-commitment.js';
import { calculateCreditCardInvoice } from './transactions.service.js';

// P27 L5: what is left to pay on a card, today's debt plus the parcels still to come. Invented data only.
const invoice = (month: string, postedCents: number, state: CommitmentInput['state'], installmentCents = 0): Pick<CommitmentInput, 'month' | 'state' | 'postedCents' | 'installmentCents'> => ({
  month,
  state,
  postedCents,
  installmentCents,
});

describe('buildCardDebt', () => {
  it('sums the whole statement of every unpaid invoice, the future parcels included', () => {
    const debt = buildCardDebt([invoice('2026-12', 100000, 'closed', 30000), invoice('2027-01', 60000, 'open', 30000), invoice('2027-02', 20000, 'open', 20000)]);
    expect(debt.cents).toBe(180000);
  });

  it('leaves a paid invoice out of the sum and of the count', () => {
    const debt = buildCardDebt([invoice('2026-12', 100000, 'paid', 30000), invoice('2027-01', 60000, 'open', 30000)]);
    expect(debt).toEqual({ cents: 60000, installmentInvoices: 1, lastMonth: '2027-01' });
  });

  it('counts the unpaid invoices that still hold a parcel, and names the last of them', () => {
    const debt = buildCardDebt([invoice('2026-12', 100000, 'closed', 30000), invoice('2027-01', 60000, 'open', 0), invoice('2027-02', 20000, 'open', 20000), invoice('2027-03', 5000, 'open', 0)]);
    expect(debt.installmentInvoices).toBe(2);
    expect(debt.lastMonth).toBe('2027-02');
  });

  it('is zero with nothing to walk, and has no last month without parcels', () => {
    expect(buildCardDebt([])).toEqual({ cents: 0, installmentInvoices: 0, lastMonth: null });
    expect(buildCardDebt([invoice('2026-12', 40000, 'open', 0)])).toEqual({ cents: 40000, installmentInvoices: 0, lastMonth: null });
  });
});

describe('getCardDebt', () => {
  // statement and parcel part of each month's invoice; a paid state per month
  let statements: Record<string, { total: number; installments: number; paid?: boolean; previousOpen?: number }>;
  beforeEach(() => {
    vi.clearAllMocks();
    statements = {};
    vi.mocked(calculateCreditCardInvoice).mockImplementation((async (_card: string, month: string, _hh: string, _page: unknown, options?: { today?: Date }) => {
      const s = statements[month] ?? { total: 0, installments: 0 };
      const closingDate = `${month}-03`;
      const today = (options?.today ?? new Date()).toISOString().slice(0, 10);
      return {
        data: {
          closingDate,
          dueDate: `${month}-10`,
          // the real lifecycle: open until the closing date, then closed, or paid
          state: today < closingDate ? 'open' : s.paid ? 'paid' : 'closed',
          statementTotal: s.total,
          remainingToPay: s.paid ? 0 : s.total,
          previousOpenAmount: s.previousOpen ?? 0,
          statementInstallments: s.installments,
          statementRecurrences: 0,
          statementInstallmentIds: s.installments > 0 ? ['i1'] : [],
          forecast: { total: 0 },
        },
      };
    }) as never);
  });

  it('walks from the current month to the last invoice that still has a parcel, adding the unpaid statements', async () => {
    // last parcel row: December, so the invoices go up to February
    db.transaction.findFirst.mockResolvedValue({ date: new Date('2026-12-02T00:00:00.000Z') });
    statements = { '2026-12': { total: 1000, installments: 300 }, '2027-01': { total: 600, installments: 300 }, '2027-02': { total: 200, installments: 200 } };
    const debt = await getCardDebt('card-1', 'hh-1', { today: new Date('2026-12-10T00:00:00.000Z') });
    expect(debt).toMatchObject({ cents: 180000, installmentInvoices: 3, lastMonth: '2027-02' });
  });

  it('leaves the invoice already paid out', async () => {
    db.transaction.findFirst.mockResolvedValue({ date: new Date('2026-12-02T00:00:00.000Z') });
    statements = { '2026-12': { total: 1000, installments: 300, paid: true }, '2027-01': { total: 600, installments: 300 } };
    const debt = await getCardDebt('card-1', 'hh-1', { today: new Date('2026-12-10T00:00:00.000Z') });
    expect(debt.cents).toBe(60000);
  });

  it('without a parcel still counts the current and the next invoice', async () => {
    db.transaction.findFirst.mockResolvedValue(null);
    statements = { '2026-12': { total: 400, installments: 0 }, '2027-01': { total: 150, installments: 0 }, '2027-02': { total: 999, installments: 0 } };
    const debt = await getCardDebt('card-1', 'hh-1', { today: new Date('2026-12-10T00:00:00.000Z') });
    expect(debt).toMatchObject({ cents: 55000, installmentInvoices: 0, lastMonth: null });
    expect(calculateCreditCardInvoice).toHaveBeenCalledTimes(3); // Dec and Jan, plus Nov (a closed invoice may be the one to pay)
  });

  // P36 L1: one definition of the card debt: what the card owes from before the current month counts, and the invoice
  // of the month comes apart
  it('adds what the card still owes from before the current month, and gives the invoice of the month apart', async () => {
    db.transaction.findFirst.mockResolvedValue(null);
    statements = { '2026-12': { total: 400, installments: 0, previousOpen: 250 }, '2027-01': { total: 150, installments: 0 } };
    const debt = await getCardDebt('card-1', 'hh-1', { today: new Date('2026-12-10T00:00:00.000Z') });
    expect(debt).toEqual({
      cents: 80000,
      installmentInvoices: 0,
      lastMonth: null,
      previousOpenCents: 25000,
      currentInvoiceMonth: '2026-12',
      currentInvoiceDueDate: '2026-12-10',
      currentInvoiceState: 'closed',
      currentInvoiceCents: 40000,
      currentInvoiceAmountCents: 40000,
    });
  });

  it('a paid invoice of the month owes nothing, and it is not the invoice to pay', async () => {
    db.transaction.findFirst.mockResolvedValue(null);
    statements = { '2026-12': { total: 400, installments: 0, paid: true }, '2027-01': { total: 150, installments: 0 } };
    const debt = await getCardDebt('card-1', 'hh-1', { today: new Date('2026-12-10T00:00:00.000Z') });
    expect(debt.cents).toBe(15000);
    // the invoice paid is not the one to pay: the open one of January is
    expect(debt).toMatchObject({ currentInvoiceMonth: '2027-01', currentInvoiceState: 'open', currentInvoiceCents: 15000, currentInvoiceAmountCents: 15000 });
  });
});
