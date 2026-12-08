import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { errorHandler } from '../../shared/errors/error-handler.js';
import { ForbiddenError, NotFoundError } from '../../shared/errors/app-error.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { investmentRoutes } from './investments.routes.js';
import * as service from './investments.service.js';
import { loadPortfolio } from './portfolio.loader.js';
import { loadPortfolioEvolution } from './portfolio-evolution.loader.js';
import { loadPortfolioIncome } from './portfolio-income.loader.js';
import { loadPortfolioBenchmarks } from './portfolio-benchmarks.loader.js';
import { loadOfferComparison } from './fixed-income-rates.loader.js';
import { getAllocation, replaceAllocation } from './allocation.js';
import { saveManualQuote } from './manual-quote.js';
import { loadContribution } from './contribution.loader.js';
import * as ratings from './ratings.service.js';
import * as study from './study.service.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(),
  getUserByFirebaseUid: vi.fn(),
}));
vi.mock('./investments.service.js', () => ({
  loadAccount: vi.fn(),
  loadPosition: vi.fn(),
  listPositions: vi.fn(),
  createPosition: vi.fn(),
  getPositionDetail: vi.fn(),
  updatePosition: vi.fn(),
  createMovement: vi.fn(),
  deleteMovement: vi.fn(),
}));

vi.mock('./portfolio.loader.js', () => ({ loadPortfolio: vi.fn() }));
vi.mock('./portfolio-evolution.loader.js', () => ({ loadPortfolioEvolution: vi.fn() }));
vi.mock('./portfolio-income.loader.js', () => ({ loadPortfolioIncome: vi.fn() }));
vi.mock('./portfolio-benchmarks.loader.js', () => ({ loadPortfolioBenchmarks: vi.fn() }));
vi.mock('./fixed-income-rates.loader.js', () => ({ loadOfferComparison: vi.fn() }));
vi.mock('./allocation.js', () => ({ getAllocation: vi.fn(), replaceAllocation: vi.fn() }));
vi.mock('./manual-quote.js', () => ({ saveManualQuote: vi.fn() }));
vi.mock('./contribution.loader.js', () => ({ loadContribution: vi.fn() }));
vi.mock('./study.service.js', () => ({ createStudyAsset: vi.fn(), listStudyAssets: vi.fn(), removeStudyAsset: vi.fn() }));
vi.mock('./ratings.service.js', () => ({
  getRatingQuestions: vi.fn(),
  replaceRatingQuestions: vi.fn(),
  getPositionRating: vi.fn(),
  savePositionRating: vi.fn(),
  registerContribution: vi.fn(),
  listContributions: vi.fn(),
}));

// Invented data only.
const HH = '44444444-4444-4444-8444-444444444444';
const ACC = '11111111-1111-4111-8111-111111111111';
const POS = '22222222-2222-4222-8222-222222222222';
const MOV = '33333333-3333-4333-8333-333333333333';
let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  app.setErrorHandler(errorHandler);
  await app.register(investmentRoutes, { prefix: '/investments' });
  await app.ready();
});
afterAll(() => app.close());
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(service.loadAccount).mockResolvedValue({ id: ACC, householdId: 'hh-1' } as never);
  vi.mocked(service.loadPosition).mockResolvedValue({ id: POS, householdId: 'hh-1', account: { householdId: 'hh-1' } } as never);
  vi.mocked(service.listPositions).mockResolvedValue({ summary: {}, positions: [] } as never);
  vi.mocked(service.createPosition).mockResolvedValue({ id: POS } as never);
  vi.mocked(service.getPositionDetail).mockResolvedValue({ id: POS, movements: [] } as never);
  vi.mocked(service.updatePosition).mockResolvedValue({ id: POS } as never);
  vi.mocked(service.createMovement).mockResolvedValue({ movement: { id: MOV }, position: { id: POS } } as never);
  vi.mocked(service.deleteMovement).mockResolvedValue({ position: { id: POS } } as never);
});

const stockBody = { kind: 'STOCK_EXCHANGE', ticker: 'test11', name: 'Fundo Exemplo', opening: { date: '2026-01-10', quantity: 10, amount: 1000 } };

describe('GET /investments/portfolio (carteira L2)', () => {
  beforeEach(() => {
    vi.mocked(loadPortfolio).mockResolvedValue({ asOf: '2026-12-07', since: null, summary: { valueCents: 0 }, groups: [] } as never);
    vi.mocked(ensurePersonalHousehold).mockResolvedValue('hh-personal');
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'OWNER' } as never);
  });

  it('answers the portfolio of the household asked, for any member', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { asOf: '2026-12-07', summary: { valueCents: 0 }, groups: [] } });
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(requireEditor).not.toHaveBeenCalled();
    expect(loadPortfolio).toHaveBeenCalledWith({ householdId: HH, accountId: undefined, ownerUserId: 'user-1' });
  });
  it('by default the portfolio is the one of who asks; another member or the whole household can be asked', async () => {
    await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}&owner=${ACC}` });
    expect(loadPortfolio).toHaveBeenLastCalledWith({ householdId: HH, accountId: undefined, ownerUserId: ACC });
    await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}&owner=all` });
    expect(loadPortfolio).toHaveBeenLastCalledWith({ householdId: HH, accountId: undefined, ownerUserId: undefined });
    const bad = await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}&owner=eu` });
    expect(bad.statusCode).toBe(400);
  });
  it('without a household it uses the personal one', async () => {
    const res = await app.inject({ method: 'GET', url: '/investments/portfolio' });
    expect(res.statusCode).toBe(200);
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), 'hh-personal');
    expect(loadPortfolio).toHaveBeenCalledWith({ householdId: 'hh-personal', accountId: undefined, ownerUserId: 'user-1' });
  });
  it('passes the account filter on', async () => {
    await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}&accountId=${ACC}` });
    expect(loadPortfolio).toHaveBeenCalledWith({ householdId: HH, accountId: ACC, ownerUserId: 'user-1' });
  });
  it('a household the user is not a member of is refused before anything is read', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}` });
    expect(res.statusCode).toBe(403);
    expect(loadPortfolio).not.toHaveBeenCalled();
  });
  it('a malformed id is a 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/investments/portfolio?householdId=abc' });
    expect(res.statusCode).toBe(400);
    expect(loadPortfolio).not.toHaveBeenCalled();
  });
  it('the day of the figures cannot be chosen from outside: an unknown parameter is refused', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio?householdId=${HH}&asOf=2020-01-01` });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /investments/portfolio/evolution (carteira L3)', () => {
  beforeEach(() => {
    vi.mocked(loadPortfolioEvolution).mockResolvedValue({ granularity: 'month', short: false, points: [], returns: {} } as never);
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'OWNER' } as never);
  });

  it('defaults: the portfolio of who asks, every class, 12 months', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio/evolution?householdId=${HH}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { granularity: 'month', points: [] } });
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(loadPortfolioEvolution).toHaveBeenCalledWith({ householdId: HH, accountId: undefined, ownerUserId: 'user-1', assetClass: undefined, period: '12m' });
  });
  it('passes the class, the period, the account and the owner on', async () => {
    await app.inject({ method: 'GET', url: `/investments/portfolio/evolution?householdId=${HH}&class=REAL_ESTATE_FUND&period=30d&accountId=${ACC}&owner=all` });
    expect(loadPortfolioEvolution).toHaveBeenCalledWith({ householdId: HH, accountId: ACC, ownerUserId: undefined, assetClass: 'REAL_ESTATE_FUND', period: '30d' });
  });
  it('an unknown class or period, or any other parameter, is a 400 and nothing is read', async () => {
    for (const q of ['class=CRYPTO', 'period=3m', 'today=2020-01-01']) {
      const res = await app.inject({ method: 'GET', url: `/investments/portfolio/evolution?householdId=${HH}&${q}` });
      expect(res.statusCode).toBe(400);
    }
    expect(loadPortfolioEvolution).not.toHaveBeenCalled();
  });
  it('a household the user is not a member of is refused before anything is read', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio/evolution?householdId=${HH}` });
    expect(res.statusCode).toBe(403);
    expect(loadPortfolioEvolution).not.toHaveBeenCalled();
  });
});

describe('GET /investments/portfolio/income (carteira L13)', () => {
  beforeEach(() => {
    vi.mocked(loadPortfolioIncome).mockResolvedValue({ months: [], map: { months: [], rows: [] }, last12m: { totalCents: 0, averageCents: 0, best: null } } as never);
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'VIEWER' } as never);
  });

  it('defaults: the income of who asks, every class, 12 months; any member reads it', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio/income?householdId=${HH}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { months: [], last12m: { totalCents: 0 } } });
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(requireEditor).not.toHaveBeenCalled();
    expect(loadPortfolioIncome).toHaveBeenCalledWith({ householdId: HH, accountId: undefined, ownerUserId: 'user-1', assetClass: undefined, period: '12m' });
  });
  it('passes the class, the period, the account and the owner on', async () => {
    await app.inject({ method: 'GET', url: `/investments/portfolio/income?householdId=${HH}&class=FIXED_INCOME&period=start&accountId=${ACC}&owner=all` });
    expect(loadPortfolioIncome).toHaveBeenCalledWith({ householdId: HH, accountId: ACC, ownerUserId: undefined, assetClass: 'FIXED_INCOME', period: 'start' });
  });
  it('an unknown class or period (30 days has no months), or any other parameter, is a 400 and nothing is read', async () => {
    for (const q of ['class=CRYPTO', 'period=30d', 'period=3m', 'today=2020-01-01']) {
      const res = await app.inject({ method: 'GET', url: `/investments/portfolio/income?householdId=${HH}&${q}` });
      expect(res.statusCode).toBe(400);
    }
    expect(loadPortfolioIncome).not.toHaveBeenCalled();
  });
  it('a household the user is not a member of is refused before anything is read', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio/income?householdId=${HH}` });
    expect(res.statusCode).toBe(403);
    expect(loadPortfolioIncome).not.toHaveBeenCalled();
  });
});

describe('GET /investments/portfolio/benchmarks (carteira L14)', () => {
  beforeEach(() => {
    vi.mocked(loadPortfolioBenchmarks).mockResolvedValue({ asOf: '2026-12-07', total: { last12m: null }, byClass: [], ifixAvailable: false } as never);
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'OWNER' } as never);
  });

  it('the portfolio of who asks against the indexes, by default', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio/benchmarks?householdId=${HH}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { byClass: [], ifixAvailable: false } });
    expect(loadPortfolioBenchmarks).toHaveBeenCalledWith({ householdId: HH, accountId: undefined, ownerUserId: 'user-1' });
  });
  it('passes the account and the owner on', async () => {
    await app.inject({ method: 'GET', url: `/investments/portfolio/benchmarks?householdId=${HH}&accountId=${ACC}&owner=all` });
    expect(loadPortfolioBenchmarks).toHaveBeenCalledWith({ householdId: HH, accountId: ACC, ownerUserId: undefined });
  });
  it('any other parameter is a 400, and a household of someone else a 403, before anything is read', async () => {
    const bad = await app.inject({ method: 'GET', url: `/investments/portfolio/benchmarks?householdId=${HH}&today=2020-01-01` });
    expect(bad.statusCode).toBe(400);
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: 'GET', url: `/investments/portfolio/benchmarks?householdId=${HH}` });
    expect(res.statusCode).toBe(403);
    expect(loadPortfolioBenchmarks).not.toHaveBeenCalled();
  });
});

describe('the allocation plan (carteira L4)', () => {
  const OTHER_USER = '55555555-5555-4555-8555-555555555555';
  const targets = [
    { assetClass: 'FIXED_INCOME', percent: 55 },
    { assetClass: 'REAL_ESTATE_FUND', percent: 45 },
  ];
  beforeEach(() => {
    vi.mocked(getAllocation).mockResolvedValue({ ownerUserId: 'user-1', targets: [] } as never);
    vi.mocked(replaceAllocation).mockResolvedValue({ ownerUserId: 'user-1', targets } as never);
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'VIEWER' } as never);
    vi.mocked(requireEditor).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'EDITOR' } as never);
  });

  it('GET reads the plan of who asks, or of another member', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/allocation?householdId=${HH}` });
    expect(res.statusCode).toBe(200);
    expect(getAllocation).toHaveBeenLastCalledWith(HH, 'user-1');
    await app.inject({ method: 'GET', url: `/investments/allocation?householdId=${HH}&owner=${OTHER_USER}` });
    expect(getAllocation).toHaveBeenLastCalledWith(HH, OTHER_USER);
  });

  it('PUT replaces the plan of who asks; needs an editor', async () => {
    const res = await app.inject({ method: 'PUT', url: `/investments/allocation?householdId=${HH}`, payload: { targets } });
    expect(res.statusCode).toBe(200);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(replaceAllocation).toHaveBeenCalledWith(HH, 'user-1', targets);
  });

  it("an editor cannot change another member's plan; the owner of the household can", async () => {
    const refused = await app.inject({ method: 'PUT', url: `/investments/allocation?householdId=${HH}&owner=${OTHER_USER}`, payload: { targets } });
    expect(refused.statusCode).toBe(403);
    expect(replaceAllocation).not.toHaveBeenCalled();
    vi.mocked(requireEditor).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'OWNER' } as never);
    const ok = await app.inject({ method: 'PUT', url: `/investments/allocation?householdId=${HH}&owner=${OTHER_USER}`, payload: { targets } });
    expect(ok.statusCode).toBe(200);
    expect(replaceAllocation).toHaveBeenCalledWith(HH, OTHER_USER, targets);
  });

  it('a body that is not a list of classes and percents is a 400', async () => {
    for (const payload of [{}, { targets: [{ assetClass: 'CRYPTO', percent: 100 }] }, { targets: [{ assetClass: 'STOCK', percent: 'cem' }] }, { targets, extra: 1 }]) {
      const res = await app.inject({ method: 'PUT', url: `/investments/allocation?householdId=${HH}`, payload });
      expect(res.statusCode).toBe(400);
    }
    expect(replaceAllocation).not.toHaveBeenCalled();
  });

  it('a household the user is not in is refused before anything is read or written', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError('no'));
    expect((await app.inject({ method: 'GET', url: `/investments/allocation?householdId=${HH}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `/investments/allocation?householdId=${HH}`, payload: { targets } })).statusCode).toBe(403);
    expect(getAllocation).not.toHaveBeenCalled();
    expect(replaceAllocation).not.toHaveBeenCalled();
  });
});

describe('how much to buy (carteira L16)', () => {
  const OTHER_USER = '55555555-5555-4555-8555-555555555555';
  beforeEach(() => {
    vi.mocked(loadContribution).mockResolvedValue({ hasPlan: true, budgetCents: null, amountCents: 0, classes: [] } as never);
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'VIEWER' } as never);
  });

  it('splits the contribution of who asks, or of another member; without an amount the budget fills it in', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/allocation/contribution?householdId=${HH}&amountCents=100000` });
    expect(res.statusCode).toBe(200);
    expect(loadContribution).toHaveBeenLastCalledWith({ householdId: HH, ownerUserId: 'user-1', amountCents: 100000 });
    await app.inject({ method: 'GET', url: `/investments/allocation/contribution?householdId=${HH}&owner=${OTHER_USER}` });
    expect(loadContribution).toHaveBeenLastCalledWith({ householdId: HH, ownerUserId: OTHER_USER, amountCents: undefined });
  });

  it('an amount that is not whole cents from zero up is a 400, and a household of someone else a 403, before anything is read', async () => {
    for (const amount of ['-1', '10.5', 'mil', '100000000000000']) {
      const res = await app.inject({ method: 'GET', url: `/investments/allocation/contribution?householdId=${HH}&amountCents=${amount}` });
      expect(res.statusCode).toBe(400);
    }
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    expect((await app.inject({ method: 'GET', url: `/investments/allocation/contribution?householdId=${HH}` })).statusCode).toBe(403);
    expect(loadContribution).not.toHaveBeenCalled();
  });
});

describe('ratings, questions and registered contributions (carteira L16b)', () => {
  const OTHER_USER = '55555555-5555-4555-8555-555555555555';
  const Q = '66666666-6666-4666-8666-666666666666';
  beforeEach(() => {
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'VIEWER' } as never);
    vi.mocked(requireEditor).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'EDITOR' } as never);
    vi.mocked(service.loadPosition).mockResolvedValue({ id: POS, householdId: HH } as never);
    for (const fn of Object.values(ratings)) vi.mocked(fn as () => unknown).mockResolvedValue({} as never);
    vi.mocked(ratings.listContributions).mockResolvedValue([]);
  });

  it('GET and PUT the questions of who asks; PUT needs an editor and a type that can be planned', async () => {
    expect((await app.inject({ method: 'GET', url: `/investments/rating-questions?householdId=${HH}` })).statusCode).toBe(200);
    expect(ratings.getRatingQuestions).toHaveBeenCalledWith(HH, 'user-1');
    const payload = { assetClass: 'REAL_ESTATE_FUND', questions: [{ text: 'Tem mais de 10 imóveis?' }, { id: Q, text: 'Vacância baixa?' }] };
    expect((await app.inject({ method: 'PUT', url: `/investments/rating-questions?householdId=${HH}`, payload })).statusCode).toBe(200);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(ratings.replaceRatingQuestions).toHaveBeenCalledWith(HH, 'user-1', 'REAL_ESTATE_FUND', payload.questions);
    const bad = await app.inject({ method: 'PUT', url: `/investments/rating-questions?householdId=${HH}`, payload: { assetClass: 'OTHER', questions: [] } });
    expect(bad.statusCode).toBe(400);
  });

  it("an editor cannot change another member's questions or contributions; the owner of the household can", async () => {
    const payload = { assetClass: 'STOCK', questions: [] };
    expect((await app.inject({ method: 'PUT', url: `/investments/rating-questions?householdId=${HH}&owner=${OTHER_USER}`, payload })).statusCode).toBe(403);
    expect(ratings.replaceRatingQuestions).not.toHaveBeenCalled();
    vi.mocked(requireEditor).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'OWNER' } as never);
    expect((await app.inject({ method: 'PUT', url: `/investments/rating-questions?householdId=${HH}&owner=${OTHER_USER}`, payload })).statusCode).toBe(200);
    expect(ratings.replaceRatingQuestions).toHaveBeenCalledWith(HH, OTHER_USER, 'STOCK', []);
  });

  it('GET and PUT the rating of an asset, in the household of the asset; a rating out of 0..10 or not whole is a 400', async () => {
    expect((await app.inject({ method: 'GET', url: `/investments/positions/${POS}/rating` })).statusCode).toBe(200);
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(ratings.getPositionRating).toHaveBeenCalledWith({ id: POS, householdId: HH }, 'user-1');
    const payload = { rating: 7, answers: [{ questionId: Q, yes: true }] };
    expect((await app.inject({ method: 'PUT', url: `/investments/positions/${POS}/rating`, payload })).statusCode).toBe(200);
    expect(ratings.savePositionRating).toHaveBeenCalledWith({ id: POS, householdId: HH }, 'user-1', payload);
    for (const body of [{ rating: 11 }, { rating: 2.5 }, { rating: -1 }, {}, { answers: [{ questionId: 'x', yes: true }] }]) {
      expect((await app.inject({ method: 'PUT', url: `/investments/positions/${POS}/rating`, payload: body })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'PUT', url: `/investments/positions/${POS}/rating`, payload: { rating: null } })).statusCode).toBe(200);
  });

  it('POST registers the purchases and the contribution of who asks (editor); GET lists the history', async () => {
    const payload = {
      date: '2026-12-07',
      amountCents: 100000,
      split: [{ assetClass: 'REAL_ESTATE_FUND', amountCents: 100000 }],
      purchases: [{ positionId: POS, quantity: 2, amountCents: 18200 }],
    };
    const res = await app.inject({ method: 'POST', url: `/investments/allocation/contributions?householdId=${HH}`, payload });
    expect(res.statusCode).toBe(201);
    expect(ratings.registerContribution).toHaveBeenCalledWith(HH, 'user-1', payload);
    expect((await app.inject({ method: 'GET', url: `/investments/allocation/contributions?householdId=${HH}` })).statusCode).toBe(200);
    expect(ratings.listContributions).toHaveBeenCalledWith(HH, 'user-1');
    for (const bad of [{ ...payload, date: '07/12/2026' }, { ...payload, amountCents: 0 }, { ...payload, purchases: [{ positionId: POS, quantity: 2, amountCents: 1.5 }] }]) {
      expect((await app.inject({ method: 'POST', url: `/investments/allocation/contributions?householdId=${HH}`, payload: bad })).statusCode).toBe(400);
    }
  });

  it('a household the user is not in is refused before anything is read or written', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no')).mockRejectedValueOnce(new ForbiddenError('no'));
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError('no'));
    expect((await app.inject({ method: 'GET', url: `/investments/rating-questions?householdId=${HH}` })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `/investments/positions/${POS}/rating`, payload: { rating: 3 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/investments/allocation/contributions?householdId=${HH}` })).statusCode).toBe(403);
    expect(ratings.getRatingQuestions).not.toHaveBeenCalled();
    expect(ratings.savePositionRating).not.toHaveBeenCalled();
    expect(ratings.listContributions).not.toHaveBeenCalled();
  });
});

describe('reading', () => {
  it('lists the positions of an account for any member, in the household of the account', async () => {
    const res = await app.inject({ method: 'GET', url: `/investments/accounts/${ACC}/positions?includeClosed=true` });
    expect(res.statusCode).toBe(200);
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), 'hh-1');
    expect(requireEditor).not.toHaveBeenCalled();
    expect(service.listPositions).toHaveBeenCalledWith(expect.objectContaining({ id: ACC }), { includeClosed: true });
  });
  it('an account of another household is refused before anything is read', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: 'GET', url: `/investments/accounts/${ACC}/positions` });
    expect(res.statusCode).toBe(403);
    expect(service.listPositions).not.toHaveBeenCalled();
  });
  it('an unknown account is 404', async () => {
    vi.mocked(service.loadAccount).mockRejectedValueOnce(new NotFoundError('Account'));
    const res = await app.inject({ method: 'GET', url: `/investments/accounts/${ACC}/positions` });
    expect(res.statusCode).toBe(404);
  });
  it('the detail of a position of another household is refused', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: 'GET', url: `/investments/positions/${POS}` });
    expect(res.statusCode).toBe(403);
    expect(service.getPositionDetail).not.toHaveBeenCalled();
  });
  it('a malformed id is 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/investments/positions/not-a-uuid' });
    expect(res.statusCode).toBe(400);
  });
});

describe('writing needs the editor role of the household that owns the account or position', () => {
  it.each([
    ['POST', `/investments/accounts/${ACC}/positions`, stockBody],
    ['PATCH', `/investments/positions/${POS}`, { name: 'Outro nome' }],
    ['POST', `/investments/positions/${POS}/movements`, { type: 'INCOME', date: '2026-02-10', amount: 5 }],
    ['DELETE', `/investments/positions/${POS}/movements/${MOV}`, undefined],
    ['POST', `/investments/positions/${POS}/quote`, { date: '2026-02-10', close: 10 }],
  ])('%s %s: a viewer gets 403 and nothing is written', async (method, url, payload) => {
    vi.mocked(requireEditor).mockRejectedValueOnce(new ForbiddenError('no'));
    const res = await app.inject({ method: method as 'POST', url, payload: payload as object });
    expect(res.statusCode).toBe(403);
    expect(service.createPosition).not.toHaveBeenCalled();
    expect(service.updatePosition).not.toHaveBeenCalled();
    expect(service.createMovement).not.toHaveBeenCalled();
    expect(service.deleteMovement).not.toHaveBeenCalled();
    expect(saveManualQuote).not.toHaveBeenCalled();
  });

  it('creating answers 201 and upper-cases the ticker', async () => {
    const res = await app.inject({ method: 'POST', url: `/investments/accounts/${ACC}/positions`, payload: stockBody });
    expect(res.statusCode).toBe(201);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), 'hh-1');
    expect(service.createPosition).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ticker: 'TEST11' }));
  });

  it('a movement answers 201', async () => {
    const res = await app.inject({ method: 'POST', url: `/investments/positions/${POS}/movements`, payload: { type: 'BUY', date: '2026-02-10', quantity: 1, amount: 120 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.movement.id).toBe(MOV);
  });
});

describe('validation (strict): nothing reaches the service', () => {
  const post = (payload: unknown) => app.inject({ method: 'POST', url: `/investments/positions/${POS}/movements`, payload: payload as object });
  it.each([
    ['unknown field', { type: 'BUY', date: '2026-02-10', quantity: 1, amount: 120, balance: 5 }],
    ['unknown type', { type: 'DIVIDEND', date: '2026-02-10', amount: 5 }],
    ['null amount', { type: 'INCOME', date: '2026-02-10', amount: null }],
    ['amount with three decimals', { type: 'INCOME', date: '2026-02-10', amount: 1.005 }],
    ['negative amount', { type: 'INCOME', date: '2026-02-10', amount: -1 }],
    ['zero amount', { type: 'INCOME', date: '2026-02-10', amount: 0 }],
    ['quantity with seven decimals', { type: 'BUY', date: '2026-02-10', quantity: 0.0000001, amount: 1 }],
    ['future date', { type: 'INCOME', date: '2999-01-01', amount: 5 }],
    ['impossible date', { type: 'INCOME', date: '2026-02-30', amount: 5 }],
    ['hex string as amount', { type: 'INCOME', date: '2026-02-10', amount: '0x10' }],
  ])('rejects %s', async (_label, payload) => {
    const res = await post(payload);
    expect(res.statusCode).toBe(400);
    expect(service.createMovement).not.toHaveBeenCalled();
  });

  it('a numeric string is accepted as an amount', async () => {
    const res = await post({ type: 'INCOME', date: '2026-02-10', amount: '5.25' });
    expect(res.statusCode).toBe(201);
    expect(service.createMovement).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ amount: 5.25 }));
  });

  it('a position with an unknown indexer or an empty update is 400', async () => {
    const a = await app.inject({ method: 'POST', url: `/investments/accounts/${ACC}/positions`, payload: { kind: 'FIXED_INCOME', name: 'CDB Exemplo', indexer: 'DOLAR', rate: 100 } });
    const b = await app.inject({ method: 'PATCH', url: `/investments/positions/${POS}`, payload: {} });
    expect(a.statusCode).toBe(400);
    expect(b.statusCode).toBe(400);
    expect(service.createPosition).not.toHaveBeenCalled();
    expect(service.updatePosition).not.toHaveBeenCalled();
  });
});

describe('POST /investments/positions/:positionId/quote (carteira L8)', () => {
  const post = (payload: unknown) => app.inject({ method: 'POST', url: `/investments/positions/${POS}/quote`, payload: payload as object });
  beforeEach(() => {
    vi.mocked(saveManualQuote).mockResolvedValue({ ticker: 'TEST11', date: '2026-02-10', close: 10.5, source: 'manual' } as never);
  });

  it('an editor of the household of the position saves the typed close', async () => {
    const res = await post({ date: '2026-02-10', close: '10.5' });
    expect(res.statusCode).toBe(200);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), 'hh-1');
    expect(saveManualQuote).toHaveBeenCalledWith(expect.objectContaining({ id: POS }), { date: '2026-02-10', close: 10.5 });
    expect(res.json()).toEqual({ success: true, data: { ticker: 'TEST11', date: '2026-02-10', close: 10.5, source: 'manual' } });
  });

  it('accepts six decimal places', async () => {
    const res = await post({ date: '2026-02-10', close: 0.123456 });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ['future date', { date: '2999-01-01', close: 10 }],
    ['impossible date', { date: '2026-02-30', close: 10 }],
    ['zero close', { date: '2026-02-10', close: 0 }],
    ['negative close', { date: '2026-02-10', close: -1 }],
    ['null close', { date: '2026-02-10', close: null }],
    ['seven decimal places', { date: '2026-02-10', close: 0.1234567 }],
    ['no date', { close: 10 }],
    ['unknown field', { date: '2026-02-10', close: 10, source: 'brapi' }],
  ])('rejects %s and saves nothing', async (_label, payload) => {
    const res = await post(payload);
    expect(res.statusCode).toBe(400);
    expect(saveManualQuote).not.toHaveBeenCalled();
  });
});

describe('POST /investments/fixed-income/compare (carteira L18)', () => {
  const offers = [
    { product: 'CDB', indexer: 'CDI', rate: 112, days: 730, amount: 1000 },
    { product: 'LCI', indexer: 'CDI', rate: 98, days: 730, amount: 1000 },
  ];

  it('compares two or three offers, amounts in reais turned into cents', async () => {
    vi.mocked(loadOfferComparison).mockResolvedValue({ offers: [], bestIndex: 0, cdiDate: '2026-12-04' } as never);
    const res = await app.inject({ method: 'POST', url: '/investments/fixed-income/compare', payload: { offers } });
    expect(res.statusCode).toBe(200);
    expect(loadOfferComparison).toHaveBeenCalledWith([
      { product: 'CDB', indexer: 'CDI', rate: 112, days: 730, amountCents: 100000 },
      { product: 'LCI', indexer: 'CDI', rate: 98, days: 730, amountCents: 100000 },
    ]);
  });

  it('refuses one offer alone, four, a zero amount or an unknown product', async () => {
    for (const bad of [offers.slice(0, 1), [...offers, ...offers], [{ ...offers[0], amount: 0 }, offers[1]], [{ ...offers[0], product: 'POUPANCA' }, offers[1]]]) {
      const res = await app.inject({ method: 'POST', url: '/investments/fixed-income/compare', payload: { offers: bad } });
      expect(res.statusCode).toBe(400);
    }
    expect(loadOfferComparison).not.toHaveBeenCalled();
  });
});

describe('study list (carteira L20)', () => {
  const OTHER_USER = '55555555-5555-4555-8555-555555555555';
  beforeEach(() => {
    vi.mocked(requireHouseholdMember).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'VIEWER' } as never);
    vi.mocked(requireEditor).mockResolvedValue({ memberId: 'm-1', householdId: HH, userId: 'user-1', role: 'EDITOR' } as never);
    vi.mocked(study.listStudyAssets).mockResolvedValue({ ownerUserId: 'user-1', assets: [] } as never);
    vi.mocked(study.createStudyAsset).mockResolvedValue({ positionId: POS } as never);
    vi.mocked(study.removeStudyAsset).mockResolvedValue(undefined);
  });

  it('GET lists the study list of who asks (any member)', async () => {
    expect((await app.inject({ method: 'GET', url: `/investments/study?householdId=${HH}` })).statusCode).toBe(200);
    expect(study.listStudyAssets).toHaveBeenCalledWith(HH, 'user-1');
  });

  it('POST adds a typed ticker (editor); a type other than FII or stock is a 400', async () => {
    const payload = { ticker: 'ESTU11', assetClass: 'REAL_ESTATE_FUND' };
    expect((await app.inject({ method: 'POST', url: `/investments/study?householdId=${HH}`, payload })).statusCode).toBe(201);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(study.createStudyAsset).toHaveBeenCalledWith(HH, 'user-1', payload);
    for (const body of [{ ticker: 'ESTU11', assetClass: 'FIXED_INCOME' }, { assetClass: 'STOCK' }, { ticker: 'ESTU11', assetClass: 'STOCK', extra: 1 }]) {
      expect((await app.inject({ method: 'POST', url: `/investments/study?householdId=${HH}`, payload: body })).statusCode).toBe(400);
    }
  });

  it("an editor cannot add to another member's list; the owner of the household can", async () => {
    const payload = { ticker: 'ESTU11', assetClass: 'STOCK' };
    expect((await app.inject({ method: 'POST', url: `/investments/study?householdId=${HH}&owner=${OTHER_USER}`, payload })).statusCode).toBe(403);
    expect(study.createStudyAsset).not.toHaveBeenCalled();
  });

  it('DELETE takes an asset off the list, in the household of the asset (editor)', async () => {
    vi.mocked(service.loadPosition).mockResolvedValue({ id: POS, householdId: HH } as never);
    expect((await app.inject({ method: 'DELETE', url: `/investments/study/${POS}` })).statusCode).toBe(204);
    expect(requireEditor).toHaveBeenCalledWith(expect.anything(), HH);
    expect(study.removeStudyAsset).toHaveBeenCalledWith(HH, POS);
  });

  it('a non-member is refused', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValueOnce(new ForbiddenError('no'));
    expect((await app.inject({ method: 'GET', url: `/investments/study?householdId=${HH}` })).statusCode).toBe(403);
    expect(study.listStudyAssets).not.toHaveBeenCalled();
  });
});
