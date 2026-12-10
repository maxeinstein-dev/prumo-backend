import { beforeEach, describe, expect, it, vi } from 'vitest';

// P36 L3: the date of the opening balance, informed when an account is created or edited. Invented data only.
const db = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), findFirst: vi.fn() }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: { account: { create: db.create, update: db.update, findFirst: db.findFirst, findUnique: vi.fn(), aggregate: vi.fn() } } }));

const { createAccount, updateAccount } = await import('./accounts.service.js');
const { createAccountSchema, updateAccountSchema } = await import('./accounts.schema.js');

const dec = (n: number) => ({ toNumber: () => n });
const row = (data: Record<string, unknown>) => ({ ...data, type: 'SAVINGS', balance: dec(0), totalBalance: dec(0), availableBalance: dec(0), allocatedBalance: dec(0), creditLimit: null });

beforeEach(() => {
  vi.clearAllMocks();
  db.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
  db.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => row(data));
  db.findFirst.mockResolvedValue({ id: 'a1', type: 'SAVINGS', color: null });
});

describe('openingBalanceDate on the schemas', () => {
  it('create accepts a YYYY-MM-DD date, or none', () => {
    expect(createAccountSchema.parse({ name: 'Poupanca', type: 'SAVINGS', openingBalanceDate: '2024-06-01' }).openingBalanceDate).toBe('2024-06-01');
    expect(createAccountSchema.parse({ name: 'Poupanca', type: 'SAVINGS' }).openingBalanceDate).toBeUndefined();
    expect(() => createAccountSchema.parse({ name: 'Poupanca', type: 'SAVINGS', openingBalanceDate: '01/06/2024' })).toThrow();
    expect(() => createAccountSchema.parse({ name: 'Poupanca', type: 'SAVINGS', openingBalanceDate: '2024-13-45' })).toThrow();
  });

  it('update accepts a date and null (to clear it)', () => {
    expect(updateAccountSchema.parse({ openingBalanceDate: '2024-06-01' }).openingBalanceDate).toBe('2024-06-01');
    expect(updateAccountSchema.parse({ openingBalanceDate: null }).openingBalanceDate).toBeNull();
  });
});

describe('openingBalanceDate on the service', () => {
  it('create stores the date at UTC midnight', async () => {
    await createAccount({ householdId: 'h1', name: 'Poupanca', type: 'SAVINGS', balance: 10000, currency: 'BRL', openingBalanceDate: '2024-06-01' } as never);
    expect(db.create.mock.calls[0]![0].data.openingBalanceDate).toEqual(new Date('2024-06-01T00:00:00.000Z'));
  });

  it('create without the field stores none', async () => {
    await createAccount({ householdId: 'h1', name: 'Poupanca', type: 'SAVINGS', balance: 0, currency: 'BRL' } as never);
    expect(db.create.mock.calls[0]![0].data).not.toHaveProperty('openingBalanceDate');
  });

  it('update sets and clears the date', async () => {
    await updateAccount('a1', 'h1', { openingBalanceDate: '2024-06-01' } as never);
    expect(db.update.mock.calls[0]![0].data.openingBalanceDate).toEqual(new Date('2024-06-01T00:00:00.000Z'));
    await updateAccount('a1', 'h1', { openingBalanceDate: null } as never);
    expect(db.update.mock.calls[1]![0].data.openingBalanceDate).toBeNull();
  });

  it('update without the field leaves it alone', async () => {
    await updateAccount('a1', 'h1', { name: 'Outro nome' } as never);
    expect(db.update.mock.calls[0]![0].data).not.toHaveProperty('openingBalanceDate');
  });
});
