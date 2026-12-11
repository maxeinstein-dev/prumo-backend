import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { dashboardRoutes } from './dashboard.routes.js';
import { loadHomeSummary } from './home-summary.loader.js';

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
vi.mock('./home-summary.loader.js', () => ({ loadHomeSummary: vi.fn() }));
vi.mock('./income-split.loader.js', () => ({ loadIncomeSplit: vi.fn() }));
vi.mock('./month-close.js', () => ({ loadMonthClose: vi.fn(), saveMonthClosing: vi.fn() }));
vi.mock('./cash-flow.loader.js', () => ({ loadCashFlow: vi.fn() }));
vi.mock('./net-worth.loader.js', () => ({ loadNetWorth: vi.fn() }));
vi.mock('./dashboard.service.js', () => ({}));

const HH = '11111111-1111-4111-8111-111111111111';
const AUTH = { authorization: 'Bearer test' };
const m = { member: vi.mocked(requireHouseholdMember), personal: vi.mocked(ensurePersonalHousehold), load: vi.mocked(loadHomeSummary) };
const sample = {
  month: '2026-12',
  elapsedPercent: 32,
  savings: { savedCents: 20000, goalCents: null, accumulatedCents: 105000, estimated: false },
  watch: {
    items: [{ kind: 'DUPLICATE', key: 'd1', label: 'Mercado Exemplo', cents: 5730 }],
    categories: [{ categoryName: 'FOOD', state: 'over', paidCents: 11000, forecastCents: 12000, limitCents: 10000, pacePercent: null }],
  },
};

describe('GET /dashboard/home (P27 L2)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(dashboardRoutes, { prefix: '/dashboard' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    m.member.mockResolvedValue({} as never);
    m.personal.mockResolvedValue(HH);
    m.load.mockResolvedValue(sample as never);
  });
  const get = (qs: string, headers: Record<string, string> = AUTH) => app.inject({ method: 'GET', url: `/dashboard/home${qs}`, headers });

  it('answers 401 without credentials', async () => {
    expect((await get('?month=2026-12', {})).statusCode).toBe(401);
    expect(m.load).not.toHaveBeenCalled();
  });

  it('checks the membership and returns the summary in the envelope, nulls kept', async () => {
    const res = await get(`?householdId=${HH}&month=2026-12`);
    expect(res.statusCode).toBe(200);
    expect(m.member).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.load).toHaveBeenCalledWith(expect.objectContaining({ householdId: HH, month: '2026-12' }));
    expect(res.json()).toEqual({ success: true, data: sample });
  });

  it('keeps the invoice month, due date and state of each card in cardDebt (the screens name the invoice by them)', async () => {
    const cardDebt = {
      totalCents: 90000, currentInvoiceCents: 30000, currentInvoiceAmountCents: 30000, previousOpenCents: 0, installmentInvoices: 2, lastMonth: '2027-03',
      cards: [{ accountId: 'c1', name: 'Cartao Exemplo', totalCents: 90000, currentInvoiceCents: 30000, currentInvoiceMonth: '2027-02', dueDate: '2027-02-10', state: 'open' }],
    };
    m.load.mockResolvedValue({ ...sample, cardDebt } as never);
    const res = await get(`?householdId=${HH}&month=2026-12`);
    expect(res.json().data.cardDebt).toEqual(cardDebt);
  });

  it('passes today as a local date (YYYY-MM-DD) for the pace of the month', async () => {
    await get(`?householdId=${HH}&month=2026-12`);
    expect(m.load.mock.calls[0]![0].today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('uses the personal household when none is given', async () => {
    await get('?month=2026-12');
    expect(m.load).toHaveBeenCalledWith(expect.objectContaining({ householdId: HH }));
  });

  it('refuses a month out of shape and a household the user is not in', async () => {
    expect((await get('?month=12-2026')).statusCode).toBe(400);
    m.member.mockRejectedValue(new ForbiddenError('no'));
    expect((await get(`?householdId=${HH}&month=2026-12`)).statusCode).toBe(403);
    expect(m.load).not.toHaveBeenCalled();
  });
});
