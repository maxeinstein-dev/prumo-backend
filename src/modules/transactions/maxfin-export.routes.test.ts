import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { ensurePersonalHousehold, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { loadMaxFinExport } from './maxfin-export.loader.js';
import { maxfinExportRoutes } from './maxfin-export.routes.js';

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
vi.mock('../../shared/db/prisma.js', () => ({ prisma: { marker: 'prisma' } }));
vi.mock('./maxfin-export.loader.js', () => ({ loadMaxFinExport: vi.fn() }));

const HH = '11111111-1111-4111-8111-111111111111';
const AUTH = { authorization: 'Bearer test' };
const GRID = { month: '2026-12', tabName: 'DEZ (Prumo)', rows: [['Espelho do Prumo\nMês de dezembro de 2026', '', '', '', '', '', '', '', '', ''], ['', 'Total', '', '', '', '', 'R$ 0,00', 'R$ 0,00', '', '']] };

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify({ logger: false });
  app.setErrorHandler(errorHandler);
  await app.register(maxfinExportRoutes, { prefix: '/export' });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireHouseholdMember).mockResolvedValue({} as never);
  vi.mocked(ensurePersonalHousehold).mockResolvedValue(HH);
  vi.mocked(loadMaxFinExport).mockResolvedValue(GRID);
});

const get = (query: string, headers: Record<string, string> = AUTH) => app.inject({ method: 'GET', url: `/export/maxfin${query}`, headers });

describe('GET /export/maxfin', () => {
  it('401 without credentials, before anything is read', async () => {
    const res = await get('?month=2026-12', {});
    expect(res.statusCode).toBe(401);
    expect(loadMaxFinExport).not.toHaveBeenCalled();
  });

  it('400 when the month is missing or is not YYYY-MM', async () => {
    for (const query of ['', '?month=2026-13', '?month=dez', '?month=2026-1', '?month=2026-12-01']) {
      const res = await get(query);
      expect(res.statusCode, query).toBe(400);
    }
    expect(loadMaxFinExport).not.toHaveBeenCalled();
  });

  it('200 with the month, the tab name and the grid, for the personal household of the caller', async () => {
    const res = await get('?month=2026-12');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, data: GRID });
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), HH);
    expect(loadMaxFinExport).toHaveBeenCalledWith(expect.anything(), { householdId: HH, month: '2026-12' });
  });

  it('uses the household of the query when given (and checks the caller belongs to it)', async () => {
    const other = '22222222-2222-4222-8222-222222222222';
    const res = await get(`?month=2026-12&householdId=${other}`);
    expect(res.statusCode).toBe(200);
    expect(ensurePersonalHousehold).not.toHaveBeenCalled();
    expect(requireHouseholdMember).toHaveBeenCalledWith(expect.anything(), other);
    expect(loadMaxFinExport).toHaveBeenCalledWith(expect.anything(), { householdId: other, month: '2026-12' });
  });

  it('403 when the caller is not a member of the household, and nothing is read', async () => {
    vi.mocked(requireHouseholdMember).mockRejectedValue(new ForbiddenError());
    const res = await get('?month=2026-12');
    expect(res.statusCode).toBe(403);
    expect(loadMaxFinExport).not.toHaveBeenCalled();
  });

  it('refuses a householdId that is not a UUID', async () => {
    const res = await get('?month=2026-12&householdId=abc');
    expect(res.statusCode).toBe(400);
  });
});
