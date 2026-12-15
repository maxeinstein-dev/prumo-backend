import { beforeEach, describe, expect, it, vi } from 'vitest';

// Invented data only. P47 #02: the commitment of a card also answers the invoices before the current one (`past`),
// with their closed value, so the Cartões chart compares the current invoice with the last ones.
const db = vi.hoisted(() => ({
  transaction: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
  recurringTransaction: { findMany: vi.fn(async () => []) },
  category: { findMany: vi.fn(async () => []) },
  employment: { findMany: vi.fn(async () => []) },
  person: { findFirst: vi.fn() },
}));
const invoices = vi.hoisted(() => new Map<string, { state: string; total: number }>());

vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../../shared/utils/sao-paulo-today.js', () => ({ saoPauloTodayDate: () => new Date(Date.UTC(2026, 10, 13)) }));
vi.mock('./transactions.service.js', async (orig) => ({
  ...(await orig<object>()),
  calculateCreditCardInvoice: vi.fn(async (_account: string, month: string) => {
    const inv = invoices.get(month) ?? { state: 'open', total: 0 };
    return {
      data: {
        closingDate: `${month}-02`,
        dueDate: `${month}-09`,
        state: inv.state,
        statementTotal: inv.total,
        statementInstallments: 0,
        statementInstallmentIds: [],
        statementRecurrences: 0,
        forecast: { total: 0 },
      },
    };
  }),
}));

const { getCreditCardCommitment } = await import('./credit-card-commitment.js');
const { creditCardCommitmentQuerySchema } = await import('./credit-card-commitment.schema.js');

const HH = '00000000-0000-4000-8000-0000000000f0';
const CARD = '00000000-0000-4000-8000-0000000000c1';

beforeEach(() => {
  vi.clearAllMocks();
  invoices.clear();
  invoices.set('2026-09', { state: 'paid', total: 512.3 });
  invoices.set('2026-10', { state: 'paid', total: 704.1 });
  invoices.set('2026-11', { state: 'open', total: 380 });
  invoices.set('2026-12', { state: 'open', total: 120 });
});

describe('commitment: the invoices before the current one (P47 #02)', () => {
  it('past=2 answers the two invoices before, oldest first, with their closed value and marked as past', async () => {
    const result = await getCreditCardCommitment(CARD, HH, { months: 2, past: 2 });
    expect(result.past).toEqual([
      { month: '2026-09', closingDate: '2026-09-02', dueDate: '2026-09-09', state: 'paid', total: 512.3, past: true },
      { month: '2026-10', closingDate: '2026-10-02', dueDate: '2026-10-09', state: 'paid', total: 704.1, past: true },
    ]);
    // The current and the next invoices stay as they were
    expect(result.months.map((m) => m.month)).toEqual(['2026-11', '2026-12']);
    expect(result.totals.posted).toBe(500);
  });

  it('without past (or past=0) the answer is the one of before: no `past` field at all', async () => {
    const plain = await getCreditCardCommitment(CARD, HH, { months: 2 });
    const zero = await getCreditCardCommitment(CARD, HH, { months: 2, past: 0 });
    expect('past' in plain).toBe(false);
    expect(zero).toEqual(plain);
  });

  it('a card with no invoice before answers fewer past invoices, without an error', async () => {
    invoices.delete('2026-09');
    const result = await getCreditCardCommitment(CARD, HH, { months: 1, past: 3 });
    expect(result.past?.map((p) => p.month)).toEqual(['2026-10']);
  });

  it('past outside 0 to 6, or not a whole number, is refused by the validation', () => {
    expect(creditCardCommitmentQuerySchema.parse({ past: '2' }).past).toBe(2);
    for (const bad of ['7', '-1', '1.5', 'dois']) {
      expect(() => creditCardCommitmentQuerySchema.parse({ past: bad }), bad).toThrow();
    }
  });
});
