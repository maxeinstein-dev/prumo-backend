import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 15: every refusal of the allocation plan by type, the questions and notes of FIIs and stocks, "Registrar
 * compras" and the study list carries its own code, with the same English sentence and the same status as before. A value
 * the sentence is about (the class, the limit, the question) goes in `params`. Invented data only.
 */
const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    householdMember: { findFirst: vi.fn() },
    ratingQuestion: { findMany: vi.fn(), deleteMany: vi.fn(), update: vi.fn(), create: vi.fn() },
    ratingAnswer: { findMany: vi.fn() },
    investmentPosition: { findUnique: vi.fn(), findFirst: vi.fn(), count: vi.fn(), create: vi.fn(), delete: vi.fn() },
    allocationTarget: { deleteMany: vi.fn(), createMany: vi.fn() },
  };
  d.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(d));
  return d;
});
const rows = vi.hoisted(() => ({ accounts: [] as Array<{ id: string; name: string }> }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('./portfolio.loader.js', () => ({ readPortfolioRows: vi.fn(async () => ({ accounts: rows.accounts })) }));
vi.mock('./fii-data.loader.js', () => ({ loadRuleData: vi.fn(async () => new Map()) }));
vi.mock('./stock-data.loader.js', () => ({ loadStockRuleData: vi.fn(async () => new Map()) }));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(async () => ({ userId: USER, role: 'EDITOR' })),
  requireHouseholdMember: vi.fn(async () => ({ userId: USER, role: 'EDITOR' })),
  ensurePersonalHousehold: vi.fn(async () => HH),
  getUserByFirebaseUid: vi.fn(async () => ({ id: USER })),
}));

const HH = '00000000-0000-4000-8000-0000000000f0';
const USER = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const ACC = '00000000-0000-4000-8000-000000000001';
const POS = '00000000-0000-4000-8000-000000000010';
const Q1 = '00000000-0000-4000-8000-000000000031';

const { validatePlan, replaceAllocation } = await import('./allocation.js');
const { validateQuestions, planPurchases } = await import('./ratings.js');
const ratings = await import('./ratings.service.js');
const { validateStudyAsset } = await import('./study.js');
const study = await import('./study.service.js');
const { validateRule } = await import('./fii-data.js');
const { investmentRoutes } = await import('./investments.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const position = (over: Record<string, unknown> = {}) => ({
  id: POS, householdId: HH, accountId: ACC, kind: 'STOCK_EXCHANGE', assetClass: 'REAL_ESTATE_FUND', ticker: 'TEST11', name: 'Fundo Exemplo', ...over,
});
const plan = (...targets: Array<[string, number]>) => targets.map(([assetClass, percent]) => ({ assetClass, percent })) as never;

beforeEach(() => {
  vi.clearAllMocks();
  rows.accounts = [{ id: ACC, name: 'Corretora Exemplo' }];
  db.householdMember.findFirst.mockResolvedValue({ id: 'membro' });
  db.ratingQuestion.findMany.mockResolvedValue([]);
  db.ratingAnswer.findMany.mockResolvedValue([]);
  db.investmentPosition.findFirst.mockResolvedValue(null);
  db.investmentPosition.count.mockResolvedValue(0);
});

/** The refusal of a promise or a function, with its code, status, sentence and params. */
async function refusal(run: () => unknown): Promise<{ code: string; statusCode: number; message: string; params?: unknown }> {
  try {
    await run();
  } catch (e) {
    return e as never;
  }
  throw new Error('expected a refusal');
}

async function expectCode(run: () => unknown, code: string, status: number, message: string, params?: Record<string, unknown>) {
  const e = await refusal(run);
  expect(e.code).toBe(code);
  expect(e.statusCode).toBe(status);
  expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
  expect(e.message).toBe(message);
  if (params) expect(e.params).toEqual(params);
  else expect(e.params).toBeUndefined();
}

describe('the allocation plan by type (allocation.ts)', () => {
  it('"other" is never planned: ALLOCATION_TYPE_NOT_PLANNABLE with the class', async () => {
    await expectCode(() => validatePlan(plan(['OTHER', 100])), 'ALLOCATION_TYPE_NOT_PLANNABLE', 400,
      'The class OTHER cannot be planned (other is never planned)', { assetClass: 'OTHER' });
  });
  it('a class twice: ALLOCATION_TYPE_REPEATED with the class', async () => {
    await expectCode(() => validatePlan(plan(['STOCK', 40], ['STOCK', 60])), 'ALLOCATION_TYPE_REPEATED', 400,
      'The class STOCK is in the plan twice', { assetClass: 'STOCK' });
  });
  it('a share out of 0 to 100: ALLOCATION_SHARE_OUT_OF_RANGE', async () => {
    await expectCode(() => validatePlan(plan(['STOCK', 101])), 'ALLOCATION_SHARE_OUT_OF_RANGE', 400, 'A planned share goes from 0 to 100');
  });
  it('a share with three decimals: ALLOCATION_SHARE_TOO_MANY_DECIMALS', async () => {
    await expectCode(() => validatePlan(plan(['STOCK', 33.333], ['ETF', 66.667])), 'ALLOCATION_SHARE_TOO_MANY_DECIMALS', 400,
      'A planned share has at most two decimal places');
  });
  it('a plan that does not add up to 100: ALLOCATION_SUM_NOT_100', async () => {
    await expectCode(() => validatePlan(plan(['STOCK', 37], ['ETF', 41])), 'ALLOCATION_SUM_NOT_100', 400, 'The plan must add up to 100');
  });
  it('a plan of someone who is not in the household: PORTFOLIO_OWNER_NOT_MEMBER', async () => {
    db.householdMember.findFirst.mockResolvedValue(null);
    await expectCode(() => replaceAllocation(HH, OTHER, plan(['STOCK', 100])), 'PORTFOLIO_OWNER_NOT_MEMBER', 400,
      'The plan must belong to a member of the household');
  });
});

describe('the questions of a type (ratings.ts, ratings.service.ts, fii-data.ts)', () => {
  it('more than 20 questions: RATING_QUESTIONS_TOO_MANY with the limit', async () => {
    const many = Array.from({ length: 21 }, (_, i) => ({ text: `Pergunta exemplo ${i}` }));
    await expectCode(() => validateQuestions(many), 'RATING_QUESTIONS_TOO_MANY', 400, 'At most 20 questions per type', { max: 20 });
  });
  it('an empty question: RATING_QUESTION_EMPTY', async () => {
    await expectCode(() => validateQuestions([{ text: '   ' }]), 'RATING_QUESTION_EMPTY', 400, 'A question cannot be empty');
  });
  it('a question too long: RATING_QUESTION_TOO_LONG with the limit', async () => {
    await expectCode(() => validateQuestions([{ text: 'x'.repeat(201) }]), 'RATING_QUESTION_TOO_LONG', 400,
      'A question has at most 200 characters', { max: 200 });
  });
  it('the same question twice: RATING_QUESTION_REPEATED with the question', async () => {
    await expectCode(() => validateQuestions([{ text: 'Paga todo mês?' }, { text: 'paga todo mês?' }]), 'RATING_QUESTION_REPEATED', 400,
      'The question "paga todo mês?" is there twice', { question: 'paga todo mês?' });
  });
  it('questions of a type that has none: RATING_QUESTIONS_TYPE_UNSUPPORTED', async () => {
    await expectCode(() => ratings.replaceRatingQuestions(HH, USER, 'ETF' as never, []), 'RATING_QUESTIONS_TYPE_UNSUPPORTED', 400,
      'Only FIIs, stocks and the fixed-income types have questions');
  });
  it('an automatic answer for a type without public data: RATING_RULE_TYPE_UNSUPPORTED', async () => {
    await expectCode(
      () => ratings.replaceRatingQuestions(HH, USER, 'TREASURY', [{ text: 'Rende bem?', rule: { indicator: 'NET_WORTH', op: '>=', limit: 8 } }]),
      'RATING_RULE_TYPE_UNSUPPORTED', 400, 'Only the questions of FIIs and stocks can be answered from public data',
    );
  });
  it('questions of someone who is not in the household: PORTFOLIO_OWNER_NOT_MEMBER', async () => {
    db.householdMember.findFirst.mockResolvedValue(null);
    await expectCode(() => ratings.replaceRatingQuestions(HH, OTHER, 'STOCK', [{ text: 'Paga dividendos?' }]), 'PORTFOLIO_OWNER_NOT_MEMBER', 400,
      'The questions must belong to a member of the household');
  });
  it('keeping a question of another type, or answering one: RATING_QUESTION_OTHER_TYPE', async () => {
    await expectCode(() => ratings.replaceRatingQuestions(HH, USER, 'STOCK', [{ id: Q1, text: 'Paga dividendos?' }]), 'RATING_QUESTION_OTHER_TYPE', 400,
      'A question kept must be one of this type');
    await expectCode(() => ratings.savePositionRating(position() as never, USER, { answers: [{ questionId: Q1, yes: true }] }),
      'RATING_QUESTION_OTHER_TYPE', 400, 'Answer only the questions of the type of this asset');
  });
  it('a rule the app does not know (indicator, comparison or limit): RATING_RULE_INVALID', async () => {
    await expectCode(() => validateRule({ indicator: 'inventado', op: '>=', limit: 1 }), 'RATING_RULE_INVALID', 400, 'Unknown indicator for this type of asset');
    await expectCode(() => validateRule({ indicator: 'NET_WORTH', op: '==', limit: 1 }), 'RATING_RULE_INVALID', 400, 'The comparison is one of >=, <=, >, <');
    await expectCode(() => validateRule({ indicator: 'NET_WORTH', op: '>=', limit: Number.NaN }), 'RATING_RULE_INVALID', 400, 'The limit must be a number');
  });
});

describe('the note of an asset (ratings.service.ts)', () => {
  it('an ETF has no note: RATING_ASSET_CLASS_UNSUPPORTED', async () => {
    await expectCode(() => ratings.savePositionRating(position({ assetClass: 'ETF' }) as never, USER, { rating: 7 }), 'RATING_ASSET_CLASS_UNSUPPORTED', 400,
      'ETFs, BDRs and crypto have no notes: only FIIs and stocks are rated');
  });
  it('a note out of 0 to 10: RATING_OUT_OF_RANGE', async () => {
    await expectCode(() => ratings.savePositionRating(position() as never, USER, { rating: 11 }), 'RATING_OUT_OF_RANGE', 400,
      'A rating goes from 0 to 10, in whole numbers');
  });
});

describe('"Registrar compras" (ratings.ts, ratings.service.ts)', () => {
  it('a contribution of zero: CONTRIBUTION_AMOUNT_INVALID', async () => {
    await expectCode(() => ratings.registerContribution(HH, USER, { date: '2026-03-02', amountCents: 0, split: [], purchases: [] }),
      'CONTRIBUTION_AMOUNT_INVALID', 400, 'A contribution must be above zero');
  });
  it('a purchase of zero: CONTRIBUTION_PURCHASE_AMOUNT_INVALID', async () => {
    await expectCode(() => planPurchases([{ positionId: POS, date: '2026-03-02', quantity: 1, amountCents: 0 }], []),
      'CONTRIBUTION_PURCHASE_AMOUNT_INVALID', 400, 'A purchase must be above zero');
  });
  it('a broken quota on the exchange: CONTRIBUTION_PURCHASE_WHOLE_QUOTAS', async () => {
    await expectCode(() => planPurchases([{ positionId: POS, date: '2026-03-02', quantity: 1.5, amountCents: 1_234 }], []),
      'CONTRIBUTION_PURCHASE_WHOLE_QUOTAS', 400, 'A purchase on the exchange is of whole quotas');
  });
  it('the same asset twice: CONTRIBUTION_PURCHASE_REPEATED', async () => {
    const p = { positionId: POS, date: '2026-03-02', quantity: 1, amountCents: 1_234 };
    await expectCode(() => planPurchases([p, p], []), 'CONTRIBUTION_PURCHASE_REPEATED', 400, 'The same asset is in the purchases twice');
  });
});

describe('the study list (study.ts, study.service.ts)', () => {
  it('what is not a ticker of the B3: STUDY_TICKER_INVALID', async () => {
    await expectCode(() => validateStudyAsset({ ticker: 'TES11', assetClass: 'STOCK' }), 'STUDY_TICKER_INVALID', 400, 'Type a ticker of the B3, like TEST11');
  });
  it('a type that is not FII nor stock: STUDY_TYPE_UNSUPPORTED', async () => {
    await expectCode(() => validateStudyAsset({ ticker: 'TEST11', assetClass: 'ETF' as never }), 'STUDY_TYPE_UNSUPPORTED', 400, 'The study list takes only FIIs and stocks');
  });
  it('a name too long: STUDY_NAME_TOO_LONG with the limit', async () => {
    await expectCode(() => validateStudyAsset({ ticker: 'TEST11', assetClass: 'STOCK', name: 'y'.repeat(121) }), 'STUDY_NAME_TOO_LONG', 400,
      'A name has at most 120 characters', { max: 120 });
  });
  it('a person without an investment account: STUDY_NEEDS_INVESTMENT_ACCOUNT', async () => {
    rows.accounts = [];
    await expectCode(() => study.createStudyAsset(HH, USER, { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' }), 'STUDY_NEEDS_INVESTMENT_ACCOUNT', 400,
      'The study list needs an investment account of this person');
  });
  it('two accounts and none chosen: STUDY_CHOOSE_ACCOUNT', async () => {
    rows.accounts = [{ id: ACC, name: 'Corretora Exemplo' }, { id: 'outra', name: 'Banco Exemplo' }];
    await expectCode(() => study.createStudyAsset(HH, USER, { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' }), 'STUDY_CHOOSE_ACCOUNT', 400,
      'Choose the investment account of the asset');
  });
  it('a ticker already in the list: STUDY_ALREADY_IN_LIST (409)', async () => {
    db.investmentPosition.findFirst.mockResolvedValue({ study: true });
    await expectCode(() => study.createStudyAsset(HH, USER, { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' }), 'STUDY_ALREADY_IN_LIST', 409,
      'This ticker is already in the study list');
  });
  it('a ticker already held: STUDY_ALREADY_HELD (409)', async () => {
    db.investmentPosition.findFirst.mockResolvedValue({ study: false });
    await expectCode(() => study.createStudyAsset(HH, USER, { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' }), 'STUDY_ALREADY_HELD', 409,
      'This ticker is already held');
  });
  it('a full list: STUDY_LIST_FULL with the limit', async () => {
    db.investmentPosition.count.mockResolvedValue(20);
    await expectCode(() => study.createStudyAsset(HH, USER, { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' }), 'STUDY_LIST_FULL', 400,
      'At most 20 assets in the study list', { max: 20 });
  });
  it('taking off an asset that is held: STUDY_REMOVE_NOT_STUDY', async () => {
    db.investmentPosition.findFirst.mockResolvedValue({ study: true, _count: { movements: 2 } });
    await expectCode(() => study.removeStudyAsset(HH, POS), 'STUDY_REMOVE_NOT_STUDY', 400, 'Only an asset of the study list can be taken off it');
  });
});

describe('through the route: the whole answer', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await app.register(investmentRoutes, { prefix: '/investments' });
    await app.ready();
  });
  afterAll(() => app.close());

  it('POST /study with a ticker already held answers 409 with the code and the same sentence', async () => {
    db.investmentPosition.findFirst.mockResolvedValue({ study: false });
    const res = await app.inject({ method: 'POST', url: '/investments/study', payload: { ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ success: false, error: { code: 'STUDY_ALREADY_HELD', message: 'This ticker is already held' } });
  });

  it('POST /study with a full list carries the limit in params', async () => {
    db.investmentPosition.count.mockResolvedValue(20);
    const res = await app.inject({ method: 'POST', url: '/investments/study', payload: { ticker: 'TEST11', assetClass: 'STOCK' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ success: false, error: { code: 'STUDY_LIST_FULL', message: 'At most 20 assets in the study list', params: { max: 20 } } });
  });

  it("PUT /allocation of another member by an editor answers 403 PORTFOLIO_OWNER_ONLY", async () => {
    const res = await app.inject({ method: 'PUT', url: `/investments/allocation?owner=${OTHER}`, payload: { targets: [] } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ success: false, error: { code: 'PORTFOLIO_OWNER_ONLY', message: "Only the owner of the household changes another member's plan" } });
  });

  it("PUT /rating-questions of another member by an editor answers 403 PORTFOLIO_OWNER_ONLY", async () => {
    const res = await app.inject({ method: 'PUT', url: `/investments/rating-questions?owner=${OTHER}`, payload: { assetClass: 'STOCK', questions: [] } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ success: false, error: { code: 'PORTFOLIO_OWNER_ONLY', message: "Only the owner of the household changes another member's data" } });
  });
});
