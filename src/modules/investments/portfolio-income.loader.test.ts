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
  investmentAllocation: { findMany: vi.fn() },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

import { loadPortfolioIncome } from './portfolio-income.loader.js';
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
const movement = (positionId: string, type: string, date: string, quantity: number | null, amount: number, outsideCash = false) => ({
  id: `00000000-0000-4000-8000-0000000003${String(++n).padStart(2, '0')}`,
  positionId,
  type,
  date: day(date),
  quantity: quantity === null ? null : dec(quantity),
  amount: dec(amount),
  outsideCash,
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
    position('old', { ticker: 'VELH11', closedAt: day('2026-10-15') }),
  ]);
  db.investmentMovement.findMany.mockResolvedValue([
    movement('fii', 'OPENING', '2025-12-01', 10, 1000),
    movement('fii', 'INCOME', '2026-01-10', null, 9, true), // history outside the cash: counts
    movement('fii', 'INCOME', '2026-11-14', null, 10),
    movement('cdb', 'OPENING', '2026-02-05', null, 500),
    movement('cdb', 'INCOME', '2026-08-05', null, 25),
    movement('old', 'OPENING', '2026-03-20', 5, 400),
    movement('old', 'INCOME', '2026-04-15', null, 4),
    movement('old', 'SELL', '2026-10-15', 5, 450),
  ]);
  db.assetQuote.findMany.mockResolvedValue([]);
  db.indexRate.findMany.mockResolvedValue([]);
  db.investmentAllocation.findMany.mockResolvedValue([]);
});

describe('loadPortfolioIncome (carteira L13)', () => {
  it('every income of the scope, closed positions and history outside the cash included, by month and by asset', async () => {
    const r = await loadPortfolioIncome({ householdId: HH, period: '12m', today: TODAY });
    expect(r.months.find((m) => m.month === '2026-01')!.totalCents).toBe(900);
    expect(r.months.find((m) => m.month === '2026-04')!.payers).toEqual([{ positionId: 'old', label: 'VELH11', amountCents: 400 }]);
    expect(r.map.rows.map((x) => x.label)).toEqual(['CDB Exemplo', 'TEST11', 'VELH11']);
    expect(r.period).toBe('12m');
    expect(r.assetClass).toBeNull();
  });

  it('the class filter keeps only that class', async () => {
    const r = await loadPortfolioIncome({ householdId: HH, period: '12m', assetClass: 'FIXED_INCOME', today: TODAY });
    expect(r.last12m.totalCents).toBe(2500);
    expect(r.map.rows.map((x) => x.positionId)).toEqual(['cdb']);
    expect(r.assetClass).toBe('FIXED_INCOME');
  });

  it('LOCK: the 12 bars add up to "Proventos em 12 meses" of the portfolio, for the whole and for a class', async () => {
    const p = await loadPortfolio({ householdId: HH, asOf: TODAY });
    const all = await loadPortfolioIncome({ householdId: HH, period: '12m', today: TODAY });
    expect(all.months.reduce((s, m) => s + m.totalCents, 0)).toBe(p.summary.income12mCents);
    expect(all.last12m.totalCents).toBe(p.summary.income12mCents);
    const fii = await loadPortfolioIncome({ householdId: HH, period: '12m', assetClass: 'REAL_ESTATE_FUND', today: TODAY });
    const klass = p.groups.flatMap((g) => g.classes).find((c) => c.assetClass === 'REAL_ESTATE_FUND')!;
    expect(fii.last12m.totalCents).toBe(klass.income12mCents);
  });

  it('reads no quote: income needs none', async () => {
    await loadPortfolioIncome({ householdId: HH, period: '12m', today: TODAY });
    expect(db.assetQuote.findMany).not.toHaveBeenCalled();
    expect(db.indexRate.findMany).not.toHaveBeenCalled();
  });

  it('a household without investment account has no bars', async () => {
    db.account.findMany.mockResolvedValue([]);
    const r = await loadPortfolioIncome({ householdId: HH, period: '12m', today: TODAY });
    expect(r.months).toEqual([]);
    expect(r.last12m.totalCents).toBe(0);
  });
});
