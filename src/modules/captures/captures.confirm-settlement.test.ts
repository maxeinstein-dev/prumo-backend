import { beforeEach, describe, expect, it, vi } from 'vitest';

// A capture confirmed as a settlement ("É um acerto com"): the transaction, the settlement linked to it and the claim of
// the capture are written together. An expense is money I paid the person; an income, money the person paid me.

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  capture: null as Row | null,
  shares: [] as Row[],
  transactions: [] as Row[],
  people: [] as Row[],
  settlements: [] as Row[],
}));

vi.mock('../../shared/db/prisma.js', () => {
  const prisma = {
    capturedNotification: {
      findFirst: vi.fn(async () => (state.capture ? { ...state.capture } : null)),
      updateMany: vi.fn(async ({ data }: { data: Row }) => {
        if (state.capture?.status !== 'PENDING') return { count: 0 };
        Object.assign(state.capture, data);
        return { count: 1 };
      }),
    },
    person: {
      findMany: vi.fn(async ({ where }: { where: { householdId: string; id: { in: string[] } } }) =>
        state.people.filter((p) => p.householdId === where.householdId && where.id.in.includes(p.id as string))),
    },
    settlement: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        state.settlements.push(data);
        return { id: 'set-1', ...data };
      }),
    },
    transactionShare: {
      createMany: vi.fn(async ({ data }: { data: Row[] }) => {
        state.shares.push(...data);
        return { count: data.length };
      }),
    },
  };
  return { prisma };
});

vi.mock('../transactions/transactions.service.js', async () => {
  const { prisma } = await import('../../shared/db/prisma.js');
  return {
    // Stand-in: the hook runs inside the "transaction"; a failing hook rolls everything back.
    createTransaction: vi.fn(async (input: Row, _userId: string, hooks?: { inTransaction?: (tx: unknown, created: { id: string }) => Promise<void> }) => {
      const row = { id: 'tx-new', ...input };
      const saved = { capture: { ...state.capture }, shares: [...state.shares], settlements: [...state.settlements] };
      try {
        await hooks?.inTransaction?.(prisma, row);
      } catch (error) {
        state.capture = saved.capture;
        state.shares = saved.shares;
        state.settlements = saved.settlements;
        throw error;
      }
      state.transactions.push(row);
      return row;
    }),
    getTransactionWithHousehold: vi.fn(),
  };
});

const { confirmCapture } = await import('./captures.service.js');
const { confirmCaptureSchema } = await import('./captures.schema.js');
const { createTransaction } = await import('../transactions/transactions.service.js');

// Invented data only.
const HH = 'hh-1';
const ANA = '33333333-3333-4333-8333-333333333333';
const GONE = '44444444-4444-4444-8444-444444444444';
const SELF = '66666666-6666-4666-8666-666666666666';
const HERS = '77777777-7777-4777-8777-777777777777';
const ACC = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.clearAllMocks();
  state.capture = { id: 'cap-1', householdId: HH, status: 'PENDING', transactionId: null, dedupKey: 'k'.repeat(40) };
  state.shares = [];
  state.settlements = [];
  state.transactions = [];
  state.people = [
    { id: ANA, householdId: HH, name: 'Ana Teste', isActive: true },
    { id: GONE, householdId: HH, name: 'Pessoa Inativa', isActive: false },
    { id: SELF, householdId: HH, name: 'Eu Teste', isActive: true, userId: 'u1' },
    { id: HERS, householdId: HH, name: 'Parceira Teste', isActive: true, userId: 'u2' },
  ];
});

const body = (over: Row = {}) =>
  confirmCaptureSchema.parse({ type: 'EXPENSE', accountId: ACC, categoryName: 'FOOD', amount: 45.01, date: '2026-12-03', ...over });

describe('confirmCapture as a settlement', () => {
  it('an expense is a settlement I PAID, linked to the new transaction, written with the claim of the capture', async () => {
    const result = await confirmCapture({ householdId: HH, userId: 'u1' }, 'cap-1', body({ settlement: { personId: ANA } }));
    expect(result.created).toBe(true);
    expect(state.capture).toMatchObject({ status: 'CONFIRMED', transactionId: 'tx-new' });
    expect(state.settlements).toHaveLength(1);
    expect(state.settlements[0]).toMatchObject({ householdId: HH, personId: ANA, direction: 'PAID', transactionId: 'tx-new' });
    expect(Number(state.settlements[0]!.amount)).toBe(45.01);
    expect(new Date(state.settlements[0]!.date as string | Date).toISOString().slice(0, 10)).toBe('2026-12-03');
  });

  it('an income is a settlement the person paid me (RECEIVED)', async () => {
    await confirmCapture({ householdId: HH, userId: 'u1' }, 'cap-1', body({ type: 'INCOME', categoryName: 'OTHER_INCOME', settlement: { personId: ANA } }));
    expect(state.settlements[0]).toMatchObject({ direction: 'RECEIVED', personId: ANA });
  });

  it('an inactive person, a person of another household or "you" is refused before anything is written', async () => {
    await expect(confirmCapture({ householdId: HH, userId: 'u1' }, 'cap-1', body({ settlement: { personId: GONE } }))).rejects.toMatchObject({ statusCode: 400 });
    await expect(confirmCapture({ householdId: HH, userId: 'u1' }, 'cap-1', body({ settlement: { personId: SELF } }))).rejects.toMatchObject({ code: 'PERSON_IS_SELF' });
    await expect(confirmCapture({ householdId: HH, userId: 'u1' }, 'cap-1', body({ settlement: { personId: '55555555-5555-4555-8555-555555555555' } }))).rejects.toMatchObject({ statusCode: 404 });
    expect(createTransaction).not.toHaveBeenCalled();
    expect(state.settlements).toEqual([]);
    expect(state.capture).toMatchObject({ status: 'PENDING' });
  });

  it('a settlement is not split and is not a purchase in installments', () => {
    expect(() => body({ settlement: { personId: ANA }, shares: { strategy: 'equal', entries: [{ personId: ANA }] } })).toThrow();
    expect(() => body({ settlement: { personId: ANA }, installments: 3 })).toThrow();
  });
});
