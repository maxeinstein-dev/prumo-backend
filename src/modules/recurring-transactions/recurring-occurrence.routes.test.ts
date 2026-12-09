import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { InsufficientRoleError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { linkExistingToOccurrence, listOccurrenceCandidates, skipNextOccurrence, undoSkippedOccurrence } from './recurring-occurrence.js';
import { unlinkOccurrence } from './recurring-unlink.js';
import { getRecurringTransaction } from './recurring-transactions.service.js';
import { recurringTransactionRoutes } from './recurring-transactions.routes.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
}));
vi.mock('./recurring-detect.service.js', () => ({ detectRecurringTransactions: vi.fn(), applyDetectedRecurrences: vi.fn() }));
vi.mock('./recurring-transactions.service.js', () => ({ getRecurringTransaction: vi.fn() }));
vi.mock('./recurring-equivalent.js', () => ({ listUnlinkedEquivalents: vi.fn() }));
vi.mock('./recurring-occurrence.js', () => ({ skipNextOccurrence: vi.fn(), undoSkippedOccurrence: vi.fn(), listOccurrenceCandidates: vi.fn(), linkExistingToOccurrence: vi.fn() }));
vi.mock('./recurring-unlink.js', () => ({ unlinkOccurrence: vi.fn() }));

const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TX = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AUTH = { authorization: 'Bearer test' };

describe('routes of the actions on one occurrence (P34 L3)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(recurringTransactionRoutes, { prefix: '/recurring-transactions' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireEditor).mockResolvedValue({} as never);
    vi.mocked(requireHouseholdMember).mockResolvedValue({} as never);
    vi.mocked(getRecurringTransaction).mockResolvedValue({ id: REC, householdId: HH } as never);
    vi.mocked(skipNextOccurrence).mockResolvedValue({ skippedDate: '2026-12-08', nextRunAt: '2027-01-08' });
    vi.mocked(undoSkippedOccurrence).mockResolvedValue({ restoredDate: '2026-12-08', nextRunAt: '2026-12-08' });
    vi.mocked(unlinkOccurrence).mockResolvedValue({ transactionId: TX, reverted: true });
    vi.mocked(listOccurrenceCandidates).mockResolvedValue({ dueDate: '2026-12-08', candidates: [] });
    vi.mocked(linkExistingToOccurrence).mockResolvedValue({ transaction: { id: TX, recurringTransactionId: REC }, nextRunAt: '2027-01-08' });
  });

  describe('POST /:id/skip', () => {
    const post = (body: unknown = {}, headers: Record<string, string> = AUTH) =>
      app.inject({ method: 'POST', url: `/recurring-transactions/${REC}/skip`, headers, payload: body as never });

    it('answers 401 without credentials and skips nothing', async () => {
      expect((await post({}, {})).json()).toMatchObject({ success: false });
      expect(skipNextOccurrence).not.toHaveBeenCalled();
    });

    it('needs an editor of the recurrence household and skips with the date given', async () => {
      const res = await post({ dueDate: '2026-12-08' });
      expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
      expect(skipNextOccurrence).toHaveBeenCalledWith(REC, HH, { dueDate: '2026-12-08' });
      expect(res.json()).toEqual({ success: true, data: { skippedDate: '2026-12-08', nextRunAt: '2027-01-08' } });
    });

    it('accepts an empty body and refuses a malformed date', async () => {
      expect((await app.inject({ method: 'POST', url: `/recurring-transactions/${REC}/skip`, headers: AUTH })).statusCode).toBe(200);
      expect(skipNextOccurrence).toHaveBeenLastCalledWith(REC, HH, {});
      const bad = await post({ dueDate: '08/12/2026' });
      expect(bad.statusCode).toBeGreaterThanOrEqual(400);
      expect(skipNextOccurrence).toHaveBeenCalledTimes(1);
    });

    it('refuses a viewer, skipping nothing', async () => {
      vi.mocked(requireEditor).mockRejectedValue(new InsufficientRoleError('EDITOR'));
      expect((await post()).json()).toMatchObject({ success: false });
      expect(skipNextOccurrence).not.toHaveBeenCalled();
    });
  });

  describe('GET /:id/occurrence-candidates', () => {
    const get = (headers: Record<string, string> = AUTH) => app.inject({ method: 'GET', url: `/recurring-transactions/${REC}/occurrence-candidates`, headers });

    it('answers 401 without credentials', async () => {
      expect((await get({})).json()).toMatchObject({ success: false });
      expect(listOccurrenceCandidates).not.toHaveBeenCalled();
    });

    it('needs a member and answers the candidates in the envelope', async () => {
      const res = await get();
      expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
      expect(listOccurrenceCandidates).toHaveBeenCalledWith(REC, HH);
      expect(res.json()).toEqual({ success: true, data: { dueDate: '2026-12-08', candidates: [] } });
    });
  });

  describe('POST /:id/link-transaction', () => {
    const post = (body: unknown, headers: Record<string, string> = AUTH) =>
      app.inject({ method: 'POST', url: `/recurring-transactions/${REC}/link-transaction`, headers, payload: body as never });

    it('answers 401 without credentials and links nothing', async () => {
      expect((await post({ transactionId: TX }, {})).json()).toMatchObject({ success: false });
      expect(linkExistingToOccurrence).not.toHaveBeenCalled();
    });

    it('needs an editor, requires the transaction id and links it', async () => {
      expect((await post({})).statusCode).toBeGreaterThanOrEqual(400);
      expect(linkExistingToOccurrence).not.toHaveBeenCalled();
      const res = await post({ transactionId: TX });
      expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
      expect(linkExistingToOccurrence).toHaveBeenCalledWith(REC, HH, { transactionId: TX });
      expect(res.json()).toEqual({ success: true, data: { transaction: { id: TX, recurringTransactionId: REC }, nextRunAt: '2027-01-08' } });
    });

    it('refuses a viewer, linking nothing', async () => {
      vi.mocked(requireEditor).mockRejectedValue(new InsufficientRoleError('EDITOR'));
      expect((await post({ transactionId: TX })).json()).toMatchObject({ success: false });
      expect(linkExistingToOccurrence).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/unlink-transaction (the undo of a link)', () => {
    const post = (body: unknown, headers: Record<string, string> = AUTH) =>
      app.inject({ method: 'POST', url: `/recurring-transactions/${REC}/unlink-transaction`, headers, payload: body as never });

    it('answers 401 without credentials and unlinks nothing', async () => {
      expect((await post({ transactionId: TX }, {})).json()).toMatchObject({ success: false });
      expect(unlinkOccurrence).not.toHaveBeenCalled();
    });

    it('needs an editor, requires the transaction id and unlinks it', async () => {
      expect((await post({})).statusCode).toBeGreaterThanOrEqual(400);
      expect(unlinkOccurrence).not.toHaveBeenCalled();
      const res = await post({ transactionId: TX });
      expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
      expect(unlinkOccurrence).toHaveBeenCalledWith(REC, HH, { transactionId: TX });
      expect(res.json()).toEqual({ success: true, data: { transactionId: TX, reverted: true } });
    });

    it('refuses a viewer, unlinking nothing', async () => {
      vi.mocked(requireEditor).mockRejectedValue(new InsufficientRoleError('EDITOR'));
      expect((await post({ transactionId: TX })).json()).toMatchObject({ success: false });
      expect(unlinkOccurrence).not.toHaveBeenCalled();
    });
  });

  describe('POST /:id/unskip (undo a skipped month)', () => {
    const post = (body: unknown, headers: Record<string, string> = AUTH) =>
      app.inject({ method: 'POST', url: `/recurring-transactions/${REC}/unskip`, headers, payload: body as never });

    it('answers 401 without credentials', async () => {
      expect((await post({ dueDate: '2026-12-08' }, {})).json()).toMatchObject({ success: false });
      expect(undoSkippedOccurrence).not.toHaveBeenCalled();
    });

    it('needs an editor, requires a valid date and undoes that skip', async () => {
      expect((await post({})).statusCode).toBeGreaterThanOrEqual(400);
      expect((await post({ dueDate: '08/12/2026' })).statusCode).toBeGreaterThanOrEqual(400);
      expect(undoSkippedOccurrence).not.toHaveBeenCalled();
      const res = await post({ dueDate: '2026-12-08' });
      expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
      expect(undoSkippedOccurrence).toHaveBeenCalledWith(REC, HH, { dueDate: '2026-12-08' });
      expect(res.json()).toEqual({ success: true, data: { restoredDate: '2026-12-08', nextRunAt: '2026-12-08' } });
    });
  });
});
