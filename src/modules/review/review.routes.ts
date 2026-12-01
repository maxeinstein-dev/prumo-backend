import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../shared/db/prisma.js';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { COMPETENCE_MONTH_RE } from '../../shared/utils/competence.js';
import { getReview } from './review.service.js';

export const reviewQuerySchema = z.object({
  householdId: z.string().uuid().optional(),
  month: z.string().regex(COMPETENCE_MONTH_RE, 'Expected YYYY-MM').optional(),
});

export async function reviewRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /review?month=YYYY-MM
   * Spending review (P26): suggestions of where to cut, with what each one would save. Read only.
   */
  app.get('/', {
    schema: {
      description: 'Spending review: cut suggestions of a month (P26)',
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
    const query = reviewQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const data = await getReview(prisma, { householdId, month: query.month });
    return reply.send({ success: true, data });
  });
}
