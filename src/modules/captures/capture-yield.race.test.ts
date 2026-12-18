import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 06: a yield confirm that lost the race (another run or a person confirmed the capture first) is not "skipped"
 * (left pending): the capture is confirmed, only by someone else. The old check `error instanceof ConflictError` was never
 * true (AppError resets the prototype), so a lost race counted as skipped. The check is by the code now. No database: the
 * rows are fakes. Invented data only.
 */
type Row = Record<string, unknown>;
const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const s = vi.hoisted(() => ({
  pending: [] as Row[],
  claimCount: 1,
  createFails: null as Error | null,
  reinvest: null as (() => Promise<string>) | null,
}));

vi.mock('../../shared/db/prisma.js', () => {
  const capturedNotification = { updateMany: async () => ({ count: s.claimCount }), findMany: async () => s.pending };
  return {
    prisma: {
      household: { findUnique: async () => ({ autoConfirmYields: true }) },
      capturedNotification,
      account: { findFirst: async () => ({ id: ACCOUNT, type: 'CHECKING' }) },
      category: { findFirst: async () => ({ id: 'categoria-teste' }) },
      investmentPosition: { findFirst: async () => null },
    },
  };
});
vi.mock('../transactions/transactions.service.js', async () => {
  const { prisma } = await import('../../shared/db/prisma.js');
  return {
    createTransaction: vi.fn(async (input: Row, _user: string, hooks?: { inTransaction?: (tx: unknown, created: Row) => Promise<void> }) => {
      if (s.createFails) throw s.createFails;
      const row = { id: 'lancamento-teste', ...input };
      await hooks?.inTransaction?.(prisma, row);
      return row;
    }),
  };
});
vi.mock('../investments/investments.service.js', () => ({ createMovementInTx: vi.fn() }));
vi.mock('./captures.xp.js', () => ({ autoConfirmReinvestment: vi.fn(async () => (s.reinvest ? s.reinvest() : 'confirmed')) }));

const { autoConfirmYields } = await import('./capture-yield.js');
const { CodedError } = await import('../../shared/errors/index.js');

const bankYield = (id: string): Row => ({
  id, userId: 'usuario-teste', package: 'open-finance', postedAt: new Date('2026-12-10T15:00:00.000Z'), dedupKey: `chave-${id}`,
  parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 311, accountId: ACCOUNT, source: 'open-finance', yieldDate: '2026-12-10', description: 'Rendimento Teste' },
});
const reinvestDone = (id: string): Row => ({
  id, userId: 'usuario-teste', package: 'br.com.xp.carteira', postedAt: new Date('2026-12-10T15:00:00.000Z'), dedupKey: `chave-${id}`,
  parsed: { kind: 'XP_REINVEST_DONE', amountCents: 777, ticker: 'TSTA11' },
});

beforeEach(() => {
  s.pending = [];
  s.claimCount = 1;
  s.createFails = null;
  s.reinvest = null;
});

describe('autoConfirmYields: a lost race is not a skipped yield', () => {
  it('confirms a yield (control)', async () => {
    s.pending = [bankYield('rend')];
    expect(await autoConfirmYields('casa-teste')).toEqual({ confirmed: 1, skipped: 0 });
  });

  it('a yield claimed by another run meanwhile (CAPTURE_CHANGED_ELSEWHERE) is neither confirmed nor skipped', async () => {
    s.pending = [bankYield('rend')];
    s.claimCount = 0;
    expect(await autoConfirmYields('casa-teste')).toEqual({ confirmed: 0, skipped: 0 });
  });

  it('a reinvestment confirmed by someone else meanwhile is neither confirmed nor skipped', async () => {
    s.pending = [reinvestDone('reinv')];
    for (const error of [
      new CodedError('CAPTURE_CHANGED_ELSEWHERE', 'The capture is no longer pending'),
      new CodedError('CAPTURE_NOT_PENDING', 'A confirmed capture cannot be confirmed', { status: 'confirmed' }),
    ]) {
      s.reinvest = async () => {
        throw error;
      };
      expect(await autoConfirmYields('casa-teste'), error.code).toEqual({ confirmed: 0, skipped: 0 });
    }
  });

  it('any other failure leaves the capture pending and counts it as skipped', async () => {
    s.pending = [bankYield('rend'), reinvestDone('reinv')];
    s.createFails = new CodedError('BAD_REQUEST', 'Some rule of the ledger');
    s.reinvest = async () => {
      throw new CodedError('CAPTURE_LINK_MISMATCH', 'Some other conflict of the reinvestment');
    };
    expect(await autoConfirmYields('casa-teste')).toEqual({ confirmed: 0, skipped: 2 });
  });
});
