import { describe, expect, it, vi } from 'vitest';

import { ignoreSeries, normalizeShop, unignoreSeries, type IgnoresDb } from './installment-ignores.js';

// Invented ids and values only.
const HH = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function fakeDb() {
  return {
    installmentIgnore: {
      upsert: vi.fn(async (args: { create: Record<string, unknown> }) => ({ id: 'ig-1', ...args.create })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
  } as unknown as IgnoresDb & { installmentIgnore: { upsert: ReturnType<typeof vi.fn>; deleteMany: ReturnType<typeof vi.fn> } };
}

describe('installment ignores', () => {
  it('normalizes the shop name (case, accents, punctuation)', () => {
    expect(normalizeShop('  Mercado*LOJÁ - Exemplo ')).toBe('mercado loja exemplo');
  });

  it('ignoring a series saves it with the normalized name, the total and the amount (idempotent upsert)', async () => {
    const db = fakeDb();
    const saved = await ignoreSeries(db, { householdId: HH, accountId: CARD, description: 'Loja Teste - Shop.com', total: 18, amountCents: 38475 });
    expect(saved.id).toBe('ig-1');
    expect(db.installmentIgnore.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { householdId: HH, accountId: CARD, description: 'loja teste shop com', total: 18, amountCents: 38475 } }),
    );
  });

  it('going back only deletes inside the household', async () => {
    const db = fakeDb();
    await unignoreSeries(db, { householdId: HH, id: 'ig-1' });
    expect(db.installmentIgnore.deleteMany).toHaveBeenCalledWith({ where: { id: 'ig-1', householdId: HH } });
  });
});
