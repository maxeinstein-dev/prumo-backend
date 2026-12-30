import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import {
  accountParamsSchema,
  createMovementSchema,
  createPositionSchema,
  listPositionsQuerySchema,
  manualQuoteSchema,
  movementParamsSchema,
  allocationBodySchema,
  allocationQuerySchema,
  contributionQuerySchema,
  positionRatingBodySchema,
  positionRatingQuerySchema,
  gordonPremisesBodySchema,
  ratingQuestionsBodySchema,
  registerContributionSchema,
  portfolioBenchmarksQuerySchema,
  compareOffersBodySchema,
  portfolioEvolutionQuerySchema,
  portfolioIncomeQuerySchema,
  incomeSummaryQuerySchema,
  portfolioQuerySchema,
  positionParamsSchema,
  updatePositionSchema,
  studyAssetBodySchema,
} from './investments.schema.js';
import { getPremises, positionAnalysis, savePremises } from './analysis.loader.js';
import * as service from './investments.service.js';
import { getAllocation, replaceAllocation } from './allocation.js';
import { CodedError } from '../../shared/errors/index.js';
import { loadPortfolio } from './portfolio.loader.js';
import { loadPortfolioEvolution } from './portfolio-evolution.loader.js';
import { loadPortfolioIncome } from './portfolio-income.loader.js';
import { loadIncomeSummary } from '../yields/income-summary.js';
import { loadPortfolioBenchmarks } from './portfolio-benchmarks.loader.js';
import { loadOfferComparison } from './fixed-income-rates.loader.js';
import { saveManualQuote } from './manual-quote.js';
import { loadContribution } from './contribution.loader.js';
import * as ratings from './ratings.service.js';
import * as study from './study.service.js';
import { sectorSuggestionsStatus } from './sector-suggestions.loader.js';

const dataObject = {
  type: 'object',
  properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
};
const tags = ['Investments'];
const security = [{ bearerAuth: [] }];

/**
 * Investment positions and their movements (P21 L1). Every route finds the account or position first, authorizes against
 * the household that owns it (member to read, EDITOR+ to write) and only then reads or writes. No route creates a
 * Transaction or changes an account balance.
 *
 * No `type` on body fields in the JSON schemas on purpose: Ajv would coerce null/false to 0 before zod runs.
 */
export async function investmentRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /investments/portfolio?householdId=&accountId=&owner= : the active investment accounts of one person of the
   * household (who asks, by default; `owner` = a member's user id, or `all`), together or one of them: value, cost, profit, income, return and the share of each class and position. Money in cents.
   */
  /** GET /investments/sector-suggestions/status : where the suggested sectors came from (L17c), to check from outside. */
  app.get('/sector-suggestions/status', {
    schema: { description: 'Per kind (FII, STOCK): rows of the suggested sectors, last update, last refresh and last successful one (source, backup or not, date of the data, warnings)', tags, security, response: { 200: dataObject } },
  }, async (_request, reply) => reply.send({ success: true, data: await sectorSuggestionsStatus() }));

  app.get('/portfolio', {
    schema: { description: 'The investment portfolio of the household: totals, classes grouped in fixed and variable income, and each open position with its figures and shares (cents and one-decimal percentages)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = portfolioQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    // Each person sees their own portfolio by default (carteira L2b); another member's, or all, only when asked.
    const ownerUserId = query.owner === 'all' ? undefined : (query.owner ?? membership.userId);
    return reply.send({ success: true, data: await loadPortfolio({ householdId, accountId: query.accountId, ownerUserId }) });
  });

  /**
   * GET /investments/portfolio/evolution?householdId=&accountId=&owner=&class=&period= : the bars of the portfolio (applied
   * and gain, month by month, or day by day for 30d) and its time-weighted return, of the same scope as /portfolio.
   */
  app.get('/portfolio/evolution', {
    schema: { description: 'Evolution of the investment portfolio (applied and capital gain per month or per day) and its time-weighted return for 12 months and since the start', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = portfolioEvolutionQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    const ownerUserId = query.owner === 'all' ? undefined : (query.owner ?? membership.userId);
    const data = await loadPortfolioEvolution({ householdId, accountId: query.accountId, ownerUserId, assetClass: query.class, period: query.period });
    return reply.send({ success: true, data });
  });

  /**
   * GET /investments/income?householdId=&from=YYYY-MM&months=N : the income of the household by month and by asset (the
   * funds by ticker, the account yield apart, the income with no asset as "Sem ativo"), in cents. See income-summary.ts.
   */
  app.get('/income', {
    schema: { description: 'Income (proventos) by month and by asset, and the yield of the accounts, in cents', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = incomeSummaryQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await loadIncomeSummary(householdId, { from: query.from, months: query.months }) });
  });

  /**
   * GET /investments/portfolio/income?householdId=&accountId=&owner=&class=&period= (carteira L13): income month by month
   * with who paid, and the map of the last 12 months (one row per asset), of the same scope as /portfolio. Money in cents.
   */
  app.get('/portfolio/income', {
    schema: { description: 'Income of the investment portfolio month by month (with the assets that paid) and the map of the last 12 months, in cents', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = portfolioIncomeQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    const ownerUserId = query.owner === 'all' ? undefined : (query.owner ?? membership.userId);
    const data = await loadPortfolioIncome({ householdId, accountId: query.accountId, ownerUserId, assetClass: query.class, period: query.period });
    return reply.send({ success: true, data });
  });

  /**
   * GET /investments/portfolio/benchmarks?householdId=&accountId=&owner= (carteira L14): the time-weighted return of 12
   * months and since the start against the CDI (and the stocks against the IBOV), by type too, and the annualized return.
   */
  app.get('/portfolio/benchmarks', {
    schema: { description: 'The portfolio return against the CDI and the IBOV, for 12 months and since the start, by type too, and the annualized return', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = portfolioBenchmarksQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    const ownerUserId = query.owner === 'all' ? undefined : (query.owner ?? membership.userId);
    return reply.send({ success: true, data: await loadPortfolioBenchmarks({ householdId, accountId: query.accountId, ownerUserId }) });
  });

  /**
   * POST /investments/fixed-income/compare (carteira L18): two or three fixed-income offers applied today and held to the
   * maturity, at today's CDI and IPCA: gross, estimated tax and net of each, and the one that yields the most. Reads
   * only (the levels and the tax table, nothing of the household). Arithmetic, not advice.
   */
  app.post('/fixed-income/compare', {
    schema: { description: 'Compare two or three fixed-income offers: net at the maturity with the CDI and the IPCA of today (an estimate, not advice)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const offers = compareOffersBodySchema.parse(request.body ?? {});
    return reply.send({ success: true, data: await loadOfferComparison(offers) });
  });

  /** GET /investments/allocation?householdId=&owner= : the allocation plan of a person (who asks, by default). */
  app.get('/allocation', {
    schema: { description: 'The allocation plan of a person of the household: planned share of each asset class', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await getAllocation(householdId, query.owner ?? membership.userId) });
  });

  /**
   * GET /investments/allocation/contribution?householdId=&owner=&amountCents= (carteira L16): how to split the month's
   * contribution among the types to come closer to the plan (never selling), and the whole quotas of each asset by the
   * user's rating. Without an amount it starts from the Investimentos budget of the month. Reads only.
   */
  app.get('/allocation/contribution', {
    schema: { description: "How to split the month's contribution among the asset classes following the person's plan and ratings (never selling), in cents", tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = contributionQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await loadContribution({ householdId, ownerUserId: query.owner ?? membership.userId, amountCents: query.amountCents }) });
  });

  /**
   * PUT /investments/allocation?householdId=&owner= (EDITOR+): replaces the whole plan, adding up to 100 (an empty list
   * clears it). Each person changes their own; only the owner of the household changes another member's.
   */
  app.put('/allocation', {
    schema: { description: 'Replace the allocation plan of a person (EDITOR+; another member only by the owner of the household)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const body = allocationBodySchema.parse(request.body ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireEditor(request, householdId);
    const ownerUserId = query.owner ?? membership.userId;
    if (ownerUserId !== membership.userId && membership.role !== 'OWNER') {
      throw new CodedError('PORTFOLIO_OWNER_ONLY', "Only the owner of the household changes another member's plan");
    }
    return reply.send({ success: true, data: await replaceAllocation(householdId, ownerUserId, body.targets) });
  });

  /** Whose data a write is about: who asks, or another member only when who asks owns the household. */
  const writableOwner = (membership: { userId: string; role: string }, owner: string | undefined): string => {
    const ownerUserId = owner ?? membership.userId;
    if (ownerUserId !== membership.userId && membership.role !== 'OWNER') throw new CodedError('PORTFOLIO_OWNER_ONLY', "Only the owner of the household changes another member's data");
    return ownerUserId;
  };

  /** GET /investments/rating-questions?householdId=&owner= (carteira L16b): the yes/no questions a person wrote, by type. */
  app.get('/rating-questions', {
    schema: { description: 'The yes/no questions a person wrote to rate their assets, by asset class', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await ratings.getRatingQuestions(householdId, query.owner ?? membership.userId) });
  });

  /** PUT /investments/rating-questions?householdId=&owner= (EDITOR+): replaces the questions of one type. */
  app.put('/rating-questions', {
    schema: { description: 'Replace the yes/no questions of one asset class (EDITOR+; another member only by the owner of the household)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const body = ratingQuestionsBodySchema.parse(request.body ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireEditor(request, householdId);
    const ownerUserId = writableOwner(membership, query.owner);
    return reply.send({ success: true, data: await ratings.replaceRatingQuestions(householdId, ownerUserId, body.assetClass, body.questions) });
  });

  /** GET /investments/gordon-premises?householdId=&owner= (Graham e Gordon 06): the premises of a person, or null. */
  app.get('/gordon-premises', {
    schema: { description: 'The premises a person typed for the range of Gordon of their FIIs (points of risk over the Tesouro IPCA+, and growth)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: { premises: await getPremises(householdId, query.owner ?? membership.userId) } });
  });

  /** PUT /investments/gordon-premises?householdId=&owner= (EDITOR+). */
  app.put('/gordon-premises', {
    schema: { description: 'Save the premises of a person for the range of Gordon (EDITOR+; another member only by the owner of the household)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const body = gordonPremisesBodySchema.parse(request.body ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireEditor(request, householdId);
    return reply.send({ success: true, data: { premises: await savePremises(householdId, writableOwner(membership, query.owner), body) } });
  });

  /** GET /investments/positions/:positionId/rating?owner= : the typed rating, the answers to the questions of its type and the one used. */
  app.get('/positions/:positionId/rating', {
    schema: { description: 'The rating of an asset: typed, from the answers to the questions of its class, and the one used', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const query = positionRatingQuerySchema.parse(request.query ?? {});
    const position = await service.loadPosition(positionId);
    const membership = await requireHouseholdMember(request, position.householdId);
    return reply.send({ success: true, data: await ratings.getPositionRating(position, query.owner ?? membership.userId) });
  });

  /** GET /investments/positions/:positionId/analysis (Graham e Gordon 02): industry, others of it, type and what to look at first. */
  app.get('/positions/:positionId/analysis', {
    schema: { description: 'What an asset is and what to look at first: its industry, how many others of it the person has, its analysis type and its main indicator', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const position = await service.loadPosition(positionId);
    await requireHouseholdMember(request, position.householdId);
    return reply.send({ success: true, data: await positionAnalysis(position) });
  });

  /** PUT /investments/positions/:positionId/rating?owner= (EDITOR+): the typed rating and/or the answers. */
  app.put('/positions/:positionId/rating', {
    schema: { description: 'Save the rating of an asset (0 to 10) and/or its answers to the questions of its class (EDITOR+)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const query = positionRatingQuerySchema.parse(request.query ?? {});
    const body = positionRatingBodySchema.parse(request.body ?? {});
    const position = await service.loadPosition(positionId);
    const membership = await requireEditor(request, position.householdId);
    return reply.send({ success: true, data: await ratings.savePositionRating(position, writableOwner(membership, query.owner), body) });
  });

  /**
   * POST /investments/allocation/contributions?householdId=&owner= (EDITOR+, carteira L16b): "Registrar compras". The
   * purchases become BUY movements on the day (what the capture already brought is not created again) and the
   * contribution goes to the history.
   */
  app.post('/allocation/contributions', {
    schema: { description: 'Register the purchases of a contribution as BUY movements and keep the contribution in the history (EDITOR+)', tags, security, response: { 201: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const body = registerContributionSchema.parse(request.body ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireEditor(request, householdId);
    return reply.status(201).send({ success: true, data: await ratings.registerContribution(householdId, writableOwner(membership, query.owner), body) });
  });

  /** GET /investments/allocation/contributions?householdId=&owner= : the registered contributions, newest first. */
  app.get('/allocation/contributions', {
    schema: {
      description: 'The registered contributions of a person (day, amount and split by class), newest first',
      tags,
      security,
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: { type: 'object', additionalProperties: true } } } } },
    },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await ratings.listContributions(householdId, query.owner ?? membership.userId) });
  });

  /**
   * GET /investments/study?householdId=&owner= (carteira L20): the study list of a person, FIIs and stocks they typed to
   * weigh before buying, with rating, questions still to answer and last quote. They count in nothing of the portfolio.
   */
  app.get('/study', {
    schema: { description: 'The study list of a person (assets they typed to weigh before buying), with rating and last quote', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await study.listStudyAssets(householdId, query.owner ?? membership.userId) });
  });

  /** POST /investments/study?householdId=&owner= (EDITOR+): adds a ticker the user typed to their list. */
  app.post('/study', {
    schema: { description: 'Add a ticker the user typed to their study list (EDITOR+; another member only by the owner of the household)', tags, security, response: { 201: dataObject } },
  }, async (request, reply) => {
    const query = allocationQuerySchema.parse(request.query ?? {});
    const body = studyAssetBodySchema.parse(request.body ?? {});
    const householdId = query.householdId ?? (await ensurePersonalHousehold(request));
    const membership = await requireEditor(request, householdId);
    return reply.status(201).send({ success: true, data: await study.createStudyAsset(householdId, writableOwner(membership, query.owner), body) });
  });

  /** DELETE /investments/study/:positionId (EDITOR+): "Tirar da lista"; only an asset of the study list. */
  app.delete('/study/:positionId', {
    schema: { description: 'Take an asset off the study list (EDITOR+); a held asset is refused', tags, security },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const position = await service.loadPosition(positionId);
    await requireEditor(request, position.householdId);
    await study.removeStudyAsset(position.householdId, positionId);
    return reply.status(204).send();
  });

  /** GET /investments/accounts/:accountId/positions?includeClosed=true */
  app.get('/accounts/:accountId/positions', {
    schema: { description: 'Positions of an investment account with quantity, average price, cost and income, plus the cash at the broker and the total at cost', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { accountId } = accountParamsSchema.parse(request.params);
    const query = listPositionsQuerySchema.parse(request.query ?? {});
    const account = await service.loadAccount(accountId);
    await requireHouseholdMember(request, account.householdId);
    return reply.send({ success: true, data: await service.listPositions(account, { includeClosed: query.includeClosed }) });
  });

  /** POST /investments/accounts/:accountId/positions (EDITOR+) */
  app.post('/accounts/:accountId/positions', {
    schema: { description: 'Create a position in an investment account; the initial load is an OPENING movement (EDITOR+)', tags, security, response: { 201: dataObject } },
  }, async (request, reply) => {
    const { accountId } = accountParamsSchema.parse(request.params);
    const input = createPositionSchema.parse(request.body ?? {});
    const account = await service.loadAccount(accountId);
    await requireEditor(request, account.householdId);
    return reply.status(201).send({ success: true, data: await service.createPosition(account, input) });
  });

  /** GET /investments/positions/:positionId */
  app.get('/positions/:positionId', {
    schema: { description: 'A position with its movements (newest first)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const position = await service.loadPosition(positionId);
    await requireHouseholdMember(request, position.householdId);
    return reply.send({ success: true, data: await service.getPositionDetail(position) });
  });

  /** PATCH /investments/positions/:positionId (EDITOR+) */
  app.patch('/positions/:positionId', {
    schema: { description: 'Edit a position: name, goal, indexer/rate/maturity, manual anchor, close or reopen (EDITOR+)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const input = updatePositionSchema.parse(request.body ?? {});
    const position = await service.loadPosition(positionId);
    await requireEditor(request, position.householdId);
    return reply.send({ success: true, data: await service.updatePosition(position, input) });
  });

  /**
   * POST /investments/positions/:positionId/quote (EDITOR+, carteira L8): the close the user types for an open stock
   * position whose ticker brapi does not know. Saved for the ticker and day with source 'manual'; the newest close up to a
   * date values the position, wherever it came from, and the daily routine never rewrites it.
   */
  app.post('/positions/:positionId/quote', {
    schema: { description: 'Save the close the user typed for the ticker of an open stock position on a day (source manual; EDITOR+)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const input = manualQuoteSchema.parse(request.body ?? {});
    const position = await service.loadPosition(positionId);
    await requireEditor(request, position.householdId);
    return reply.send({ success: true, data: await saveManualQuote(position, input) });
  });

  /** POST /investments/positions/:positionId/movements (EDITOR+) */
  app.post('/positions/:positionId/movements', {
    schema: { description: 'Register a movement (OPENING, BUY, SELL, INCOME). Creates no transaction and does not change the account balance (EDITOR+)', tags, security, response: { 201: dataObject } },
  }, async (request, reply) => {
    const { positionId } = positionParamsSchema.parse(request.params);
    const input = createMovementSchema.parse(request.body ?? {});
    const position = await service.loadPosition(positionId);
    await requireEditor(request, position.householdId);
    return reply.status(201).send({ success: true, data: await service.createMovement(position, input) });
  });

  /** DELETE /investments/positions/:positionId/movements/:movementId (EDITOR+) */
  app.delete('/positions/:positionId/movements/:movementId', {
    schema: { description: 'Delete a movement; refused when a later sale would be left without its holding (EDITOR+)', tags, security, response: { 200: dataObject } },
  }, async (request, reply) => {
    const { positionId, movementId } = movementParamsSchema.parse(request.params);
    const position = await service.loadPosition(positionId);
    await requireEditor(request, position.householdId);
    return reply.send({ success: true, data: await service.deleteMovement(position, movementId) });
  });
}
