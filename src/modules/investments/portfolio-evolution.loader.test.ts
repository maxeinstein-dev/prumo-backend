import { beforeEach, describe, expect, it, vi } from 'vitest';

// Reads only: the mock has no create, update or delete. A loader that wrote would throw.
const db = vi.hoisted(() => ({
  account: { findMany: vi.fn() },
  householdMember: { findMany: vi.fn() },
  investmentPosition: { findMany: vi.fn() },
  investmentMovement: { findMany: vi.fn() },
  assetQuote: { findMany: vi.fn() },
  indexRate: { findMany: vi.fn() },
  investmentTaxRate: { findMany: vi.fn(async () => []) },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

import { loadPortfolioEvolution } from './portfolio-evolution.loader.js';
import { loadPortfolio } from './portfolio.loader.js';

// Invented data only.
const HH = '00000000-0000-4000-8000-0000000000f0';
const ACC = '00000000-0000-4000-8000-000000000001';
const ANA = '00000000-0000-4000-8000-0000000000a1';
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const TODAY = '2026-12-07';

const position = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  householdId: HH,
  accountId: ACC,
  kind: 'STOCK_EXCHANGE',
  assetClass: 'REAL_ESTATE_FUND',
  ticker: 'TEST11',
  name: 'Fundo Exemplo',
  savingsGoalId: null,
  indexer: null,
  rate: null,
  maturityDate: null,
  anchorAmount: null,
  anchorDate: null,
  closedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});
let n = 0;
const movement = (positionId: string, type: string, date: string, quantity: number | null, amount: number) => ({
  id: `00000000-0000-4000-8000-0000000003${String(++n).padStart(2, '0')}`,
  positionId,
  type,
  date: day(date),
  quantity: quantity === null ? null : dec(quantity),
  amount: dec(amount),
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
});

beforeEach(() => {
  vi.clearAllMocks();
  n = 0;
  db.account.findMany.mockResolvedValue([{ id: ACC, name: 'Corretora Exemplo', balance: dec(100), investmentOwnerUserId: null }]);
  db.householdMember.findMany.mockResolvedValue([{ userId: ANA, role: 'OWNER', createdAt: day('2026-01-01'), user: { displayName: 'Ana', email: 'ana@example.com' } }]);
  db.investmentPosition.findMany.mockResolvedValue([
    position('fii'),
    position('cdb', { kind: 'FIXED_INCOME', assetClass: null, ticker: null, name: 'CDB Exemplo', indexer: 'PREFIXED', rate: dec(12) }),
    position('old', { ticker: 'VELH11', assetClass: 'REAL_ESTATE_FUND', closedAt: day('2026-10-15') }),
  ]);
  db.investmentMovement.findMany.mockResolvedValue([
    movement('fii', 'OPENING', '2026-09-10', 10, 1000),
    movement('cdb', 'OPENING', '2026-10-05', null, 500),
    movement('old', 'OPENING', '2026-09-20', 5, 400),
    movement('old', 'SELL', '2026-10-15', 5, 450),
  ]);
  // two closes of the fund: a September one under the cost, a December one above it
  db.assetQuote.findMany.mockResolvedValue([
    { ticker: 'TEST11', date: day('2026-09-30'), close: dec(95) },
    { ticker: 'TEST11', date: day('2026-12-04'), close: dec(110) },
  ]);
  db.indexRate.findMany.mockResolvedValue([]);
});

describe('loadPortfolioEvolution', () => {
  it('values each month end with the closes up to it: below the cost in September, the cost when there is no close', async () => {
    const e = await loadPortfolioEvolution({ householdId: HH, period: 'start', assetClass: 'REAL_ESTATE_FUND', today: TODAY });
    const sep = e.points.find((p) => p.date === '2026-09-30')!;
    // TEST11: 10 x 95 = 950 on a cost of 1.000; VELH11 has no close: its cost, 400, marked
    expect(sep).toMatchObject({ appliedCents: 140000, valueCents: 135000, gainCents: -5000, noQuote: true });
  });

  it('a position closed in the month is out from the day it closed; before it, it counts', async () => {
    const e = await loadPortfolioEvolution({ householdId: HH, period: 'start', assetClass: 'REAL_ESTATE_FUND', today: TODAY });
    expect(e.points.find((p) => p.date === '2026-10-31')!.appliedCents).toBe(100000);
    expect(e.points.find((p) => p.date === '2026-09-30')!.appliedCents).toBe(140000);
  });

  it('the class filter keeps only that class; without it, every position', async () => {
    const fixed = await loadPortfolioEvolution({ householdId: HH, period: 'start', assetClass: 'FIXED_INCOME', today: TODAY });
    expect(fixed.returns.since).toBe('2026-10-05');
    expect(fixed.assetClass).toBe('FIXED_INCOME');
    const all = await loadPortfolioEvolution({ householdId: HH, period: 'start', today: TODAY });
    expect(all.returns.since).toBe('2026-09-10');
    expect(all.assetClass).toBeNull();
  });

  it('LOCK: the last bar is the portfolio of today (value and cost)', async () => {
    const e = await loadPortfolioEvolution({ householdId: HH, period: '12m', today: TODAY });
    const p = await loadPortfolio({ householdId: HH, asOf: TODAY });
    const last = e.points.at(-1)!;
    expect(last.date).toBe(TODAY);
    expect(last.valueCents).toBe(p.summary.valueCents);
    expect(last.appliedCents).toBe(p.summary.costCents);
  });

  it('reads the whole history of the closes, not only the last one', async () => {
    await loadPortfolioEvolution({ householdId: HH, period: '12m', today: TODAY });
    const where = db.assetQuote.findMany.mock.calls[0]![0];
    expect(where).not.toHaveProperty('distinct');
    expect(where.where).toMatchObject({ ticker: { in: ['TEST11', 'VELH11'] } });
  });

  it('a household without investment account has no bars and no return', async () => {
    db.account.findMany.mockResolvedValue([]);
    const e = await loadPortfolioEvolution({ householdId: HH, period: '12m', today: TODAY });
    expect(e.points).toEqual([]);
    expect(e.returns.totalPct).toBeNull();
    expect(db.investmentPosition.findMany).not.toHaveBeenCalled();
  });
});
