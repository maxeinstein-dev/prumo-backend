import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../shared/db/prisma.js';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { COMPETENCE_MONTH_RE } from '../../shared/utils/competence.js';
import { loadMaxFinExport } from './maxfin-export.loader.js';
import { prismaMaxFinExportDb } from './maxfin-export.pending.js';

export const maxfinExportQuerySchema = z.object({
  month: z.string().regex(COMPETENCE_MONTH_RE, 'Expected YYYY-MM'),
  householdId: z.string().uuid().optional(),
});

const gridResponse = {
  200: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data: {
        type: 'object',
        properties: {
          month: { type: 'string' },
          tabName: { type: 'string' },
          rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
        },
      },
    },
  },
} as const;

export async function maxfinExportRoutes(app: FastifyInstance) {
  // Same authentication as every other route: the daily job of prumo-ops signs in with its token like a user.
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /export/maxfin?month=YYYY-MM
   * The month as the monthly tab of the spreadsheet (same sections and columns the importer reads), for the
   * "espelho" job to write into the `MMM (Prumo)` tab. Read only, any member of the household.
   */
  app.get('/maxfin', {
    schema: {
      description: 'The month in the layout of the monthly spreadsheet tab (rows of cells) and the name of its mirror tab. Read only',
      tags: ['Export'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          month: { type: 'string', description: 'YYYY-MM' },
          householdId: { type: 'string', format: 'uuid' },
        },
      },
      response: gridResponse,
    },
  }, async (request, reply) => {
    const query = maxfinExportQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const data = await loadMaxFinExport(prismaMaxFinExportDb(), { householdId, month: query.month });
    return reply.send({ success: true, data });
  });
}
