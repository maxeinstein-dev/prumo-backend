import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { buildMonthForecast } from './month-forecast.js';
import { loadMonthForecast } from './month-forecast.loader.js';
import { dashboardRoutes } from './dashboard.routes.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async (request: { headers: Record<string, string | undefined> }) => {
    if (!request.headers.authorization) throw new (await import('../../shared/errors/app-error.js')).UnauthorizedError();
  },
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
}));
vi.mock('./month-forecast.loader.js', () => ({ loadMonthForecast: vi.fn(), MAX_FORECAST_MONTHS: 12 }));
vi.mock('./dashboard.service.js', () => ({}));

const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AUTH = { authorization: 'Bearer test' };

const m = { member: vi.mocked(requireHouseholdMember), personal: vi.mocked(ensurePersonalHousehold), load: vi.mocked(loadMonthForecast) };

// Invented data only.
const sample = () => ({
  currency: 'BRL',
  from: '2027-04',
  ...buildMonthForecast({
    from: '2027-04',
    months: 1,
    today: '2026-12-14',
    posted: new Map(),
    outsideCash: [{ date: '2027-04-01', description: 'Food card', amountCents: 25000, source: 'payroll', certainty: 'estimated', sourceId: 'e1', accountId: 'a', payrollKind: 'benefit', outsideCash: true }],
    paidByOthers: [{ date: '2027-04-12', description: 'Internet', amountCents: -6000, source: 'recurrence', certainty: 'expected', sourceId: 'r9', accountId: 'a' }],
    unassignedInvoices: [{ accountId: 'c', accountName: 'Card X', month: '2027-03', dueDate: '2027-04-08', amountCents: 12000, reason: 'no_payer_account' }],
    events: [
      { date: '2027-04-05', description: 'Salary', amountCents: 300000, source: 'recurrence', certainty: 'expected', sourceId: 'r1', accountId: 'a', payrollKind: 'salary' },
      { date: '2027-04-15', description: 'Fatura Card', amountCents: -55000, source: 'invoice', certainty: 'estimated', sourceId: 'c1', accountId: 'a', invoiceMonth: '2027-03' },
      { date: '2027-04-15', description: 'Guardar: Emergency', amountCents: -50000, source: 'reserve', certainty: 'expected', sourceId: 'g1', accountId: 'a' },
    ],
  }),
});

describe('GET /dashboard/month-forecast', () => {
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
    m.load.mockResolvedValue(sample() as never);
  });
  const get = (qs: string, headers: Record<string, string> = AUTH) => app.inject({ method: 'GET', url: `/dashboard/month-forecast${qs}`, headers });

  it('answers 401 without credentials, before anything else', async () => {
    expect((await get(`?householdId=${HH}`, {})).statusCode).toBe(401);
    expect(m.load).not.toHaveBeenCalled();
  });

  it('checks the membership, defaults to 12 months and returns every field of the month (the schema would drop unknown keys)', async () => {
    const res = await get(`?householdId=${HH}&from=2027-04`);
    expect(res.statusCode).toBe(200);
    expect(m.member).toHaveBeenCalledWith(expect.anything(), HH);
    expect(m.load).toHaveBeenCalledWith({ householdId: HH, from: '2027-04', months: 12, locale: 'pt-BR' });
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ currency: 'BRL', from: '2027-04' });
    const april = body.data.months[0];
    expect(april).toMatchObject({ month: '2027-04', leftover: 2450, afterSaving: 1950, posted: { income: 0, expense: 0 } });
    expect(april.receive.total).toBe(3000);
    expect(april.receive.lines).toContainEqual({ kind: 'benefit', description: 'Food card', date: '2027-04-01', amount: 250, certainty: 'estimated', sourceId: 'e1', invoiceMonth: null, inTotal: false });
    expect(april.pay.lines[0]).toEqual({ kind: 'invoice', description: 'Fatura Card', date: '2027-04-15', amount: 550, certainty: 'estimated', sourceId: 'c1', invoiceMonth: '2027-03', inTotal: true });
    expect(april.save.total).toBe(500);
    expect(april.paidByOthers).toMatchObject({ total: 60 });
    expect(april.unassignedInvoices).toEqual([{ accountName: 'Card X', dueDate: '2027-04-08', invoiceMonth: '2027-03', amount: 120, reason: 'no_payer_account' }]);
  });

  it('passes the months through; more than 12, less than 1 or a bad month is 400 and nothing is loaded', async () => {
    await get(`?householdId=${HH}&from=2027-04&months=3`);
    expect(m.load).toHaveBeenCalledWith({ householdId: HH, from: '2027-04', months: 3, locale: 'pt-BR' });
    m.load.mockClear();
    for (const qs of ['&months=13', '&months=0', '&months=abc', '&from=2027-13', '&from=abril']) {
      expect((await get(`?householdId=${HH}${qs}`)).statusCode).toBe(400);
    }
    expect(m.load).not.toHaveBeenCalled();
  });

  it('without a household it uses the personal one', async () => {
    await get('?months=1');
    expect(m.personal).toHaveBeenCalled();
    expect(m.load).toHaveBeenCalledWith({ householdId: HH, from: undefined, months: 1, locale: 'pt-BR' });
  });
});
