import { execSync } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * A savings of the bank linked to a goal (specs/tickets/cofrinho-na-reserva) on a real PostgreSQL: what the goal is worth,
 * the draft of a move confirmed and undone, and the net worth before and after. Invented data only. Opt-in like the other
 * *.db.test.ts (TEST_DATABASE_ADMIN_URL).
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('error', () => undefined);
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('savings linked to a goal, on a real database', () => {
  const scratch = `prumo_test_piggy_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let goals: typeof import('./savings-goals.service.js');
  let captures: typeof import('../captures/captures.service.js');
  let moves: typeof import('../captures/captures.savings.js');
  let transactions: typeof import('../transactions/transactions.service.js');
  let loadNetWorth: typeof import('../dashboard/net-worth.loader.js').loadNetWorth;
  let userId: string;
  let householdId: string;
  let accountId: string;
  let goalId: string;
  let savingsId: string;

  const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const TODAY = day('2030-03-15');
  const goal = async () => (await goals.listSavingsGoals({ householdId, today: TODAY })).find((g) => g.id === goalId)!;
  const balance = async () => (await prisma.account.findUniqueOrThrow({ where: { id: accountId } })).totalBalance.toNumber();
  const netWorth = async () => {
    const nw = await loadNetWorth({ householdId, months: 3, today: TODAY });
    return { ...nw.months.at(-1)!, past: nw.months.map((m) => m.reserves), composition: nw.composition };
  };
  const scope = () => ({ householdId, userId });
  /** What the import leaves behind for a move of 50: the draft and the estimate with the move in it. */
  const draft = async (type: 'EXPENSE' | 'INCOME' = 'EXPENSE', cents = 5000, key = 'of:move-1') => {
    const c = await prisma.capturedNotification.create({
      data: {
        householdId, userId, package: 'open-finance', title: 'Open Finance', text: 'Dinheiro reservado Cofrinho Verde', postedAt: new Date('2030-03-10T15:00:00Z'), dedupKey: key, status: 'PENDING',
        parsed: { kind: 'SAVINGS_MOVE', type, amountCents: cents, amount: cents / 100, description: type === 'EXPENSE' ? 'Guardado em Cofrinho Verde' : 'Retirado de Cofrinho Verde', accountId, source: 'open-finance', pluggyTransactionId: key.slice(3), savingsName: 'Cofrinho Verde', savingsId },
      },
    });
    await prisma.openFinanceSavings.update({ where: { id: savingsId }, data: { estimatedBalance: type === 'EXPENSE' ? 200 + cents / 100 : 200 - cents / 100, estimatedAt: new Date('2030-03-14T18:00:00Z') } });
    return c.id;
  };

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    process.env.DATABASE_URL = url.toString();
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe' });
    const mod = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = mod.prisma;
    pool = mod.testPool;
    goals = await import('./savings-goals.service.js');
    captures = await import('../captures/captures.service.js');
    moves = await import('../captures/captures.savings.js');
    transactions = await import('../transactions/transactions.service.js');
    ({ loadNetWorth } = await import('../dashboard/net-worth.loader.js'));
    userId = (await prisma.user.create({ data: { email: 'pessoa@example.com' } })).id;
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    householdId = (await prisma.household.create({ data: { name: 'Casa Exemplo' } })).id;
    accountId = (await prisma.account.create({ data: { householdId, name: 'Carteira Exemplo', type: 'CHECKING', balance: 900, totalBalance: 900, availableBalance: 900, createdAt: day('2029-01-01') } })).id;
    goalId = (await prisma.savingsGoal.create({ data: { householdId, name: 'Reserva Exemplo', targetAmount: 6000, currentAmount: 0, kind: 'EMERGENCY' } })).id;
    savingsId = (await prisma.openFinanceSavings.create({ data: { householdId, name: 'Cofrinho Verde', inPrumo: false, approxBalance: 200, balanceAsOf: day('2030-02-20'), savingsGoalId: goalId, goalSince: day('2030-02-20') } })).id;
  });

  const invest = async (amount: number) => {
    const broker = await prisma.account.create({ data: { householdId, name: 'Corretora Exemplo', type: 'INVESTMENT' } });
    const position = await prisma.investmentPosition.create({ data: { householdId, accountId: broker.id, kind: 'FIXED_INCOME', name: 'Título Exemplo', savingsGoalId: goalId } });
    await prisma.investmentMovement.create({ data: { householdId, positionId: position.id, type: 'OPENING', date: day('2030-01-10'), amount } });
  };

  it('the goal is worth its investments plus its savings, and follows the reading', async () => {
    await invest(1000);
    expect(await goal()).toMatchObject({ currentAmount: 1200, fromPositions: true, positionsCount: 1, estimated: true, savings: [{ id: savingsId, name: 'Cofrinho Verde', balance: 200, date: '2030-02-20', estimated: true }] });
    await draft();
    expect(await goal()).toMatchObject({ currentAmount: 1250, savings: [{ balance: 250, date: '2030-03-14' }] });
  });

  it('only a savings linked: the goal uses it, takes no contribution by hand and holds no money of the accounts', async () => {
    expect(await goal()).toMatchObject({ currentAmount: 200, positionsCount: 0, remaining: 5800 });
    await expect(goals.updateSavingsGoal(goalId, { currentAmount: 10 })).rejects.toMatchObject({ code: 'GOAL_HELD_IN_POSITIONS' });
    await expect(goals.addToSavingsGoal(goalId, householdId, { amount: 10 })).rejects.toMatchObject({ code: 'GOAL_HELD_IN_POSITIONS' });
  });

  it('money put away: not spending, leaves the account once, and the net worth is the same all along', async () => {
    expect(await netWorth()).toMatchObject({ cash: 900, reserves: 200, total: 1100, past: [0, 200, 200] });
    const id = await draft();
    expect(await netWorth()).toMatchObject({ cash: 900, reserves: 200, total: 1100 });

    const first = await moves.confirmSavingsMove(householdId, id);
    const again = await moves.confirmSavingsMove(householdId, id);
    expect([first.created, again.created, again.capture.transactionId]).toEqual([true, false, first.capture.transactionId]);
    expect(await balance()).toBe(850);
    const row = await prisma.transaction.findUniqueOrThrow({ where: { id: first.capture.transactionId }, include: { externalRefs: true } });
    expect(row).toMatchObject({ type: 'TRANSFER', fromAccountId: accountId, toAccountId: null, openFinanceSavingsId: savingsId, description: 'Guardado em Cofrinho Verde', date: day('2030-03-10') });
    expect(row.externalRefs.map((r) => r.ref)).toEqual(['pluggy:move-1']);

    const after = await netWorth();
    expect(after).toMatchObject({ cash: 850, reserves: 250, total: 1100, past: [0, 200, 250], savings: { expense: 0, income: 0 } });
    expect(after.composition.find((c) => c.kind === 'reserve')).toMatchObject({ amount: 250, estimated: true });
  });

  it('two confirmations at once write one', async () => {
    const id = await draft();
    const out = await Promise.all([moves.confirmSavingsMove(householdId, id), moves.confirmSavingsMove(householdId, id)]);
    expect(out.filter((r) => r.created)).toHaveLength(1);
    expect(await balance()).toBe(850);
  });

  it('money taken back goes to the account', async () => {
    const id = await draft('INCOME');
    expect(await netWorth()).toMatchObject({ cash: 900, reserves: 200, total: 1100 });
    const { capture } = await moves.confirmSavingsMove(householdId, id);
    expect(await balance()).toBe(950);
    expect(await netWorth()).toMatchObject({ cash: 950, reserves: 150, total: 1100, savings: { income: 0 } });
    await transactions.deleteTransaction(capture.transactionId, householdId);
    expect(await balance()).toBe(900);
  });

  it('deleting it gives the money back and the draft waits again', async () => {
    const id = await draft();
    const { capture } = await moves.confirmSavingsMove(householdId, id);
    await transactions.deleteTransaction(capture.transactionId, householdId);
    expect(await balance()).toBe(900);
    expect(await prisma.capturedNotification.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'PENDING', transactionId: null });
    expect(await netWorth()).toMatchObject({ total: 1100 });
    expect((await moves.confirmSavingsMove(householdId, id)).created).toBe(true);
    expect(await balance()).toBe(850);
  });

  it('a savings removed from the list later: deleting its old move still gives the money back', async () => {
    const { capture } = await moves.confirmSavingsMove(householdId, await draft());
    await prisma.openFinanceSavings.delete({ where: { id: savingsId } });
    await expect(transactions.updateTransaction(capture.transactionId, householdId, { amount: 10 })).rejects.toMatchObject({ code: 'TRANSACTION_SAVINGS_MOVE_LOCKED' });
    await transactions.deleteTransaction(capture.transactionId, householdId);
    expect(await balance()).toBe(900);
  });

  it('its amount and account are the bank ones; the description may change', async () => {
    const { capture } = await moves.confirmSavingsMove(householdId, await draft());
    await expect(transactions.updateTransaction(capture.transactionId, householdId, { amount: 10 })).rejects.toMatchObject({ code: 'TRANSACTION_SAVINGS_MOVE_LOCKED' });
    await transactions.updateTransaction(capture.transactionId, householdId, { description: 'Reserva do mês' });
    expect(await balance()).toBe(850);
  });

  it('it is never confirmed as an expense, nor by the button of the notice, nor for a savings back in the account', async () => {
    const id = await draft();
    await expect(captures.confirmCapture(scope(), id, { accountId, categoryName: 'OTHER_EXPENSES', amount: 50, date: TODAY, paid: true, type: 'EXPENSE' } as never)).rejects.toMatchObject({ code: 'CAPTURE_IS_SAVINGS_MOVE' });
    await expect(captures.linkCaptureToTransaction(scope(), id, savingsId)).rejects.toMatchObject({ code: 'CAPTURE_IS_SAVINGS_MOVE' });
    await expect(captures.confirmFromDevice(scope(), 'of:move-1')).rejects.toMatchObject({ code: 'CAPTURE_OWN_TRANSFER' });
    await prisma.openFinanceSavings.update({ where: { id: savingsId }, data: { inPrumo: true, savingsGoalId: null, goalSince: null } });
    await expect(moves.confirmSavingsMove(householdId, id)).rejects.toMatchObject({ code: 'CAPTURE_SAVINGS_GONE' });
    expect(await balance()).toBe(900);
  });

  it('dismissing it would count the money twice: refused until the user says the account balance is already right', async () => {
    for (const type of ['EXPENSE', 'INCOME'] as const) {
      const id = await draft(type, 5000, `of:move-${type}`);
      await expect(captures.dismissCapture(householdId, id)).rejects.toMatchObject({ code: 'CAPTURE_SAVINGS_BALANCE_UNSETTLED', statusCode: 409 });
      await expect(captures.dismissFromDevice(householdId, `of:move-${type}`)).rejects.toMatchObject({ code: 'CAPTURE_SAVINGS_BALANCE_UNSETTLED' });
      expect((await prisma.capturedNotification.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
      expect(await netWorth()).toMatchObject({ cash: 900, reserves: 200, total: 1100 });
      await prisma.capturedNotification.delete({ where: { id } });
    }
  });

  it('with the balance already set by hand, dismissing keeps the net worth; dismissing twice is no error', async () => {
    const id = await draft();
    await prisma.account.update({ where: { id: accountId }, data: { balance: 850, totalBalance: 850, availableBalance: 850 } });
    expect((await captures.dismissCapture(householdId, id, { balanceSettled: true })).status).toBe('DISMISSED');
    expect(await netWorth()).toMatchObject({ cash: 850, reserves: 250, total: 1100 });
    expect((await captures.dismissCapture(householdId, id)).status).toBe('DISMISSED');
  });

  it('a savings removed, or back in the account, has nothing to count twice: the draft is dismissed at once', async () => {
    const id = await draft();
    await prisma.openFinanceSavings.update({ where: { id: savingsId }, data: { inPrumo: true, savingsGoalId: null, goalSince: null } });
    expect((await captures.dismissCapture(householdId, id)).status).toBe('DISMISSED');
  });

  it('the draft of another household is not found', async () => {
    const id = await draft();
    const other = (await prisma.household.create({ data: { name: 'Outra Casa' } })).id;
    await expect(moves.confirmSavingsMove(other, id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('an emergency goal says how many months of spending it covers; other goals do not', async () => {
    const spend = (date: string, amount: number, extra: Record<string, unknown> = {}) =>
      prisma.transaction.create({ data: { householdId, accountId, type: 'EXPENSE', categoryName: 'FOOD', amount, date: day(date), ...extra } as never });
    expect((await goal()).coverage).toBeNull();
    await spend('2030-01-10', 60);
    await spend('2030-02-10', 100, { installmentId: 'serie', installmentNumber: 1, totalInstallments: 2 });
    await spend('2030-03-02', 999); // the month in course is not a full month
    // 160 in two months: 80 a month; 200 covers 2,5 and 6.000 would cover 75
    expect((await goal()).coverage).toEqual({ months: 2.5, targetMonths: 75, monthlySpending: 80, averageMonths: 2 });
    await prisma.savingsGoal.update({ where: { id: goalId }, data: { kind: 'RESERVE' } });
    expect((await goal()).coverage).toBeUndefined();
  });

  it('a retirement reads the savings too: what went in last month is contributed, not a jump of the market', async () => {
    await prisma.savingsGoal.update({
      where: { id: goalId },
      data: { kind: 'RETIREMENT', retirementIncome: 1000, retirementRealRate: 5, retirementIncomeMonth: '2029-12', targetDate: day('2050-03-01'), createdAt: day('2029-12-10') },
    });
    await moves.confirmSavingsMove(householdId, await draft());
    expect((await goal()).retirement?.previous).toMatchObject({ contributed: 50 });
  });
});
