import { beforeEach, describe, expect, it, vi } from 'vitest';

// The household check already reads the account of the person asking; it keeps that account's language on the request
// so the routes can write their texts in it (fase 5 do inglês). Invented ids only.
const db = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  householdFindUnique: vi.fn(async () => ({ id: 'hh-1' })),
  memberFindUnique: vi.fn(async () => ({ id: 'm-1', householdId: 'hh-1', userId: 'u-1', role: 'OWNER' })),
}));
vi.mock('../db/prisma.js', () => ({
  prisma: {
    user: { findUnique: db.userFindUnique },
    household: { findUnique: db.householdFindUnique },
    householdMember: { findUnique: db.memberFindUnique },
  },
}));

const { requireHouseholdMember } = await import('./authorization.middleware.js');

const request = () => ({ authUser: { uid: 'u-1', email: 'user@example.com', emailVerified: true, mode: 'local' } }) as never as {
  userLocale?: string;
};

beforeEach(() => vi.clearAllMocks());

describe('requireHouseholdMember keeps the language of the account', () => {
  it('en-US for an English account', async () => {
    db.userFindUnique.mockResolvedValue({ id: 'u-1', email: 'user@example.com', locale: 'en-US' });
    const req = request();
    await requireHouseholdMember(req as never, 'hh-1');
    expect(req.userLocale).toBe('en-US');
  });

  it('pt-BR for a Portuguese account or one without a language', async () => {
    db.userFindUnique.mockResolvedValue({ id: 'u-1', email: 'user@example.com', locale: null });
    const req = request();
    await requireHouseholdMember(req as never, 'hh-1');
    expect(req.userLocale).toBe('pt-BR');
  });
});
