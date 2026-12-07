import { beforeEach, describe, expect, it, vi } from 'vitest';

// Reads only: the mock has no create, update or delete. A loader that wrote would throw.
const db = vi.hoisted(() => ({
  account: { findMany: vi.fn() },
  householdMember: { findMany: vi.fn() },
  investmentPosition: { findMany: vi.fn() },
  investmentMovement: { findMany: vi.fn() },
  assetQuote: { findMany: vi.fn() },
  indexRate: { findMany: vi.fn() },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

import { IBOV_TICKER, loadPortfolioBenchmarks } from './portfolio-benchmarks.loader.js';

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

const cdiRows = (from: string, to: string) => {
  const out: Array<{ index: string; date: Date; value: ReturnType<typeof dec> }> = [];
  for (let d = from; d <= to; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    out.push({ index: 'CDI', date: day(d), value: dec(0.04) });
  }
  return out;
};

beforeEach(() => {
  vi.clearAllMocks();
  n = 0;
  db.account.findMany.mockResolvedValue([{ id: ACC, name: 'Corretora Exemplo', balance: dec(100), investmentOwnerUserId: null }]);
  db.householdMember.findMany.mockResolvedValue([{ userId: ANA, role: 'OWNER', createdAt: day('2026-01-01'), user: { displayName: 'Ana', email: 'ana@example.com' } }]);
  db.investmentPosition.findMany.mockResolvedValue([
    position('fii'),
    position('acao', { assetClass: 'STOCK', ticker: 'MOCK3', name: 'Ação Exemplo' }),
    position('cdb', { kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'CDB Exemplo', indexer: 'PREFIXED', rate: dec(12) }),
  ]);
  db.investmentMovement.findMany.mockResolvedValue([
    movement('fii', 'OPENING', '2026-09-10', 10, 1000),
    movement('acao', 'OPENING', '2026-09-10', 10, 500),
    movement('cdb', 'OPENING', '2026-09-10', null, 500),
  ]);
  db.assetQuote.findMany.mockImplementation(async (args: { where: { ticker: unknown } }) => {
    const rows = [
      { ticker: 'TEST11', date: day('2026-09-10'), close: dec(100) },
      { ticker: 'TEST11', date: day('2026-12-04'), close: dec(110) },
      { ticker: 'MOCK3', date: day('2026-09-10'), close: dec(50) },
      { ticker: 'MOCK3', date: day('2026-12-04'), close: dec(55) },
      { ticker: IBOV_TICKER, date: day('2026-09-10'), close: dec(100000) },
      { ticker: IBOV_TICKER, date: day('2026-12-04'), close: dec(120000) },
    ];
    const t = args.where.ticker as string | { in: string[] };
    return rows.filter((r) => (typeof t === 'string' ? r.ticker === t : t.in.includes(r.ticker)));
  });
  db.indexRate.findMany.mockImplementation(async (args: { where: { index: unknown } }) => {
    const i = args.where.index as string | { in: string[] };
    const wanted = typeof i === 'string' ? [i] : i.in;
    return wanted.includes('CDI') ? cdiRows('2026-01-01', TODAY) : [];
  });
});

describe('loadPortfolioBenchmarks', () => {
  it('compares the portfolio with the CDI of the stored series and the stocks with the IBOV closes', async () => {
    const b = await loadPortfolioBenchmarks({ householdId: HH, today: TODAY });
    expect(b.since).toBe('2026-09-10');
    expect(b.total.sinceStart).not.toBeNull();
    expect(b.total.sinceStart!.benchmark).toBe('CDI');
    expect(b.total.sinceStart!.benchmarkPct).not.toBeNull();
    const stock = b.byClass.find((c) => c.assetClass === 'STOCK')!;
    expect(stock.benchmark).toBe('IBOV');
    expect(stock.sinceStart!.benchmarkPct).toBe(20);
    expect(stock.sinceStart!.pct).toBe(10);
    expect(stock.sinceStart!.diffPoints).toBe(-10);
    expect(b.byClass.map((c) => c.assetClass)).toEqual(['FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
    expect(b.ifixAvailable).toBe(false);
  });

  it('reads the CDI and the IBOV even when no position uses them', async () => {
    db.investmentPosition.findMany.mockResolvedValue([position('fii')]);
    db.investmentMovement.findMany.mockResolvedValue([movement('fii', 'OPENING', '2026-09-10', 10, 1000)]);
    const b = await loadPortfolioBenchmarks({ householdId: HH, today: TODAY });
    expect(b.total.sinceStart!.benchmarkPct).not.toBeNull();
    expect(db.indexRate.findMany.mock.calls.some((c) => JSON.stringify(c[0].where).includes('CDI'))).toBe(true);
  });

  it('a household without investment account has nothing to compare', async () => {
    db.account.findMany.mockResolvedValue([]);
    const b = await loadPortfolioBenchmarks({ householdId: HH, today: TODAY });
    expect(b.total.sinceStart).toBeNull();
    expect(b.byClass).toEqual([]);
  });
});
