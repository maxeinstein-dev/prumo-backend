import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  account: { findFirst: vi.fn(), update: vi.fn(), aggregate: vi.fn() },
  householdMember: { findFirst: vi.fn() },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

const { updateAccount } = await import('./accounts.service.js');
const { updateAccountSchema } = await import('./accounts.schema.js');

// Invented data only.
const HH = '00000000-0000-4000-8000-0000000000f0';
const ACC = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-0000000000a1';
const dec = (n: number) => ({ toNumber: () => n });
const account = (over: Record<string, unknown> = {}) => ({
  id: ACC,
  householdId: HH,
  name: 'Corretora Exemplo',
  type: 'INVESTMENT',
  isActive: true,
  color: null,
  balance: dec(0),
  totalBalance: dec(0),
  availableBalance: dec(0),
  allocatedBalance: dec(0),
  creditLimit: null,
  totalLimit: null,
  investmentOwnerUserId: null,
  ...over,
});
const dataOfUpdate = () => db.account.update.mock.calls[0]![0].data as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  db.account.findFirst.mockResolvedValue(account());
  db.account.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => account(data));
  db.householdMember.findFirst.mockResolvedValue({ id: 'm1' });
});

describe('owner of an investment account (carteira L2b)', () => {
  it('stores a member of the household as the owner', async () => {
    await updateAccount(ACC, HH, { investmentOwnerUserId: USER });
    expect(db.householdMember.findFirst.mock.calls[0]![0].where).toMatchObject({ householdId: HH, userId: USER });
    expect(dataOfUpdate()).toMatchObject({ investmentOwnerUserId: USER });
  });
  it('null clears the owner without asking who is a member', async () => {
    db.account.findFirst.mockResolvedValue(account({ investmentOwnerUserId: USER }));
    await updateAccount(ACC, HH, { investmentOwnerUserId: null });
    expect(dataOfUpdate()).toMatchObject({ investmentOwnerUserId: null });
    expect(db.householdMember.findFirst).not.toHaveBeenCalled();
  });
  it('someone who is not a member of the household is refused, and nothing is written', async () => {
    db.householdMember.findFirst.mockResolvedValue(null);
    await expect(updateAccount(ACC, HH, { investmentOwnerUserId: USER })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.account.update).not.toHaveBeenCalled();
  });
  it('only an investment account has an owner', async () => {
    db.account.findFirst.mockResolvedValue(account({ type: 'CHECKING' }));
    await expect(updateAccount(ACC, HH, { investmentOwnerUserId: USER })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.account.update).not.toHaveBeenCalled();
  });
  it('an account that stops being an investment account loses its owner', async () => {
    db.account.findFirst.mockResolvedValue(account({ investmentOwnerUserId: USER }));
    await updateAccount(ACC, HH, { type: 'CHECKING' as never });
    expect(dataOfUpdate()).toMatchObject({ investmentOwnerUserId: null });
  });
  it('an edit that does not mention the owner leaves it alone', async () => {
    db.account.findFirst.mockResolvedValue(account({ investmentOwnerUserId: USER }));
    await updateAccount(ACC, HH, { name: 'Outro nome' });
    expect(dataOfUpdate()).not.toHaveProperty('investmentOwnerUserId');
  });
  it('the schema takes a uuid or null, nothing else', () => {
    expect(updateAccountSchema.parse({ investmentOwnerUserId: USER }).investmentOwnerUserId).toBe(USER);
    expect(updateAccountSchema.parse({ investmentOwnerUserId: null }).investmentOwnerUserId).toBeNull();
    expect(() => updateAccountSchema.parse({ investmentOwnerUserId: 'eu' })).toThrow();
  });
});
