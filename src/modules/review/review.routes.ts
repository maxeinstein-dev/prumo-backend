import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../shared/db/prisma.js';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { COMPETENCE_MONTH_RE } from '../../shared/utils/competence.js';
import { categoryNameSchema } from '../categories/categories.schema.js';
import { decide, dismiss, getReview, reduceCategory, undecide, undismiss } from './review.service.js';

const monthSchema = z.string().regex(COMPETENCE_MONTH_RE, 'Expected YYYY-MM');

export const reviewQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: monthSchema.optional(),
});

/** A suggestion of review.rules.ts: its kind and key. */
export const kindKeySchema = z.object({
  householdId: z.string().uuid().optional(),
  kind: z.enum(['INCREASE', 'FIXED', 'ANT', 'DUPLICATE', 'NEW']),
  key: z.string().min(1).max(300),
});

export const decisionSchema = kindKeySchema.extend({
  month: monthSchema,
  endRecurrence: z.boolean().default(false),
});

/** L4: reduce a category through its budget, from the average of the months before `month`. */
export const reductionSchema = z.object({
  householdId: z.string().uuid().optional(),
  categoryName: categoryNameSchema,
  month: monthSchema,
  percent: z.number().int().min(0).max(90),
  /** Raise a budget in force whose limit is lower than the reduction (the preview warns first). */
  confirmHigher: z.boolean().default(false),
});

/** The preview of a reduction: the same fields in the query string. */
export const reductionPreviewSchema = reductionSchema.omit({ confirmHigher: true }).extend({
  percent: z.string().regex(/^\d{1,2}$/, 'Expected a whole percent').transform(Number).pipe(z.number().int().min(0).max(90)),
});

const anyObject = { type: 'object', additionalProperties: true } as const;

async function editorHousehold(request: FastifyRequest, householdId: string | undefined): Promise<string> {
  const id = householdId || await ensurePersonalHousehold(request);
  await requireEditor(request, id);
  return id;
}

export async function reviewRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /review?month=YYYY-MM
   * Spending review (P26): suggestions of where to cut, with what each one would save, and the check of each
   * "Cancelei". Dismissed and decided suggestions are left out. Read only.
   */
  app.get('/', {
    schema: {
      description: 'Spending review: cut suggestions of a month and the check of each "Cancelei" (P26)',
      tags: ['Review'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string' },
        },
      },
      response: {
        200: { type: 'object', properties: { success: { type: 'boolean' }, data: anyObject } },
      },
    },
  }, async (request, reply) => {
    const query = reviewQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const data = await getReview(prisma, { householdId, month: query.month });
    return reply.send({ success: true, data });
  });

  /** POST /review/dismissals — hide a suggestion (EDITOR+). */
  app.post('/dismissals', {
    schema: { description: 'Dismiss a review suggestion (EDITOR+)', tags: ['Review'], security: [{ bearerAuth: [] }], body: anyObject },
  }, async (request, reply) => {
    const input = kindKeySchema.parse(request.body);
    const householdId = await editorHousehold(request, input.householdId);
    await dismiss(prisma, { householdId, kind: input.kind, key: input.key });
    return reply.status(204).send();
  });

  /** DELETE /review/dismissals?kind=&key= — show a dismissed suggestion again (EDITOR+). */
  app.delete('/dismissals', {
    schema: { description: 'Undo a dismissal (EDITOR+)', tags: ['Review'], security: [{ bearerAuth: [] }], querystring: anyObject },
  }, async (request, reply) => {
    const input = kindKeySchema.parse(request.query);
    const householdId = await editorHousehold(request, input.householdId);
    await undismiss(prisma, { householdId, kind: input.kind, key: input.key });
    return reply.status(204).send();
  });

  /** POST /review/decisions — "Cancelei" on a FIXED or ANT suggestion; optionally ends its recurrence (EDITOR+). */
  app.post('/decisions', {
    schema: { description: '"Cancelei" on a FIXED or ANT suggestion (EDITOR+)', tags: ['Review'], security: [{ bearerAuth: [] }], body: anyObject },
  }, async (request, reply) => {
    const input = decisionSchema.parse(request.body);
    const householdId = await editorHousehold(request, input.householdId);
    const data = await decide(prisma, { householdId, kind: input.kind, key: input.key, month: input.month, endRecurrence: input.endRecurrence });
    return reply.send({ success: true, data });
  });

  /** DELETE /review/decisions?kind=&key= — undo a "Cancelei"; an ended recurrence stays ended (EDITOR+). */
  app.delete('/decisions', {
    schema: { description: 'Undo a "Cancelei" (EDITOR+)', tags: ['Review'], security: [{ bearerAuth: [] }], querystring: anyObject },
  }, async (request, reply) => {
    const input = kindKeySchema.parse(request.query);
    const householdId = await editorHousehold(request, input.householdId);
    await undecide(prisma, { householdId, kind: input.kind, key: input.key });
    return reply.status(204).send();
  });

  /** POST /review/reductions — L4: budget of a category = average of the months before minus a percent (EDITOR+). */
  app.post('/reductions', {
    schema: { description: 'Reduce a category: set its budget from the recent average minus a percent (EDITOR+)', tags: ['Review'], security: [{ bearerAuth: [] }], body: anyObject },
  }, async (request, reply) => {
    const input = reductionSchema.parse(request.body);
    const householdId = await editorHousehold(request, input.householdId);
    const data = await reduceCategory(prisma, { householdId, categoryName: input.categoryName, month: input.month, percent: input.percent, confirmHigher: input.confirmHigher });
    return reply.send({ success: true, data });
  });

  /** GET /review/reductions?categoryName=&month=&percent= — preview of a reduction: the numbers and the limit in force; writes nothing. */
  app.get('/reductions', {
    schema: { description: 'Preview a category reduction: average, new limit and the limit in force. Read only', tags: ['Review'], security: [{ bearerAuth: [] }], querystring: anyObject },
  }, async (request, reply) => {
    const input = reductionPreviewSchema.parse(request.query);
    const householdId = input.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const data = await reduceCategory(prisma, { householdId, categoryName: input.categoryName, month: input.month, percent: input.percent, dryRun: true });
    return reply.send({ success: true, data });
  });
}
