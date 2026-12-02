import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import {
  requireHouseholdMember,
  requireEditor,
  ensurePersonalHousehold,
} from '../../shared/middleware/authorization.middleware.js';
import {
  createBudgetSchema,
  updateBudgetSchema,
  budgetIdParamSchema,
  listBudgetsQuerySchema,
  budgetSummaryQuerySchema,
  incomeBaseQuerySchema,
  budgetViewQuerySchema,
  incomeBaseBodySchema,
  incomeBaseDeleteQuerySchema,
} from './budgets.schema.js';
import * as budgetsService from './budgets.service.js';
import * as incomeBaseService from './income-base.service.js';

const incomeBaseResponse = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    data: {
      type: 'object',
      properties: {
        month: { type: 'string' },
        effective: { type: ['number', 'null'] },
        source: { type: ['string', 'null'], enum: ['manual', 'automatic', null] },
        automatic: {
          type: ['object', 'null'],
          properties: {
            amount: { type: 'number' },
            salary: { type: 'number' },
            benefits: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, amount: { type: 'number' }, source: { type: 'string', enum: ['received', 'forecast'] } } } },
          },
        },
        manual: { type: ['object', 'null'], properties: { amount: { type: 'number' } } },
        // Compatibility with the screen that still reads the old fields
        current: { type: ['object', 'null'], properties: { amount: { type: 'number' }, since: { type: 'string' } } },
        suggestion: { type: ['object', 'null'], properties: { amount: { type: 'number' } } },
        differs: { type: 'boolean' },
        history: { type: 'array', items: { type: 'object', properties: { month: { type: 'string' }, amount: { type: 'number' } } } },
      },
    },
  },
};

export async function budgetRoutes(app: FastifyInstance) {
  // All routes require authentication
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /budgets
   * List budgets for a household
   * If householdId is not provided, uses personal household automatically
   */
  app.get('/', {
    schema: {
      description: 'List budgets for a household',
      tags: ['Budgets'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: 'array', items: { type: 'object', additionalProperties: true } },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = listBudgetsQuerySchema.parse(request.query);
    
    // If no householdId provided, ensure user has a personal household
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    
    await requireHouseholdMember(request, householdId);

    const budgets = await budgetsService.listBudgets({ ...query, householdId });

    return reply.send({
      success: true,
      data: budgets,
    });
  });

  /**
   * GET /budgets/summary
   * Get budget summary with spending vs limits
   * If householdId is not provided, uses personal household automatically
   */
  app.get('/summary', {
    schema: {
      description: 'Get budget summary with spending vs limits',
      tags: ['Budgets'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = budgetSummaryQuerySchema.parse(request.query);
    
    // If no householdId provided, ensure user has a personal household
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    
    await requireHouseholdMember(request, householdId);

    const summary = await budgetsService.getBudgetSummary({ ...query, householdId });

    return reply.send({
      success: true,
      data: summary,
    });
  });

  /**
   * GET /budgets/income-base
   * The income base the percentage ceilings apply to in the month: the effective one (typed by hand for that month,
   * else automatic), the automatic one (habitual net salary + cash benefits of the month, no 13th or vacation) and the
   * manual one.
   */
  app.get('/income-base', {
    schema: {
      description: 'Income base of the household in a month: effective, automatic (salary + benefits) and manual',
      tags: ['Budgets'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string' },
        },
      },
      response: { 200: incomeBaseResponse },
    },
  }, async (request, reply) => {
    const query = incomeBaseQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await incomeBaseService.getIncomeBase(householdId, query.month) });
  });

  /**
   * PUT /budgets/income-base
   * Types the base of one month (EDITOR+). It holds for that month only and wins over the automatic base.
   */
  app.put('/income-base', {
    schema: {
      description: 'Type the income base of one month (EDITOR+); other months keep their own',
      tags: ['Budgets'],
      security: [{ bearerAuth: [] }],
      response: { 200: incomeBaseResponse },
    },
  }, async (request, reply) => {
    const body = incomeBaseBodySchema.parse(request.body);
    const householdId = body.householdId || await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await incomeBaseService.setIncomeBase(householdId, body) });
  });

  /**
   * DELETE /budgets/income-base?householdId&month
   * Removes the value typed for that month (EDITOR+): the month goes back to the automatic base.
   */
  app.delete('/income-base', {
    schema: {
      description: 'Remove the income base typed for a month (EDITOR+); the month goes back to the automatic base',
      tags: ['Budgets'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string' },
        },
        required: ['month'],
      },
      response: { 200: incomeBaseResponse },
    },
  }, async (request, reply) => {
    const query = incomeBaseDeleteQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await incomeBaseService.deleteIncomeBase(householdId, query.month) });
  });

  /**
   * POST /budgets
   * Create a new budget (EDITOR+)
   * If householdId is not provided, creates a personal household automatically
   */
  app.post('/', {
    schema: {
      description: 'Create a new budget (EDITOR+)',
      tags: ['Budgets'],
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        properties: {
          categoryName: { type: 'string' },
          // Exactly one of the two: a fixed amount in reais, or a percentage (above 0, at most 100) of the income base
          monthlyLimit: { type: 'number' },
          incomeSharePercent: { type: 'number' },
        },
      },
      response: {
        201: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
  }, async (request, reply) => {
    const input = createBudgetSchema.parse(request.body);
    
    // If no householdId provided, ensure user has a personal household
    const householdId = input.householdId || await ensurePersonalHousehold(request);
    
    // Verify user has access to the household
    await requireEditor(request, householdId);

    const { month } = budgetViewQuerySchema.parse(request.query);
    const budget = await budgetsService.createBudget({
      ...input,
      householdId,
    }, month);

    return reply.status(201).send({
      success: true,
      data: budget,
    });
  });

  /**
   * GET /budgets/:budgetId
   * Get budget details
   */
  app.get<{ Params: { budgetId: string } }>(
    '/:budgetId',
    {
      schema: {
        description: 'Get budget details',
        tags: ['Budgets'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['budgetId'],
          properties: {
            budgetId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { budgetId } = budgetIdParamSchema.parse(request.params);
      const { month } = budgetViewQuerySchema.parse(request.query);
      const budget = await budgetsService.getBudget(budgetId, month);

      // Verify user has access to the household
      await requireHouseholdMember(request, budget.householdId);

      return reply.send({
        success: true,
        data: budget,
      });
    }
  );

  /**
   * PATCH /budgets/:budgetId
   * Update budget (EDITOR+)
   */
  app.patch<{ Params: { budgetId: string } }>(
    '/:budgetId',
    {
      schema: {
        description: 'Update budget (EDITOR+)',
        tags: ['Budgets'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['budgetId'],
          properties: {
            budgetId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { budgetId } = budgetIdParamSchema.parse(request.params);
      const input = updateBudgetSchema.parse(request.body);

      // Get budget to verify household access
      const existingBudget = await budgetsService.getBudget(budgetId);
      await requireEditor(request, existingBudget.householdId);

      const { month } = budgetViewQuerySchema.parse(request.query);
      const budget = await budgetsService.updateBudget(budgetId, input, month);

      return reply.send({
        success: true,
        data: budget,
      });
    }
  );

  /**
   * DELETE /budgets/:budgetId
   * Delete budget (EDITOR+)
   */
  app.delete<{ Params: { budgetId: string } }>(
    '/:budgetId',
    {
      schema: {
        description: 'Delete budget (EDITOR+)',
        tags: ['Budgets'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['budgetId'],
          properties: {
            budgetId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { budgetId } = budgetIdParamSchema.parse(request.params);

      // Get budget to verify household access
      const existingBudget = await budgetsService.getBudget(budgetId);
      await requireEditor(request, existingBudget.householdId);

      const result = await budgetsService.deleteBudget(budgetId);

      return reply.send({
        success: true,
        data: result,
      });
    }
  );
}

