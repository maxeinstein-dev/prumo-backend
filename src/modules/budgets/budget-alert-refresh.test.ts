import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesWhere, type Row } from '../../shared/__fixtures__/where-eval.js';

// A budget alert is written when a purchase pushes the budget over; when that purchase is deleted, edited or moved to
// another category the alert has to follow: archived as resolved when the budget is no longer at that level, rewritten
// when it is still there with other amounts. Invented data only; the fake database runs the real `where` of each query.
const HH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
type Notif = { id: string; userId: string; type: string; status: string; title: string; message: string; metadata: Record<string, unknown>; archivedAt: Date | null; createdAt: Date };
const store = vi.hoisted(() => ({
  transactions: [] as Array<Record<string, unknown>>,
  budgets: [] as Array<Record<string, unknown>>,
  notifications: [] as Array<Record<string, unknown>>,
  locale: 'pt-BR' as string,
}));
const dec = (n: number) => ({ toNumber: () => n, valueOf: () => n });

vi.mock('../notifications/notifications.service.js', () => ({
  createNotification: vi.fn(async (input: Record<string, unknown>) => {
    const row = { id: `n-${store.notifications.length + 1}`, status: 'UNREAD', archivedAt: null, createdAt: new Date(), ...input };
    store.notifications.push(row);
    return row;
  }),
}));
vi.mock('../../shared/db/prisma.js', () => {
  const txRow = (r: Record<string, unknown>) => ({ ...r, amount: dec(r.amount as number), date: new Date(`${r.date}T00:00:00.000Z`) });
  const budgetRow = (b: Record<string, unknown>) => ({ ...b, monthlyLimit: dec(b.monthlyLimit as number) });
  return {
    prisma: {
      transaction: { findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.transactions.filter((r) => matchesWhere(r as Row, args.where)).map(txRow)) },
      transactionShare: { findMany: vi.fn(async () => []) },
      budget: {
        findFirst: vi.fn(async (args: { where: Record<string, unknown> }) => {
          const found = store.budgets.filter((b) => matchesWhere(b as Row, args.where)).sort((a, b) => (b.month as Date).getTime() - (a.month as Date).getTime())[0];
          return found ? budgetRow(found) : null;
        }),
      },
      householdMember: { findMany: vi.fn(async () => [{ userId: 'u1', user: { id: 'u1', locale: store.locale } }]) },
      notification: {
        findMany: vi.fn(async () => store.notifications),
        update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = store.notifications.find((n) => n.id === args.where.id)!;
          Object.assign(row, args.data);
          return row;
        }),
      },
      category: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) },
    },
  };
});

const { checkBudgetThresholds, refreshBudgetAlerts } = await import('../notifications/budget-notifications.service.js');

const MONTH = new Date(Date.UTC(2026, 9, 1));
const DAY = new Date('2026-10-05T00:00:00.000Z');
let seq = 0;
function tx(amount: number, over: Record<string, unknown> = {}) {
  seq += 1;
  const row = { id: `t-${seq}`, householdId: HH, type: 'EXPENSE', categoryName: 'GROCERIES', amount: -amount, date: '2026-10-05', competenceMonth: null, ...over };
  store.transactions.push(row);
  return row;
}
const drop = (row: Record<string, unknown>) => store.transactions.splice(store.transactions.indexOf(row), 1);
const alerts = () => store.notifications as unknown as Notif[];

beforeEach(() => {
  store.transactions.length = 0;
  store.notifications.length = 0;
  store.budgets.length = 0;
  store.locale = 'pt-BR';
  seq = 0;
  store.budgets.push({ id: 'b-1', householdId: HH, categoryName: 'GROCERIES', monthlyLimit: 600, month: MONTH, type: 'EXPENSE' });
});

describe('budget alerts follow the spending', () => {
  it('the exceeded message has "R$ 205,00" and changes once the purchase is deleted', async () => {
    tx(400);
    const big = tx(405);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 405, 'EXPENSE', null);
    expect(alerts()[0].message).toContain('R$ 205,00');
    expect(alerts()[0].message).toContain('R$ 600,00');

    drop(big);
    tx(250); // still over: 650 of 600
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0].status).toBe('UNREAD');
    expect(alerts()[0].message).toContain('R$ 50,00');
    expect(alerts()[0].message).not.toContain('R$ 205,00');
    expect(alerts()[0].metadata.spending).toBe(650);
  });

  it('is archived as resolved when the budget is no longer exceeded', async () => {
    tx(400);
    const big = tx(405);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 405, 'EXPENSE', null);
    drop(big);
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    expect(alerts()[0].status).toBe('ARCHIVED');
    expect(alerts()[0].archivedAt).toBeInstanceOf(Date);
    expect(alerts()[0].metadata.resolved).toBe(true);
  });

  it('after a resolved alert, going over again sends a new one', async () => {
    tx(400);
    const big = tx(405);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 405, 'EXPENSE', null);
    drop(big);
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    tx(300);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 300, 'EXPENSE', null);
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1].status).toBe('UNREAD');
    expect(alerts()[1].message).toContain('R$ 100,00');
  });

  it('exceeded that falls to "reached" is resolved, and the reached alert is left to the next check', async () => {
    tx(300);
    const extra = tx(301);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 301, 'EXPENSE', null);
    drop(extra);
    tx(300);
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    expect(alerts()[0].status).toBe('ARCHIVED');
  });

  it('a purchase that moves to another category resolves the alert of the old one', async () => {
    const big = tx(700);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 700, 'EXPENSE', null);
    big.categoryName = 'TRANSPORTATION';
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    expect(alerts()[0].status).toBe('ARCHIVED');
  });

  it('an alert still at the same level with the same amounts is not touched', async () => {
    tx(700);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 700, 'EXPENSE', null);
    const before = JSON.stringify(alerts()[0]);
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    expect(JSON.stringify(alerts()[0])).toBe(before);
  });

  it('the rewritten text is in the language of the account that owns the alert', async () => {
    store.locale = 'en-US';
    tx(700);
    await checkBudgetThresholds(HH, 'GROCERIES', DAY, 700, 'EXPENSE', null);
    expect(alerts()[0].message).toContain('R$100.00');
    tx(50);
    await refreshBudgetAlerts(HH, 'GROCERIES', DAY, null);
    expect(alerts()[0].message).toContain('R$150.00');
  });
});
