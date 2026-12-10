import { execSync } from 'node:child_process';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P39 L2 on a real PostgreSQL: the "essential" mark of a category (Ajustes > Categorias) and "where to cut" without the
 * essential spending. Invented data only.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (any database of it). The test creates its own scratch
 * database, applies the migrations, runs the scenarios and drops it. Never point it at a server that holds real data.
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireHouseholdMember: vi.fn(async () => ({})),
  requireEditor: vi.fn(async () => ({})),
  ensurePersonalHousehold: vi.fn(async () => globalThis.__p39Household as string),
}));

declare global {
  // eslint-disable-next-line no-var
  var __p39Household: string | undefined;
}

describe.skipIf(!adminUrl)('P39 L2: essential categories, on a real database', () => {
  const scratch = `prumo_test_p39l2_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let app: FastifyInstance;
  let householdId: string;

  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { authorization: 'Bearer test' }, ...(payload !== undefined && { payload: payload as object }) });
  const categories = async () => {
    const res = await call('GET', '/categories?type=EXPENSE');
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as Array<{ id: string; name: string; isSystem: boolean; isEssential: boolean }>;
  };
  const essentialIds = async () => (await categories()).filter((c) => c.isEssential).map((c) => c.id).sort();

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;

    const { createPersonalHousehold } = await import('../households/households.service.js');
    const user = await prisma.user.create({ data: { email: 'essencial@example.com' } });
    householdId = (await createPersonalHousehold(user.id, 'essencial@example.com')).id;
    globalThis.__p39Household = householdId;

    const { categoryRoutes } = await import('./categories.routes.js');
    const { reviewRoutes } = await import('../review/review.routes.js');
    const { errorHandler } = await import('../../shared/errors/error-handler.js');
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    await app.register(categoryRoutes, { prefix: '/categories' });
    await app.register(reviewRoutes, { prefix: '/review' });
    await app.ready();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('a new household starts with housing, health and education marked, and nothing else', async () => {
    const list = await categories();
    expect(list.every((c) => typeof c.isEssential === 'boolean')).toBe(true);
    expect(await essentialIds()).toEqual(['EDUCATION', 'HEALTHCARE', 'HOUSING', 'UTILITIES']);
  });

  it('a new custom category starts marked when its name is one the default groups know for housing, health or education (any case or accent), else not', async () => {
    const create = async (name: string, type = 'EXPENSE') => {
      const res = await call('POST', '/categories', { name, type });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data as { id: string };
    };
    const saude = await create('Saúde da família');
    const casa = await create('CASA');
    const condominio = await create('Condomínio');
    const mercado = await create('Mercadinho');
    const incomeCasa = await create('Moradia extra', 'INCOME');
    const marked = new Set(await essentialIds());
    expect(marked.has(casa.id)).toBe(true);
    expect(marked.has(condominio.id)).toBe(true);
    expect(marked.has(mercado.id)).toBe(false);
    // "Saúde da família" is not exactly a name the default groups know: only an exact name starts marked
    expect(marked.has(saude.id)).toBe(false);
    expect(marked.has(incomeCasa.id)).toBe(false);
  });

  it('the switch marks and unmarks a system and a custom category; only expense categories take it', async () => {
    const mercado = (await categories()).find((c) => c.name === 'Mercadinho')!;
    let res = await call('PUT', `/categories/${mercado.id}/essential`, { essential: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ id: mercado.id, isEssential: true });
    expect((await essentialIds())).toContain(mercado.id);

    res = await call('PUT', '/categories/GROCERIES/essential', { essential: true });
    expect(res.statusCode, res.body).toBe(200);
    res = await call('PUT', '/categories/GROCERIES/essential', { essential: true });
    expect(res.statusCode, res.body).toBe(200);
    expect((await essentialIds()).filter((id) => id === 'GROCERIES')).toEqual(['GROCERIES']);

    res = await call('PUT', '/categories/GROCERIES/essential', { essential: false });
    expect(res.statusCode, res.body).toBe(200);
    res = await call('PUT', `/categories/${mercado.id}/essential`, { essential: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(await essentialIds()).not.toContain('GROCERIES');
    expect(await essentialIds()).not.toContain(mercado.id);

    res = await call('PUT', '/categories/SALARY/essential', { essential: true });
    expect(res.statusCode).toBe(400);
    res = await call('PUT', '/categories/NOT_A_CATEGORY/essential', { essential: true });
    expect(res.statusCode).toBe(400);
  });

  it('where to cut: rent of 1500 is out of the yearly saving, the streaming of 37.40 is in', async () => {
    const account = await prisma.account.create({ data: { householdId, name: 'Conta Teste', type: 'CHECKING', balance: 0, totalBalance: 0, availableBalance: 0 } });
    const recurrence = (description: string, categoryName: string, amount: number) =>
      prisma.recurringTransaction.create({
        data: { householdId, accountId: account.id, description, categoryName, amount, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2026, 11, 5), isActive: true } as never,
      });
    await recurrence('Aluguel', 'HOUSING', 1500);
    await recurrence('Streaming Exemplo', 'SUBSCRIPTIONS', 37.4);

    const res = await call('GET', '/review?month=2026-11');
    expect(res.statusCode, res.body).toBe(200);
    const data = res.json().data as { suggestions: Array<{ label: string; essential: boolean }>; totals: { yearlyCents: number } };
    expect(data.totals.yearlyCents).toBe(3740 * 12);
    expect(data.suggestions.find((s) => s.label === 'Aluguel')).toMatchObject({ essential: true });
    expect(data.suggestions.find((s) => s.label === 'Streaming Exemplo')).toMatchObject({ essential: false });
  });

  it('where to cut: a category marked by hand leaves the saving too, and comes back when unmarked', async () => {
    const plan = (await prisma.category.create({ data: { householdId, name: 'Plano Exemplo', type: 'EXPENSE' } })).id;
    const account = await prisma.account.findFirstOrThrow({ where: { householdId } });
    await prisma.recurringTransaction.create({
      data: { householdId, accountId: account.id, description: 'Mensalidade Exemplo', categoryName: `CUSTOM:${plan}`, amount: 200, frequency: 'MONTHLY', startDate: new Date(2026, 0, 5), nextRunAt: new Date(2026, 11, 5), isActive: true } as never,
    });
    const yearly = async () => ((await call('GET', '/review?month=2026-11')).json().data as { totals: { yearlyCents: number } }).totals.yearlyCents;

    expect(await yearly()).toBe((3740 + 20000) * 12);
    expect((await call('PUT', `/categories/${plan}/essential`, { essential: true })).statusCode).toBe(200);
    expect(await yearly()).toBe(3740 * 12);
    expect((await call('PUT', `/categories/${plan}/essential`, { essential: false })).statusCode).toBe(200);
    expect(await yearly()).toBe((3740 + 20000) * 12);
  });

  it('where to cut: a housing-group category stays out even when it is not marked', async () => {
    const { ensureDefaultGroups } = await import('../category-groups/category-groups.service.js');
    await ensureDefaultGroups(householdId);
    await prisma.categoryEssential.deleteMany({ where: { householdId, categoryName: 'HOUSING' } });
    const res = await call('GET', '/review?month=2026-11');
    const data = res.json().data as { totals: { yearlyCents: number }; suggestions: Array<{ label: string; essential: boolean }> };
    expect(data.suggestions.find((s) => s.label === 'Aluguel')).toMatchObject({ essential: true });
    expect(data.totals.yearlyCents).toBe(3740 * 12 + 20000 * 12);
  });

  it('deleting a custom category takes its mark along', async () => {
    const temp = (await call('POST', '/categories', { name: 'Aluguel', type: 'EXPENSE' })).json().data as { id: string };
    expect(await prisma.categoryEssential.count({ where: { householdId, categoryName: `CUSTOM:${temp.id}` } })).toBe(1);
    expect((await call('DELETE', `/categories/${temp.id}`)).statusCode).toBe(200);
    expect(await prisma.categoryEssential.count({ where: { householdId, categoryName: `CUSTOM:${temp.id}` } })).toBe(0);
  });

  it('merging a marked category into an unmarked one keeps the spending out of "where to cut": the target takes the mark', async () => {
    const make = async (name: string) => (await call('POST', '/categories', { name, type: 'EXPENSE' })).json().data as { id: string };
    const from = await make('Energia');
    const into = await make('Reserva Exemplo');
    expect(await prisma.categoryEssential.count({ where: { householdId, categoryName: `CUSTOM:${from.id}` } })).toBe(1);
    expect(await prisma.categoryEssential.count({ where: { householdId, categoryName: `CUSTOM:${into.id}` } })).toBe(0);
    const res = await call('POST', `/categories/${from.id}/merge`, { targetCategoryId: into.id });
    expect(res.statusCode, res.body).toBe(200);
    expect(await prisma.categoryEssential.count({ where: { householdId, categoryName: `CUSTOM:${from.id}` } })).toBe(0);
    expect(await prisma.categoryEssential.count({ where: { householdId, categoryName: `CUSTOM:${into.id}` } })).toBe(1);
  });
});
