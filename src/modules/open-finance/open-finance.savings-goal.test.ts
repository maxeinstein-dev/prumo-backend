import { describe, expect, it, vi } from 'vitest';

import type { BankLine } from './open-finance.classify.js';
import { importOpenFinance, type ImportDb } from './open-finance.import.js';
import { estimatedSavingsBalance, ignoredSavingsNames, savingsMovesOfGoals, splitYieldsByDay, type SavingsConfig } from './open-finance.savings.js';
import { replaceSavings, type SavingsDb } from './open-finance.savings.service.js';
import type { PluggyAccount, PluggyClient, PluggyTransaction } from './pluggy.client.js';

// Savings linked to a goal (specs/tickets/cofrinho-na-reserva). Invented names and values only.
const DAILY: SavingsConfig = { name: 'Cofrinho Azul', aliases: [], inPrumo: true, approxCents: 100_000, asOf: '2026-11-30' };
const RESERVE: SavingsConfig = { name: 'Cofrinho Verde', aliases: [], inPrumo: false, approxCents: 100_000, asOf: '2026-11-30', goalSince: '2026-11-30' };

let seq = 0;
const line = (date: string, cents: number, kind: BankLine['kind'], savingsName: string | null = null): BankLine => ({
  id: `l-${++seq}`, pluggyAccountId: 'pa', prumoAccountId: 'acc', date, cents, description: 'x', kind, savingsName,
});

describe('yield split by balance and rate', () => {
  it('same balance, rates 130 and 100: 2,30 becomes 1,30 and 1,00', () => {
    const lines = [line('2026-12-02', 230, 'yield')];
    const daily = { ...DAILY, ratePercent: 130 };
    const reserve = { ...RESERVE, ratePercent: 100 };
    expect(splitYieldsByDay(lines, [daily, reserve])).toEqual([{ date: '2026-12-02', cents: 230, prumoCents: 130 }]);
    expect(estimatedSavingsBalance(reserve, '2026-12-02', lines, [daily, reserve])).toBe(100_100);
  });

  it('without any rate the split is by balance only; a savings without rate counts as 100', () => {
    const lines = [line('2026-12-02', 230, 'yield')];
    expect(splitYieldsByDay(lines, [DAILY, RESERVE])[0]!.prumoCents).toBe(115);
    expect(splitYieldsByDay(lines, [{ ...DAILY, ratePercent: 130 }, RESERVE])[0]!.prumoCents).toBe(130);
  });
});

describe('a savings that became the reserve on a day', () => {
  it('up to that day its yield is of the account; after it, of the goal', () => {
    const since: SavingsConfig = { ...RESERVE, goalSince: '2026-12-10', asOf: '2026-12-10' };
    const split = splitYieldsByDay([line('2026-12-09', 200, 'yield'), line('2026-12-12', 200, 'yield')], [DAILY, since]);
    expect(split.map((d) => d.prumoCents)).toEqual([200, 100]);
  });

  it('only its moves after that day are of the goal', () => {
    const before = line('2026-11-30', -5000, 'savings', 'Cofrinho Verde');
    const after = line('2026-12-01', -5000, 'savings', 'cofrinho verde');
    const other = line('2026-12-01', -5000, 'savings', 'Cofrinho Azul');
    expect(savingsMovesOfGoals([before, after, other], [DAILY, RESERVE]).map((m) => m.line.id)).toEqual([after.id]);
  });

  it('it is not money outside Prumo: a payment made with it is spending', () => {
    expect(ignoredSavingsNames([RESERVE, { ...RESERVE, name: 'Cofrinho Pai', goalSince: null }])).toEqual(['Cofrinho Pai']);
  });
});

it('two daily savings at once: money passed from one to the other does not change their sum', () => {
  const next: SavingsConfig = { ...DAILY, name: 'Cofrinho Novo', approxCents: 0 };
  const lines = [line('2026-12-01', 30_000, 'savings', 'Cofrinho Azul'), line('2026-12-01', -30_000, 'savings', 'Cofrinho Novo')];
  const all = [DAILY, next];
  expect(all.map((s) => estimatedSavingsBalance(s, '2026-12-02', lines, all))).toEqual([70_000, 30_000]);
});

const HH = 'aaaaaaaa-0000-4000-8000-0000000000ff';
const ITEM = 'aaaaaaaa-0000-4000-8000-00000000000a';
const PW = 'bbbbbbbb-0000-4000-8000-0000000000a1';
const ACC = 'cccccccc-0000-4000-8000-000000000001';
const GOAL = 'eeeeeeee-0000-4000-8000-000000000001';
const SAV = 'ffffffff-0000-4000-8000-000000000001';
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const NOW = new Date('2026-12-02T15:00:00.000Z');

const pluggyLine = (date: string, amount: number, description: string): PluggyTransaction => ({
  id: `dddddddd-0000-4000-8000-${String(++seq).padStart(12, '0')}`, accountId: PW, date, amount, description, type: amount < 0 ? 'DEBIT' : 'CREDIT', status: 'POSTED',
});

type Row = Record<string, any>;
function setup(lines: PluggyTransaction[], saving: Row = {}, options: { blocked?: boolean; importFrom?: string } = {}) {
  const state = {
    links: [{ id: 'link', pluggyItemId: ITEM, pluggyAccountId: PW, accountId: ACC, importFrom: day(options.importFrom ?? '2026-11-01') }] as Row[],
    captures: [] as Row[],
    savings: [{
      id: SAV, name: 'Cofrinho Verde', aliases: [], inPrumo: false, approxBalance: '200.00', balanceAsOf: day('2026-11-30'), ratePercent: null,
      savingsGoalId: GOAL, goalSince: day('2026-11-30'), estimatedBalance: null, estimatedAt: null, anchorBalance: null, anchorDate: null, ...saving,
    }] as Row[],
  };
  const db = {
    openFinanceLink: { findMany: vi.fn(async () => state.links), update: vi.fn(async ({ data }: Row) => Object.assign(state.links[0]!, data)) },
    account: { findMany: vi.fn(async () => [{ id: ACC, type: 'CHECKING' }]) },
    openFinanceSavings: {
      findMany: vi.fn(async () => state.savings),
      update: vi.fn(async ({ where, data }: Row) => Object.assign(state.savings.find((s) => s.id === where.id)!, data)),
    },
    transaction: { findMany: vi.fn(async () => []) },
    transactionExternalRef: { findMany: vi.fn(async () => []), createMany: vi.fn(async () => ({ count: 0 })) },
    capturedNotification: {
      findMany: vi.fn(async () => state.captures),
      createMany: vi.fn(async ({ data }: Row) => {
        for (const c of data) if (!state.captures.some((x) => x.dedupKey === c.dedupKey)) state.captures.push(c);
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    captureAccountRule: { findMany: vi.fn(async () => []) },
    captureCardRule: { findMany: vi.fn(async () => []) },
    householdMember: { findFirst: vi.fn(async () => ({ userId: 'owner' })) },
  };
  const account: PluggyAccount = { id: PW, itemId: ITEM, type: 'BANK', subtype: 'CHECKING_ACCOUNT', name: 'Conta', marketingName: null, number: '0', balance: 10, currencyCode: 'BRL' };
  const client = {
    checkCredentials: vi.fn(async () => 'ok' as const),
    getItem: vi.fn(async (id: string) => ({ id, status: options.blocked ? 'LOGIN_ERROR' : 'UPDATED', executionStatus: options.blocked ? 'USER_AUTHORIZATION_EXPIRED' : 'SUCCESS', consentExpiresAt: null, connectorName: null })),
    listAccounts: vi.fn(async () => [account]),
    listInvestments: vi.fn(async () => []),
    listBills: vi.fn(async () => []),
    listCards: vi.fn(async () => []),
    listTransactions: vi.fn(async (_id: string, range: { from: string; to: string }) => lines.filter((l) => l.date >= range.from && l.date <= range.to)),
  } as unknown as PluggyClient;
  return { state, run: (now = NOW) => importOpenFinance({ householdId: HH, db: db as unknown as ImportDb, client, now }) };
}

describe('importOpenFinance with a savings linked to a goal', () => {
  it('a move into it updates the stored estimate and makes one draft; its unnamed account side makes none', async () => {
    const { state, run } = setup([pluggyLine('2026-12-01', -50, 'Dinheiro reservado Cofrinho Verde'), pluggyLine('2026-12-01', 50, 'Dinheiro reservado')]);
    await run();
    await run();
    expect(state.savings[0]).toMatchObject({ estimatedBalance: 250, estimatedAt: NOW, approxBalance: '200.00' });
    expect(state.captures).toHaveLength(1);
    expect(state.captures[0]!.parsed).toMatchObject({ kind: 'SAVINGS_MOVE', type: 'EXPENSE', amountCents: 5000, accountId: ACC, savingsId: SAV, savingsName: 'Cofrinho Verde', description: 'Guardado em Cofrinho Verde' });
    // The money left the account: the bank balance compared with Prumo's does not hold it
    expect(state.links[0]).toMatchObject({ bankBalance: 10, bankBalanceEstimated: false });
  });

  it('a withdrawal is an income draft, and the payment made with it is a draft of its own', async () => {
    const { state, run } = setup([pluggyLine('2026-12-01', 50, 'Dinheiro retirado Cofrinho Verde'), pluggyLine('2026-12-01', -50, 'Dinheiro retirado'), pluggyLine('2026-12-01', -50, 'Pix enviado Feira')]);
    await run();
    expect(state.savings[0]!.estimatedBalance).toBe(150);
    expect(state.captures.map((c) => [c.parsed.kind, c.parsed.type]).sort()).toEqual([['PIX_OUT', 'EXPENSE'], ['SAVINGS_MOVE', 'INCOME']]);
  });

  it('a move of the day it became the reserve, or before, makes no draft', async () => {
    const { state, run } = setup([pluggyLine('2026-11-30', -50, 'Dinheiro reservado Cofrinho Verde'), pluggyLine('2026-11-20', -70, 'Dinheiro reservado Cofrinho Verde')]);
    await run();
    expect(state.captures).toEqual([]);
    expect(state.savings[0]!.estimatedBalance).toBe(200);
  });

  it('a bank that does not answer keeps the last value and its date', async () => {
    const { state, run } = setup([pluggyLine('2026-12-01', -50, 'Dinheiro reservado Cofrinho Verde')], { estimatedBalance: '210.00', estimatedAt: day('2026-12-01') }, { blocked: true });
    await run();
    expect(state.savings[0]).toMatchObject({ estimatedBalance: '210.00', estimatedAt: day('2026-12-01') });
  });

  it('months later the moves since the registered day still count, though the bank lists only the last weeks', async () => {
    const all = [pluggyLine('2026-12-20', -50, 'Dinheiro reservado Cofrinho Verde'), pluggyLine('2027-02-20', -30, 'Dinheiro reservado Cofrinho Verde'), pluggyLine('2027-04-10', 1, 'Rendimentos')];
    const { state, run } = setup(all);
    for (const now of ['2026-12-21', '2027-01-10', '2027-01-30', '2027-02-21', '2027-03-15', '2027-04-20']) await run(new Date(`${now}T15:00:00.000Z`));
    expect(state.savings[0]!.estimatedBalance).toBe(281);
    // The support balance walked with the readings, always some days behind
    expect(state.savings[0]!.anchorDate).toEqual(day('2027-04-05'));
  });

  it('a yield of before the period read is not drafted now, though the bank is read further back for the balance', async () => {
    const { state, run } = setup([pluggyLine('2026-12-02', 9, 'Rendimentos')], { inPrumo: true, savingsGoalId: null, goalSince: null }, { importFrom: '2026-12-01' });
    await run(new Date('2027-03-10T15:00:00.000Z'));
    expect(state.savings[0]!.estimatedBalance).toBe(209);
    expect(state.captures).toEqual([]);
  });

  it('a long time without reading: the moves are read since the last support balance', async () => {
    const { state, run } = setup([pluggyLine('2026-12-20', -50, 'Dinheiro reservado Cofrinho Verde')]);
    await run(new Date('2027-03-10T15:00:00.000Z'));
    expect(state.savings[0]!.estimatedBalance).toBe(250);
  });
});

describe('replaceSavings keeps the link with the goal', () => {
  const row = { id: SAV, name: 'Cofrinho Verde', aliases: [], inPrumo: false, approxBalance: '200.00', balanceAsOf: day('2026-11-30'), ratePercent: '100.00', savingsGoalId: GOAL, goalSince: day('2026-11-30'), estimatedBalance: '250.00', estimatedAt: NOW, anchorBalance: '200.00', anchorDate: day('2026-11-30') };
  function fake(rows: Row[] = [row], goals: string[] = [GOAL]) {
    let table: Row[] = rows.map((r) => ({ ...r }));
    let n = 0;
    const db: Row = {
      openFinanceSavings: {
        findMany: async () => table,
        deleteMany: async ({ where }: Row) => { table = table.filter((r) => !where.id.in.includes(r.id)); },
        update: async ({ where, data }: Row) => Object.assign(table.find((r) => r.id === where.id)!, data),
        create: async ({ data }: Row) => { table.push({ id: `new-${++n}`, ...data }); },
      },
      savingsGoal: { count: async ({ where }: Row) => goals.filter((g) => where.id.in.includes(g)).length },
    };
    db.$transaction = async (fn: (tx: Row) => unknown) => fn(db);
    return { db: db as unknown as SavingsDb, table: () => table };
  }
  const same = { name: 'Cofrinho Verde', aliases: [], inPrumo: false, approxBalance: 200, balanceAsOf: '2026-11-30' };

  it('an older screen saves without the goal and the rate: both stay, and so does the last reading', async () => {
    const { db, table } = fake();
    await replaceSavings(db, HH, [same]);
    expect(table()).toHaveLength(1);
    expect(table()[0]).toMatchObject({ id: SAV, savingsGoalId: GOAL, goalSince: day('2026-11-30'), ratePercent: '100.00', estimatedBalance: '250.00' });
  });

  it('a savings renamed with its old name as an alias is still the same one', async () => {
    const { db, table } = fake();
    await replaceSavings(db, HH, [{ ...same, name: 'Cofrinho Lilás', aliases: ['Cofrinho Verde'] }]);
    expect(table()[0]).toMatchObject({ id: SAV, name: 'Cofrinho Lilás', savingsGoalId: GOAL });
  });

  it('a new registered balance replaces the estimate; the day it became the reserve stays', async () => {
    const { db, table } = fake();
    await replaceSavings(db, HH, [{ ...same, approxBalance: 300, balanceAsOf: '2026-12-15' }]);
    expect(table()[0]).toMatchObject({ estimatedBalance: null, estimatedAt: null, anchorBalance: null, anchorDate: null, goalSince: day('2026-11-30') });
  });

  it('linking starts on the day of the registered balance; null unlinks', async () => {
    const { db, table } = fake([]);
    await replaceSavings(db, HH, [{ ...same, savingsGoalId: GOAL, ratePercent: 130 }]);
    expect(table()[0]).toMatchObject({ savingsGoalId: GOAL, goalSince: day('2026-11-30'), ratePercent: 130 });
    await replaceSavings(db, HH, [{ ...same, savingsGoalId: null }]);
    expect(table()[0]).toMatchObject({ savingsGoalId: null, goalSince: null });
  });

  it('refuses a savings that is in the account balance, one without balance, and a goal of someone else', async () => {
    await expect(replaceSavings(fake().db, HH, [{ ...same, inPrumo: true, savingsGoalId: GOAL }])).rejects.toMatchObject({ code: 'OPEN_FINANCE_SAVINGS_GOAL_IN_ACCOUNT' });
    await expect(replaceSavings(fake().db, HH, [{ ...same, inPrumo: true }])).rejects.toMatchObject({ code: 'OPEN_FINANCE_SAVINGS_GOAL_IN_ACCOUNT' });
    await expect(replaceSavings(fake().db, HH, [{ ...same, approxBalance: null, balanceAsOf: null, savingsGoalId: GOAL }])).rejects.toMatchObject({ code: 'OPEN_FINANCE_SAVINGS_GOAL_NEEDS_BALANCE' });
    await expect(replaceSavings(fake([], []).db, HH, [{ ...same, savingsGoalId: GOAL }])).rejects.toMatchObject({ code: 'SAVINGS_GOAL_NOT_FOUND' });
  });
});
