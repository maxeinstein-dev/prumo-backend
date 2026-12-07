import { describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/prisma.js', () => ({ prisma: {} }));
vi.mock('../../shared/services/balance.service.js', () => ({ recalculateCreditCardLimit: vi.fn(async () => undefined) }));

import { settlePendingPurchases } from './credit-card-invoice.service.js';
import { buildCardDebt } from './credit-card-commitment.js';

const dec = (n: number) => ({ toNumber: () => n });
const row = (id: string, amount: number) => ({ id, paid: false, amount: dec(amount), type: 'EXPENSE', categoryName: 'GROCERIES' });

describe('settlePendingPurchases', () => {
  it('adds to the card balance only the purchases the update really marked paid (another writer may have paid one first)', async () => {
    const account = { update: vi.fn(async (_args: unknown) => ({})) };
    const transaction = { updateMany: vi.fn(async ({ where }: { where: { id: string } }) => ({ count: where.id === 'taken' ? 0 : 1 })) };
    await settlePendingPurchases({ account, transaction } as never, 'card', 'hh', [row('mine', 100), row('taken', 40)]);
    expect(account.update).toHaveBeenCalledTimes(1);
    const args = account.update.mock.calls[0]![0] as { data: { balance: { increment: number } } };
    expect(args.data.balance.increment).toBe(100);
  });

  it('changes nothing when no purchase was updated', async () => {
    const account = { update: vi.fn(async (_args: unknown) => ({})) };
    const transaction = { updateMany: vi.fn(async () => ({ count: 0 })) };
    await settlePendingPurchases({ account, transaction } as never, 'card', 'hh', [row('taken', 40)]);
    expect(account.update).not.toHaveBeenCalled();
  });
});

describe('buildCardDebt: a partly paid invoice owes what is left of it', () => {
  it('uses remainingCents when the invoice has it, the whole statement otherwise', () => {
    const debt = buildCardDebt([
      { month: '2026-11', state: 'closed', postedCents: 100000, installmentCents: 0, remainingCents: 70000 },
      { month: '2026-12', state: 'open', postedCents: 20000, installmentCents: 0 },
    ] as never);
    expect(debt.cents).toBe(90000);
  });
});
