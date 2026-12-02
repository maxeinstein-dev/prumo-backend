import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { reviewRoutes } from './review.routes.js';
import * as service from './review.service.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  requireEditor: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
}));
vi.mock('./review.service.js', () => ({ getReview: vi.fn(), dismiss: vi.fn(), undismiss: vi.fn(), decide: vi.fn(), undecide: vi.fn(), reduceCategory: vi.fn() }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: { marker: 'prisma' } }));

const HH = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const AUTH = { authorization: 'Bearer test' };

const m = {
  member: vi.mocked(requireHouseholdMember),
  personal: vi.mocked(ensurePersonalHousehold),
  review: vi.mocked(service.getReview),
  editor: vi.mocked(requireEditor),
  dismiss: vi.mocked(service.dismiss),
  undismiss: vi.mocked(service.undismiss),
  decide: vi.mocked(service.decide),
  undecide: vi.mocked(service.undecide),
  reduce: vi.mocked(service.reduceCategory),
};

describe('GET /review', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(reviewRoutes, { prefix: '/review' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    m.member.mockResolvedValue({} as never);
    m.personal.mockResolvedValue(HH);
    m.review.mockResolvedValue({ month: '2026-11', partial: false, suggestions: [], totals: { yearlyCents: 0, oneOffCents: 0, realizedCents: 0 }, hiddenCount: 0, decisions: [] });
  });

  const get = (query = '', headers: Record<string, string> = AUTH) => app.inject({ method: 'GET', url: `/review${query}`, headers });

  it('401 without credentials, before anything is read', async () => {
    expect((await get('', {})).statusCode).toBe(401);
    expect(m.review).not.toHaveBeenCalled();
  });

  it('uses the personal household when none is given, and checks membership', async () => {
    const res = await get('?month=2026-11');
    expect(res.statusCode).toBe(200);
    expect(m.member).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.review).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: '2026-11' });
    expect(res.json()).toEqual({ success: true, data: { month: '2026-11', partial: false, suggestions: [], totals: { yearlyCents: 0, oneOffCents: 0, realizedCents: 0 }, hiddenCount: 0, decisions: [] } });
  });

  it('someone outside the household gets 403 and nothing is read', async () => {
    m.member.mockRejectedValueOnce(new ForbiddenError());
    expect((await get(`?householdId=${OTHER}`)).statusCode).toBe(403);
    expect(m.review).not.toHaveBeenCalled();
  });

  it('a malformed month is 400', async () => {
    expect((await get('?month=2026-13')).statusCode).toBe(400);
    expect((await get('?month=nov')).statusCode).toBe(400);
    expect(m.review).not.toHaveBeenCalled();
  });

  it('without a month the service picks the current one', async () => {
    await get(`?householdId=${HH}`);
    expect(m.review).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: undefined });
  });
});

describe('review writes (dismiss, Cancelei)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(reviewRoutes, { prefix: '/review' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    m.editor.mockResolvedValue({} as never);
    m.personal.mockResolvedValue(HH);
    m.decide.mockResolvedValue({ kind: 'FIXED', key: 'streaming', status: 'PENDING' } as never);
  });

  const send = (method: 'POST' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = AUTH) =>
    app.inject({ method, url, headers, ...(payload !== undefined && { payload: payload as never }) });

  it('401 without credentials on every write', async () => {
    expect((await send('POST', '/review/dismissals', { kind: 'NEW', key: 'x' }, {})).statusCode).toBe(401);
    expect((await send('POST', '/review/decisions', { kind: 'FIXED', key: 'x', month: '2026-11' }, {})).statusCode).toBe(401);
    expect(m.dismiss).not.toHaveBeenCalled();
    expect(m.decide).not.toHaveBeenCalled();
  });

  it('dismiss needs EDITOR; a viewer is stopped before anything is written', async () => {
    m.editor.mockRejectedValueOnce(new ForbiddenError());
    expect((await send('POST', '/review/dismissals', { kind: 'NEW', key: 'loja nova' })).statusCode).toBe(403);
    expect(m.dismiss).not.toHaveBeenCalled();
  });

  it('dismiss and undismiss pass kind and key in the household', async () => {
    expect((await send('POST', '/review/dismissals', { kind: 'NEW', key: 'loja nova' })).statusCode).toBe(204);
    expect(m.editor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.dismiss).toHaveBeenCalledWith(expect.anything(), { householdId: HH, kind: 'NEW', key: 'loja nova' });
    const key = encodeURIComponent('a+b#c');
    expect((await send('DELETE', `/review/dismissals?householdId=${HH}&kind=DUPLICATE&key=${key}`)).statusCode).toBe(204);
    expect(m.undismiss).toHaveBeenCalledWith(expect.anything(), { householdId: HH, kind: 'DUPLICATE', key: 'a+b#c' });
  });

  it('an unknown kind or an empty key is 400', async () => {
    expect((await send('POST', '/review/dismissals', { kind: 'OTHER', key: 'x' })).statusCode).toBe(400);
    expect((await send('POST', '/review/dismissals', { kind: 'NEW', key: '' })).statusCode).toBe(400);
    expect(m.dismiss).not.toHaveBeenCalled();
  });

  it('Cancelei passes the month and endRecurrence (false when omitted) and answers the decision', async () => {
    const res = await send('POST', '/review/decisions', { kind: 'FIXED', key: 'streaming', month: '2026-11', endRecurrence: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { kind: 'FIXED', key: 'streaming', status: 'PENDING' } });
    expect(m.decide).toHaveBeenCalledWith(expect.anything(), { householdId: HH, kind: 'FIXED', key: 'streaming', month: '2026-11', endRecurrence: true });
    await send('POST', '/review/decisions', { kind: 'ANT', key: 'padaria', month: '2026-11' });
    expect(m.decide).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ endRecurrence: false }));
  });

  it('Cancelei without a valid month is 400; a viewer gets 403', async () => {
    expect((await send('POST', '/review/decisions', { kind: 'FIXED', key: 'x' })).statusCode).toBe(400);
    m.editor.mockRejectedValueOnce(new ForbiddenError());
    expect((await send('POST', '/review/decisions', { kind: 'FIXED', key: 'x', month: '2026-11' })).statusCode).toBe(403);
    expect(m.decide).not.toHaveBeenCalled();
  });

  it('undo Cancelei needs EDITOR and passes kind and key', async () => {
    expect((await send('DELETE', `/review/decisions?householdId=${HH}&kind=FIXED&key=streaming`)).statusCode).toBe(204);
    expect(m.undecide).toHaveBeenCalledWith(expect.anything(), { householdId: HH, kind: 'FIXED', key: 'streaming' });
  });

  it('reduce a category (L4) needs EDITOR and passes category, month and percent; answers the new budget', async () => {
    m.reduce.mockResolvedValue({ categoryName: 'FOOD', limitCents: 18000 } as never);
    const res = await send('POST', '/review/reductions', { categoryName: 'FOOD', month: '2026-11', percent: 10 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: { categoryName: 'FOOD', limitCents: 18000 } });
    expect(m.editor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.reduce).toHaveBeenCalledWith(expect.anything(), { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, confirmHigher: false });
    await send('POST', '/review/reductions', { categoryName: 'FOOD', month: '2026-11', percent: 10, confirmHigher: true });
    expect(m.reduce).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ confirmHigher: true }));
  });

  it('the preview is a GET for any member and never writes (dryRun)', async () => {
    m.member.mockResolvedValue({} as never);
    m.reduce.mockResolvedValue({ limitCents: 18000, currentLimitCents: 15000, higherThanCurrent: true } as never);
    const res = await app.inject({ method: 'GET', url: `/review/reductions?householdId=${HH}&categoryName=FOOD&month=2026-11&percent=10`, headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(m.member).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.editor).not.toHaveBeenCalled();
    expect(m.reduce).toHaveBeenCalledWith(expect.anything(), { householdId: HH, categoryName: 'FOOD', month: '2026-11', percent: 10, dryRun: true });
    m.reduce.mockClear();
    const empty = await app.inject({ method: 'GET', url: `/review/reductions?householdId=${HH}&categoryName=FOOD&month=2026-11&percent=`, headers: AUTH });
    expect(empty.statusCode).toBe(400);
    expect(m.reduce).not.toHaveBeenCalled();
  });

  it('reduce: percent from 0 to 90 in whole numbers, a valid month and a category; a viewer gets 403', async () => {
    for (const body of [{ categoryName: 'FOOD', month: '2026-11', percent: 95 }, { categoryName: 'FOOD', month: '2026-11', percent: -5 }, { categoryName: 'FOOD', month: '2026-11', percent: 12.5 }, { categoryName: 'FOOD', percent: 10 }, { month: '2026-11', percent: 10 }]) {
      expect((await send('POST', '/review/reductions', body)).statusCode).toBe(400);
    }
    m.editor.mockRejectedValueOnce(new ForbiddenError());
    expect((await send('POST', '/review/reductions', { categoryName: 'FOOD', month: '2026-11', percent: 10 })).statusCode).toBe(403);
    expect(m.reduce).not.toHaveBeenCalled();
  });
});
