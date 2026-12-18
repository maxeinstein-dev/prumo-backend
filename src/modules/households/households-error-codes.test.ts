import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 19: every refusal of the household and its members (create a shared household, invite, change a role,
 * remove, transfer, leave, the personal accounts shared with the household), of an invite (accept, reject, cancel), of
 * the local sign-up and of a device whose owner left the household carries its own code, with the same sentence and
 * the same status as before. The app translates by the code, never by the sentence; the numbers of the member limit
 * also go in `params`. Invented data only.
 */
const db = vi.hoisted(() => ({
  userFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  userCreate: vi.fn(),
  memberFindUnique: vi.fn(),
  memberFindFirst: vi.fn(),
  memberFindMany: vi.fn(),
  memberCount: vi.fn(),
  inviteFindFirst: vi.fn(),
  inviteFindUnique: vi.fn(),
  accountFindMany: vi.fn(),
  deviceFindUnique: vi.fn(),
}));
const config = vi.hoisted(() => ({ env: { AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_TOKEN_TTL_HOURS: 1 }, isDevelopment: false, isProduction: false }));

vi.mock('../../shared/config/env.js', () => config);
vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    user: { findFirst: db.userFindFirst, findUnique: db.userFindUnique, create: db.userCreate },
    householdMember: { findUnique: db.memberFindUnique, findFirst: db.memberFindFirst, findMany: db.memberFindMany, count: db.memberCount },
    householdInvite: { findFirst: db.inviteFindFirst, findUnique: db.inviteFindUnique },
    account: { findMany: db.accountFindMany },
    deviceToken: { findUnique: db.deviceFindUnique },
  },
}));

const S = await import('./households.service.js');
const { register } = await import('../auth/local.service.js');
const { deviceAuthMiddleware } = await import('../devices/device-auth.middleware.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = 'casa-teste';
const ME = 'usuario-eu';
const OTHER = 'usuario-outro';
const INVITE = 'convite-teste';
const member = (over: Record<string, unknown> = {}) => ({ id: 'membro-teste', householdId: HH, userId: ME, role: 'EDITOR', ...over });
const invite = (over: Record<string, unknown> = {}) => ({
  id: INVITE, householdId: HH, inviterId: ME, inviteeId: ME, email: 'pessoa@exemplo.test', status: 'PENDING',
  expiresAt: new Date(Date.now() + 86_400_000), ...over,
});

async function refusal(run: () => unknown): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  vi.clearAllMocks();
  db.userFindFirst.mockResolvedValue({ id: OTHER, email: 'pessoa@exemplo.test' });
  db.memberFindUnique.mockResolvedValue(null);
  db.memberFindFirst.mockResolvedValue(null);
  db.memberFindMany.mockResolvedValue([]);
  db.memberCount.mockResolvedValue(1);
  db.inviteFindFirst.mockResolvedValue(null);
  db.inviteFindUnique.mockResolvedValue(invite());
  db.accountFindMany.mockResolvedValue([]);
});

type Case = [label: string, code: string, status: number, message: string, params: Record<string, string | number> | undefined, run: () => unknown];

const LIMIT_SENTENCE = 'O limite é de 2 membros por household. Esta household já possui 2 membros ativos.';

const cases: Case[] = [
  ['a second shared household', 'HOUSEHOLD_SHARED_LIMIT', 400,
    'Você já possui uma household compartilhada. Por enquanto, é permitido apenas uma household compartilhada por usuário.', undefined, () => {
      db.memberFindMany.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }]);
      return S.createHousehold(ME, { name: 'Casa nova' } as never);
    }],
  ['an invite to someone who is already a member', 'HOUSEHOLD_ALREADY_MEMBER', 409, 'User is already a member of this household', undefined, () => {
    db.memberFindUnique.mockResolvedValue(member({ userId: OTHER }));
    return S.inviteMember(HH, ME, { email: 'pessoa@exemplo.test', role: 'EDITOR' } as never);
  }],
  ['an invite to someone who already has a pending one', 'HOUSEHOLD_INVITE_PENDING', 409, 'User already has a pending invite for this household', undefined, () => {
    db.inviteFindFirst.mockResolvedValue(invite());
    return S.inviteMember(HH, ME, { email: 'pessoa@exemplo.test', role: 'EDITOR' } as never);
  }],
  ['an invite to a household at the member limit', 'HOUSEHOLD_MEMBER_LIMIT', 400, LIMIT_SENTENCE, { max: 2, current: 2 }, () => {
    db.memberCount.mockResolvedValue(2);
    return S.inviteMember(HH, ME, { email: 'pessoa@exemplo.test', role: 'EDITOR' } as never);
  }],
  ['a new role for the owner', 'HOUSEHOLD_OWNER_ROLE_FIXED', 400, 'Cannot change the role of the household owner', undefined, () => {
    db.memberFindFirst.mockResolvedValue(member({ role: 'OWNER' }));
    return S.updateMemberRole(HH, 'membro-teste', 'EDITOR' as never);
  }],
  ['owner as the new role of a member', 'HOUSEHOLD_ROLE_OWNER_BY_TRANSFER', 400, 'Use transfer ownership instead', undefined, () => {
    db.memberFindFirst.mockResolvedValue(member());
    return S.updateMemberRole(HH, 'membro-teste', 'OWNER' as never);
  }],
  ['the personal accounts access of another member', 'HOUSEHOLD_MEMBER_SETTING_NOT_YOURS', 400,
    'You can only update your own personal account access permission', undefined, () => {
      db.memberFindUnique.mockResolvedValue(member({ userId: OTHER }));
      return S.updatePersonalAccountAccess(HH, ME, true);
    }],
  ['the shared accounts of another member', 'HOUSEHOLD_MEMBER_SETTING_NOT_YOURS', 400, 'You can only update your own shared account IDs', undefined, () => {
    db.memberFindUnique.mockResolvedValue(member({ userId: OTHER }));
    return S.updateSharedAccountIds(HH, ME, []);
  }],
  ['shared accounts of a user without a personal household', 'HOUSEHOLD_PERSONAL_MISSING', 400, 'User does not have a personal household', undefined, () => {
    db.memberFindUnique.mockResolvedValue(member());
    db.memberFindMany.mockResolvedValue([]);
    return S.updateSharedAccountIds(HH, ME, ['conta-teste']);
  }],
  ['shared accounts that are not of the personal household', 'HOUSEHOLD_SHARED_ACCOUNTS_INVALID', 400,
    'One or more account IDs are invalid or do not belong to your personal household', undefined, () => {
      db.memberFindUnique.mockResolvedValue(member());
      db.memberFindMany.mockResolvedValue([{ household: { id: 'casa-pessoal' } }]);
      db.accountFindMany.mockResolvedValue([]);
      return S.updateSharedAccountIds(HH, ME, ['conta-teste']);
    }],
  ['removing the owner', 'HOUSEHOLD_OWNER_CANNOT_BE_REMOVED', 400, 'Cannot remove the household owner', undefined, () => {
    db.memberFindFirst.mockResolvedValue(member({ role: 'OWNER' }));
    return S.removeMember(HH, 'membro-teste');
  }],
  ['a transfer to the owner', 'HOUSEHOLD_ALREADY_OWNER', 400, 'User is already the owner', undefined, () => {
    db.memberFindFirst.mockResolvedValue(member({ role: 'OWNER' }));
    return S.transferOwnership(HH, ME, 'membro-teste');
  }],
  ['a transfer by someone who is not the owner', 'HOUSEHOLD_NOT_OWNER', 400, 'You are not the owner', undefined, () => {
    db.memberFindFirst.mockResolvedValueOnce(member({ userId: OTHER })).mockResolvedValueOnce(null);
    return S.transferOwnership(HH, ME, 'membro-teste');
  }],
  ['the owner leaving', 'HOUSEHOLD_OWNER_CANNOT_LEAVE', 400, 'Owner cannot leave. Transfer ownership first or delete the household.', undefined, () => {
    db.memberFindUnique.mockResolvedValue(member({ role: 'OWNER' }));
    return S.leaveHousehold(HH, ME);
  }],
  ['accepting an invite of another person', 'INVITE_NOT_YOURS', 400, 'You are not authorized to accept this invite', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ inviteeId: OTHER }));
    return S.acceptInvite(INVITE, ME);
  }],
  ['accepting an invite that is not pending', 'INVITE_NOT_PENDING', 400, 'Invite is not pending', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ status: 'REJECTED' }));
    return S.acceptInvite(INVITE, ME);
  }],
  ['accepting an expired invite', 'INVITE_EXPIRED', 400, 'Invite has expired', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ expiresAt: new Date(Date.now() - 86_400_000) }));
    return S.acceptInvite(INVITE, ME);
  }],
  ['rejecting an invite of another person', 'INVITE_NOT_YOURS', 400, 'You are not authorized to reject this invite', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ inviteeId: OTHER }));
    return S.rejectInvite(INVITE, ME);
  }],
  ['rejecting an invite that is not pending', 'INVITE_NOT_PENDING', 400, 'Invite is not pending', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ status: 'ACCEPTED' }));
    return S.rejectInvite(INVITE, ME);
  }],
  ['cancelling an invite someone else sent', 'INVITE_NOT_YOURS', 400, 'You are not authorized to cancel this invite', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ inviterId: OTHER }));
    return S.cancelInvite(INVITE, ME);
  }],
  ['cancelling an invite that is not pending', 'INVITE_NOT_PENDING', 400, 'Invite is not pending', undefined, () => {
    db.inviteFindUnique.mockResolvedValue(invite({ status: 'ACCEPTED' }));
    return S.cancelInvite(INVITE, ME);
  }],
  ['a sign-up with an email that exists', 'AUTH_EMAIL_TAKEN', 409, 'Email already registered', undefined, () => {
    db.userFindFirst.mockResolvedValue({ id: OTHER });
    return register('pessoa@exemplo.test', 'senha inventada');
  }],
  ['a sign-up that loses the race for the email', 'AUTH_EMAIL_TAKEN', 409, 'Email already registered', undefined, () => {
    db.userFindFirst.mockResolvedValue(null);
    db.userCreate.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
    return register('pessoa@exemplo.test', 'senha inventada');
  }],
  ['a device whose owner left the household', 'DEVICE_OWNER_LEFT', 403, 'The device owner can no longer add data to this household', undefined, () => {
    db.deviceFindUnique.mockResolvedValue({ id: 'aparelho-teste', householdId: HH, userId: ME, revokedAt: null, lastUsedAt: new Date() });
    db.memberFindUnique.mockResolvedValue(null);
    return deviceAuthMiddleware()({ headers: { authorization: `Bearer rdt_${'a'.repeat(43)}` } } as never, {} as never);
  }],
];

describe('household, invite, sign-up and device refusals carry their own code', () => {
  it.each(cases)('%s -> %s', async (_label, code, status, message, params, run) => {
    const error = await refusal(run);
    expect(error.code).toBe(code);
    expect(error.statusCode).toBe(status);
    expect(error.message).toBe(message);
    expect(error.params).toEqual(params);
    expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
  });

  it('the member limit keeps its sentence and sends the numbers the sentence carries in params', async () => {
    db.memberCount.mockResolvedValue(3);
    const error = await refusal(() => S.inviteMember(HH, ME, { email: 'pessoa@exemplo.test', role: 'EDITOR' } as never));
    expect(error.code).toBe('HOUSEHOLD_MEMBER_LIMIT');
    expect(error.message).toBe('O limite é de 2 membros por household. Esta household já possui 3 membros ativos.');
    expect(error.params).toEqual({ max: 2, current: 3 });
  });
});

describe('the answer the app reads', () => {
  it('an invite to a member answers 409 HOUSEHOLD_ALREADY_MEMBER, and the member limit sends params', async () => {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    app.post('/invite', () => S.inviteMember(HH, ME, { email: 'pessoa@exemplo.test', role: 'EDITOR' } as never));
    try {
      db.memberFindUnique.mockResolvedValue(member({ userId: OTHER }));
      const taken = await app.inject({ method: 'POST', url: '/invite' });
      expect(taken.statusCode).toBe(409);
      expect(taken.json()).toEqual({ success: false, error: { code: 'HOUSEHOLD_ALREADY_MEMBER', message: 'User is already a member of this household' } });

      db.memberFindUnique.mockResolvedValue(null);
      db.memberCount.mockResolvedValue(2);
      const full = await app.inject({ method: 'POST', url: '/invite' });
      expect(full.statusCode).toBe(400);
      expect(full.json()).toEqual({ success: false, error: { code: 'HOUSEHOLD_MEMBER_LIMIT', message: LIMIT_SENTENCE, params: { max: 2, current: 2 } } });
    } finally {
      await app.close();
    }
  });
});
