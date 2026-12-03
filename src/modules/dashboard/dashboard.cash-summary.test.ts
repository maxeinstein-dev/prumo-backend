import { beforeEach, describe, expect, it, vi } from 'vitest';
import { matchesWhere, type Row } from '../../shared/__fixtures__/where-eval.js';
import { GENERAL_BUDGET_CATEGORY } from '../../shared/enums/index.js';

// Beside the accrual summary, the overview gives the month by cash: what came into and left the cash accounts on days
// of the month. The Início "Saldo previsto" is a cash forecast: the invoice payment is spending of the month it is
// paid in, and a card purchase is not (the invoice carries it). Invented data only; the fake database runs the real
// `where` of each query.
const HH = 'hh-1';
const store = vi.hoisted(() => ({
  transactions: [] as Array<Record<string, unknown>>,
  budgets: [] as Array<Record<string, unknown>>,
}));
const decimal = (n: number) => ({ toNumber: () => n, valueOf: () => n });
const out = (r: Record<string, unknown>) => ({ ...r, amount: decimal(r.amount as number), date: new Date(`${r.date}T00:00:00.000Z`), account: r.accountType ? { type: r.accountType } : null });

vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    transaction: {
      findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => store.transactions.filter((r) => matchesWhere(r as Row, args.where)).map(out)),
    },
    transactionShare: { findMany: vi.fn(async () => []) },
    account: { findMany: vi.fn(async () => [{ id: 'card' }]) },
    budget: { findMany: vi.fn(async () => store.budgets.map((b) => ({ ...b, monthlyLimit: decimal(b.monthlyLimit as number) }))) },
    recurringTransaction: { findMany: vi.fn(async () => []) },
    category: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => []),
  },
}));

const { getDashboardOverview } = await import('./dashboard.service.js');

let seq = 0;
function tx(over: Record<string, unknown>) {
  seq += 1;
  store.transactions.push({ id: `t-${seq}`, householdId: HH, type: 'EXPENSE', categoryName: 'GROCERIES', amount: -10, date: '2026-10-05', competenceMonth: null, attachmentUrl: null, accountId: 'bank', accountType: 'CHECKING', ...over });
}
const card = (over: Record<string, unknown>) => tx({ accountId: 'card', accountType: 'CREDIT', ...over });

beforeEach(() => {
  store.transactions.length = 0;
  store.budgets.length = 0;
  seq = 0;
});

describe('dashboard overview: cash summary of the month', () => {
  it('counts the invoice payment and leaves out the card purchases', async () => {
    tx({ amount: -100 }); // debit
    card({ amount: -250.5 }); // card purchase: the invoice carries it
    tx({ amount: -800, categoryName: 'OTHER_EXPENSES', attachmentUrl: 'invoice_pay:card:2026-09' }); // invoice paid in October
    tx({ type: 'INCOME', categoryName: 'SALARY', amount: 3000, date: '2026-10-06' });
    const o = await getDashboardOverview({ householdId: HH, month: '2026-10' });
    expect(o.cashSummary).toEqual({ totalIncome: 3000, totalExpense: 900, balance: 2100 });
    expect(o.summary.totalExpense).toBe(350.5); // the accrual summary is unchanged
  });

  it('goes by the day the money moved, not by the reference month', async () => {
    tx({ type: 'INCOME', categoryName: 'SALARY', amount: 1000, date: '2026-09-30', competenceMonth: '2026-10' }); // arrived in September
    tx({ amount: -60, date: '2026-10-03', competenceMonth: '2026-09' }); // left in October
    tx({ amount: -70, date: '2026-11-01' }); // next month
    const o = await getDashboardOverview({ householdId: HH, month: '2026-10' });
    expect(o.cashSummary).toEqual({ totalIncome: 0, totalExpense: 60, balance: -60 });
  });

  it('leaves out transfers between own accounts and nets a refund off the spending', async () => {
    tx({ type: 'TRANSFER', categoryName: 'TRANSFER', amount: -500 });
    tx({ amount: -200 });
    tx({ type: 'INCOME', categoryName: 'GROCERIES', amount: 50, isRefund: true });
    const o = await getDashboardOverview({ householdId: HH, month: '2026-10' });
    expect(o.cashSummary).toEqual({ totalIncome: 0, totalExpense: 150, balance: -150 });
  });
});
