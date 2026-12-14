import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * O saldo da conta de investimento acompanha o caixa da corretora (14/12/2026): uma compra (sem outsideCash) tira do
 * accounts.balance, uma venda ou um rendimento devolve, apagar o movimento desfaz, e o cashBalance passa a ser o próprio
 * saldo (sem somar os movimentos de novo). Em banco PostgreSQL de verdade; dados inventados.
 *
 * Opt-in: defina TEST_DATABASE_ADMIN_URL (node ../../tools/with-smoke-pg.mjs npx vitest run ...).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('o saldo da conta de investimento acompanha o caixa, em banco de verdade', () => {
  const scratch = `prumo_test_invcash_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./investments.service.js');
  let accountsSvc: typeof import('../accounts/accounts.service.js');
  let netWorth: typeof import('../dashboard/net-worth.loader.js');
  let portfolio: typeof import('./portfolio.loader.js');
  let compare: typeof import('../open-finance/open-finance.investments.js');
  let householdId: string;
  let broker: string;
  let position: string;
  let n = 0;

  const rowOf = async () => prisma.account.findUniqueOrThrow({ where: { id: broker } });
  const balance = async () => Number((await rowOf()).balance);
  const fields = async () => {
    const a = await rowOf();
    return [Number(a.balance), Number(a.totalBalance), Number(a.availableBalance)];
  };
  const pos = async () => svc.loadPosition(position);
  const move = async (input: Record<string, unknown>) => svc.createMovement(await pos(), { sourceRef: `t:${++n}`, ...input } as never);
  const buy = (amount: number, over: Record<string, unknown> = {}) => move({ type: 'BUY', date: '2026-12-10', quantity: 1, amount, ...over });
  const summary = async () => (await svc.listPositions(await svc.loadAccount(broker), {})).summary;
  const reset = async (value: number) => {
    await prisma.investmentMovement.deleteMany({ where: { householdId } });
    await prisma.account.update({ where: { id: broker }, data: { balance: value, totalBalance: value, availableBalance: value } });
  };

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
    svc = await import('./investments.service.js');
    accountsSvc = await import('../accounts/accounts.service.js');
    netWorth = await import('../dashboard/net-worth.loader.js');
    portfolio = await import('./portfolio.loader.js');
    compare = await import('../open-finance/open-finance.investments.js');

    householdId = (await prisma.household.create({ data: { name: 'Casa Teste' } })).id;
    broker = (await prisma.account.create({ data: { householdId, name: 'Corretora Teste', type: 'INVESTMENT', balance: 1000, totalBalance: 1000, availableBalance: 1000 } })).id;
    position = (await prisma.investmentPosition.create({ data: { householdId, accountId: broker, kind: 'STOCK_EXCHANGE', ticker: 'TSTA11', name: 'Fundo Teste Alfa' } })).id;
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('uma compra tira do saldo da conta (os três campos) e a lista de contas, o caixa e o patrimônio mostram X - Y uma vez só', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    await buy(120);

    expect(await fields()).toEqual([880, 880, 880]);
    const listed = (await accountsSvc.listAccounts({ householdId, includeInactive: false } as never)) as { accounts?: Array<{ id: string; balance: number }> } | Array<{ id: string; balance: number }>;
    const rows = Array.isArray(listed) ? listed : (listed.accounts ?? []);
    expect(rows.find((a) => a.id === broker)!.balance).toBe(880);

    const s = await summary();
    expect(s.accountBalance).toBe(880);
    expect(s.cashBalance).toBe(880); // não abate de novo
    const nw = await netWorth.loadNetWorth({ householdId, months: 1, today: new Date('2026-12-14T12:00:00Z') });
    const item = nw.composition.find((c) => c.id === broker)!;
    expect(item.amount).toBe(s.totalValue);
    expect(s.totalValue).toBe(s.positionsValue + 880);
  });

  it('uma venda devolve o valor ao saldo', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    await move({ type: 'SELL', date: '2026-12-11', quantity: 2, amount: 130 });
    expect(await fields()).toEqual([1130, 1130, 1130]);
    expect((await summary()).cashBalance).toBe(1130);
  });

  it('um rendimento (INCOME) fora do caixa não mexe; um dentro do caixa soma', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    await move({ type: 'INCOME', date: '2026-12-11', amount: 7, outsideCash: true });
    expect(await balance()).toBe(1000);
    await move({ type: 'INCOME', date: '2026-12-12', amount: 3.5 });
    expect(await balance()).toBe(1003.5);
  });

  it('compra com outsideCash=true e a abertura (OPENING) não mexem no saldo', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500 });
    await buy(90, { outsideCash: true });
    expect(await fields()).toEqual([1000, 1000, 1000]);
    expect((await summary()).cashBalance).toBe(1000);
  });

  it('apagar o movimento desfaz o efeito, e apagar a venda tira de volta', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    const b = (await buy(120)).movement;
    const sold = (await move({ type: 'SELL', date: '2026-12-11', quantity: 1, amount: 40 })).movement;
    expect(await balance()).toBe(920);
    await svc.deleteMovement(await pos(), b.id);
    expect(await fields()).toEqual([1040, 1040, 1040]);
    await svc.deleteMovement(await pos(), sold.id);
    expect(await fields()).toEqual([1000, 1000, 1000]);
  });

  it('uma compra que o saldo da conta não pode registrar (quantidade inválida) não mexe no saldo', async () => {
    await reset(1000);
    await expect(move({ type: 'SELL', date: '2026-12-11', quantity: 5, amount: 40 })).rejects.toMatchObject({ statusCode: 400 });
    expect(await balance()).toBe(1000);
  });

  it('o mesmo sourceRef repetido (409) não baixa o saldo duas vezes', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    await move({ type: 'BUY', date: '2026-12-10', quantity: 1, amount: 100, sourceRef: 'notif:igual' });
    await expect(move({ type: 'BUY', date: '2026-12-10', quantity: 1, amount: 100, sourceRef: 'notif:igual' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await balance()).toBe(900);
  });

  it('a carteira (portfolio) lê o mesmo caixa, sem somar os movimentos de novo', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    await buy(120);
    const p = await portfolio.loadPortfolio({ householdId, asOf: '2026-12-14' });
    expect(p.summary.cashCents).toBe(88_000);
  });

  it('a conferência do Open Finance compara o caixa da corretora com o saldo da conta', async () => {
    await reset(1000);
    await move({ type: 'OPENING', date: '2026-01-10', quantity: 10, amount: 500, outsideCash: true });
    await buy(120);
    const s = await summary();
    const result = compare.compareInvestments({
      bank: [],
      bankCashCents: 88_000,
      prumo: { summary: { cashBalance: s.cashBalance, totalValue: s.totalValue }, positions: [] } as never,
    }) as { cash: { bankCents: number; prumoCents: number; matches?: boolean; ok?: boolean } };
    expect(result.cash.prumoCents).toBe(88_000);
    expect(result.cash.bankCents).toBe(result.cash.prumoCents);
  });
});
