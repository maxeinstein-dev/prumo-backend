import { listUnlinkedEquivalents } from './recurring-equivalent.js';
import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import {
  requireHouseholdMember,
  requireEditor,
  ensurePersonalHousehold,
} from '../../shared/middleware/authorization.middleware.js';
import {
  createRecurringTransactionSchema,
  updateRecurringTransactionSchema,
  executeRecurringTransactionSchema,
  payNextOccurrenceSchema,
  skipOccurrenceSchema,
  undoSkipSchema,
  unlinkOccurrenceSchema,
  linkOccurrenceSchema,
  recurringTransactionIdParamSchema,
  listRecurringTransactionsQuerySchema,
  detectRecurringSchema,
  detectApplySchema,
} from './recurring-transactions.schema.js';
import { applyDetectedRecurrences, detectRecurringTransactions } from './recurring-detect.service.js';
import { linkExistingToOccurrence, listOccurrenceCandidates, skipNextOccurrence, undoSkippedOccurrence } from './recurring-occurrence.js';
import { unlinkOccurrence } from './recurring-unlink.js';
import * as recurringTransactionsService from './recurring-transactions.service.js';
import { requestLocale } from '../../shared/i18n/locale.js';

export async function recurringTransactionRoutes(app: FastifyInstance) {
  // All routes require authentication
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /recurring-transactions
   * List recurring transactions for a household
   * If householdId is not provided, uses personal household automatically
   */
  app.get('/', {
    schema: {
      description: 'List recurring transactions for a household',
      tags: ['Recurring Transactions'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: ['INCOME', 'EXPENSE'] },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'array',
              items: { type: 'object', additionalProperties: true }
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = listRecurringTransactionsQuerySchema.parse(request.query);
    
    // If no householdId provided, ensure user has a personal household
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    
    await requireHouseholdMember(request, householdId);

    const recurring = await recurringTransactionsService.listRecurringTransactions(
      { ...query, householdId }
    );

    return reply.send({
      success: true,
      data: recurring,
    });
  });

  /**
   * GET /recurring-transactions/due
   * Get recurring transactions that are due (nextRunAt <= today)
   * If householdId is not provided, uses personal household automatically
   */
  app.get('/due', {
    schema: {
      description: 'Get recurring transactions that are due',
      tags: ['Recurring Transactions'],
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
            data: { 
              type: 'array', 
              items: { type: 'object', additionalProperties: true } 
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = listRecurringTransactionsQuerySchema
      .pick({ householdId: true })
      .parse(request.query);
    
    // If no householdId provided, ensure user has a personal household
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    
    await requireHouseholdMember(request, householdId);

    const due = await recurringTransactionsService.getDueRecurringTransactions(
      householdId
    );

    return reply.send({
      success: true,
      data: due,
    });
  });

  /**
   * GET /recurring-transactions/unlinked-equivalents
   * Read-only (P34 L1): for the current month and the next, the recurrences whose occurrence was already entered by
   * another path but is not linked to them (a typed bill, a card charge on another account). Changes nothing: linking
   * them takes the user's yes.
   */
  app.get('/unlinked-equivalents', {
    schema: {
      description: 'List the entries of this month and the next that already are an occurrence of a recurrence but are not linked to it (read-only)',
      tags: ['Recurring Transactions'],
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
    const query = listRecurringTransactionsQuerySchema.pick({ householdId: true }).parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await listUnlinkedEquivalents(householdId) });
  });

  /**
   * POST /recurring-transactions
   * Create a new recurring transaction (EDITOR+)
   * If householdId is not provided, creates a personal household automatically
   */
  app.post('/', {
    schema: {
      description: 'Create a new recurring transaction (EDITOR+)',
      tags: ['Recurring Transactions'],
      security: [{ bearerAuth: [] }],
      body: {
        type: 'object',
        properties: {
          amount: { type: 'number' },
          frequency: { type: 'string' },
        },
      },
      response: {
        201: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: 'object' },
          },
        },
      },
    },
  }, async (request, reply) => {
    const input = createRecurringTransactionSchema.parse(request.body);
    
    // If no householdId provided, ensure user has a personal household
    const householdId = input.householdId || await ensurePersonalHousehold(request);
    
    // Verify user has access to the household
    const membership = await requireEditor(request, householdId);

    const recurring = await recurringTransactionsService.createRecurringTransaction({
      ...input,
      householdId,
    }, membership.userId);

    return reply.status(201).send({
      success: true,
      data: recurring,
    });
  });

  const bodySchema = {
    type: 'object',
    required: ['householdId'],
    properties: { householdId: { type: 'string' } },
    additionalProperties: true,
  } as const;
  const okData = {
    type: 'object',
    properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
  } as const;

  /**
   * POST /recurring-transactions/detect
   * Candidates for monthly recurrences found in the expense history (read only, any member).
   */
  app.post('/detect', {
    schema: {
      description:
        'Detect recurring expenses (stable amounts and monthly bills) in the household history. Body: { householdId, minMonths?, months? }. Read only: any member.',
      tags: ['Recurring Transactions'],
      security: [{ bearerAuth: [] }],
      body: bodySchema,
      response: { 200: okData },
    },
  }, async (request, reply) => {
    const input = detectRecurringSchema.parse(request.body);
    await requireHouseholdMember(request, input.householdId);
    const data = await detectRecurringTransactions(input);
    return reply.send({ success: true, data });
  });

  /**
   * POST /recurring-transactions/detect/apply
   * Creates the recurrences for the chosen candidates (EDITOR+). The server recomputes the candidates.
   */
  app.post('/detect/apply', {
    schema: {
      description:
        'Create monthly recurrences from detected candidates (EDITOR+). Body: { householdId, minMonths?, months?, items: [{ id, amount?, dayOfMonth?, description?, followLastAmount? }] }. The server recomputes the candidates; ids that no longer exist count as skipped; idempotent. Links the history to the new recurrences without touching balances.',
      tags: ['Recurring Transactions'],
      security: [{ bearerAuth: [] }],
      body: bodySchema,
      response: { 201: okData },
    },
  }, async (request, reply) => {
    const input = detectApplySchema.parse(request.body);
    await requireEditor(request, input.householdId);
    const data = await applyDetectedRecurrences({ ...input, locale: requestLocale(request) });
    return reply.status(201).send({ success: true, data });
  });

  /**
   * GET /recurring-transactions/:recurringId
   * Get recurring transaction details
   */
  app.get<{ Params: { recurringId: string } }>(
    '/:recurringId',
    {
      schema: {
        description: 'Get recurring transaction details',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['recurringId'],
          properties: {
            recurringId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(
        request.params
      );
      const recurring =
        await recurringTransactionsService.getRecurringTransaction(recurringId);

      // Verify user has access to the household
      await requireHouseholdMember(request, recurring.householdId);

      return reply.send({
        success: true,
        data: recurring,
      });
    }
  );

  /**
   * PATCH /recurring-transactions/:recurringId
   * Update recurring transaction (EDITOR+)
   */
  app.patch<{ Params: { recurringId: string } }>(
    '/:recurringId',
    {
      schema: {
        description: 'Update recurring transaction (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['recurringId'],
          properties: {
            recurringId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(
        request.params
      );
      const input = updateRecurringTransactionSchema.parse(request.body);

      // Get recurring transaction to verify household access
      const existing =
        await recurringTransactionsService.getRecurringTransaction(recurringId);
      const membership = await requireEditor(request, existing.householdId);

      const recurring = await recurringTransactionsService.updateRecurringTransaction(
        recurringId,
        existing.householdId,
        input,
        membership.userId
      );

      return reply.send({
        success: true,
        data: recurring,
      });
    }
  );

  /**
   * DELETE /recurring-transactions/:recurringId
   * Delete recurring transaction (EDITOR+)
   */
  app.delete<{ Params: { recurringId: string } }>(
    '/:recurringId',
    {
      schema: {
        description: 'Delete recurring transaction (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['recurringId'],
          properties: {
            recurringId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(
        request.params
      );

      // Get recurring transaction to verify household access
      const existing =
        await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);

      const result = await recurringTransactionsService.deleteRecurringTransaction(
        recurringId,
        existing.householdId
      );

      return reply.send({
        success: true,
        data: result,
      });
    }
  );

  /**
   * POST /recurring-transactions/:recurringId/execute
   * Execute a recurring transaction (create actual transaction and update next run date) (EDITOR+)
   */
  app.post<{ Params: { recurringId: string } }>(
    '/:recurringId/execute',
    {
      schema: {
        description: 'Execute a recurring transaction (create actual transaction and update next run date) (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['recurringId'],
          properties: {
            recurringId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(
        request.params
      );
      const input = executeRecurringTransactionSchema.parse(request.body);

      // Get recurring transaction to verify household access
      const existing =
        await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);

      const result = await recurringTransactionsService.executeRecurringTransaction(
        recurringId,
        existing.householdId,
        input
      );

      return reply.send({
        success: true,
        data: result,
      });
    }
  );

  /**
   * POST /recurring-transactions/:recurringId/pay-next
   * Pay the next not-yet-generated occurrence now, ahead of the due date (EDITOR+). The body is optional.
   */
  app.post<{ Params: { recurringId: string } }>(
    '/:recurringId/pay-next',
    {
      schema: {
        description:
          'Create now the next occurrence of the recurrence (the one of nextRunAt), already paid, and advance the recurrence. Amount defaults to the one the early-payment discount rule gives for today; date to today; account to the recurrence account (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['recurringId'],
          properties: { recurringId: { type: 'string', format: 'uuid' } },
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
      const { recurringId } = recurringTransactionIdParamSchema.parse(request.params);
      const input = payNextOccurrenceSchema.parse(request.body ?? {});

      const existing = await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);

      const result = await recurringTransactionsService.payNextOccurrence(recurringId, existing.householdId, input);
      return reply.send({ success: true, data: result });
    }
  );
  /**
   * POST /recurring-transactions/:recurringId/skip
   * "Pular este mês" (P34 L3): the service did not charge. The recurrence moves on without creating an entry and the
   * skip is kept in its history (EDITOR+). The optional `dueDate` only skips that exact occurrence (a second tap is a 409).
   */
  app.post<{ Params: { recurringId: string } }>(
    '/:recurringId/skip',
    {
      schema: {
        description: 'Skip the next occurrence of the recurrence: it moves on without creating an entry, and the skip is kept in its history (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['recurringId'], properties: { recurringId: { type: 'string', format: 'uuid' } } },
        response: {
          200: {
            type: 'object',
            properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(request.params);
      const input = skipOccurrenceSchema.parse(request.body ?? {});
      const existing = await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);
      return reply.send({ success: true, data: await skipNextOccurrence(recurringId, existing.householdId, input) });
    }
  );

  /**
   * GET /recurring-transactions/:recurringId/occurrence-candidates
   * The unlinked entries that the adoption rule takes for the next occurrence ("Já paguei"). Read-only.
   */
  app.get<{ Params: { recurringId: string } }>(
    '/:recurringId/occurrence-candidates',
    {
      schema: {
        description: 'List the entries not linked to any recurrence that are the next occurrence of this one, best first (read-only)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['recurringId'], properties: { recurringId: { type: 'string', format: 'uuid' } } },
        response: {
          200: {
            type: 'object',
            properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(request.params);
      const existing = await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireHouseholdMember(request, existing.householdId);
      return reply.send({ success: true, data: await listOccurrenceCandidates(recurringId, existing.householdId) });
    }
  );

  /**
   * POST /recurring-transactions/:recurringId/link-transaction
   * "Já paguei" with an entry that already exists: it becomes the next occurrence and the recurrence moves on (EDITOR+).
   */
  app.post<{ Params: { recurringId: string } }>(
    '/:recurringId/link-transaction',
    {
      schema: {
        description: 'Make an existing entry the next occurrence of the recurrence: links it and moves the recurrence on (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['recurringId'], properties: { recurringId: { type: 'string', format: 'uuid' } } },
        response: {
          200: {
            type: 'object',
            properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(request.params);
      const input = linkOccurrenceSchema.parse(request.body);
      const existing = await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);
      return reply.send({ success: true, data: await linkExistingToOccurrence(recurringId, existing.householdId, input) });
    }
  );

  /**
   * POST /recurring-transactions/:recurringId/unskip
   * "Desfazer pulo": the skipped month comes back as the next occurrence (EDITOR+). Only the latest skip, while the month
   * has no occurrence meanwhile.
   */
  app.post<{ Params: { recurringId: string } }>(
    '/:recurringId/unskip',
    {
      schema: {
        description: 'Undo the latest skipped month of the recurrence: the date comes back as the next occurrence (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['recurringId'], properties: { recurringId: { type: 'string', format: 'uuid' } } },
        response: {
          200: {
            type: 'object',
            properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(request.params);
      const input = undoSkipSchema.parse(request.body ?? {});
      const existing = await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);
      return reply.send({ success: true, data: await undoSkippedOccurrence(recurringId, existing.householdId, input) });
    }
  );

  /**
   * POST /recurring-transactions/:recurringId/unlink-transaction
   * The undo of a link: the entry leaves the recurrence, the pair is remembered as refused (the job and the forecasts do not
   * link it again) and what the link changed is put back (EDITOR+).
   */
  app.post<{ Params: { recurringId: string } }>(
    '/:recurringId/unlink-transaction',
    {
      schema: {
        description: 'Undo the link of an entry to the recurrence: unlinks it, refuses the pair from now on and reverts what the link changed (EDITOR+)',
        tags: ['Recurring Transactions'],
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['recurringId'], properties: { recurringId: { type: 'string', format: 'uuid' } } },
        response: {
          200: {
            type: 'object',
            properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
          },
        },
      },
    },
    async (request, reply) => {
      const { recurringId } = recurringTransactionIdParamSchema.parse(request.params);
      const input = unlinkOccurrenceSchema.parse(request.body);
      const existing = await recurringTransactionsService.getRecurringTransaction(recurringId);
      await requireEditor(request, existing.householdId);
      return reply.send({ success: true, data: await unlinkOccurrence(recurringId, existing.householdId, input) });
    }
  );
}
