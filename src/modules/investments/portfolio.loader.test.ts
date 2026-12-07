import { beforeEach, describe, expect, it, vi } from 'vitest';

// Reads only: the mock has no create, update or delete, and no `transaction` model. A loader that wrote would throw.
const db = vi.hoisted(() => ({
  account: { findMany: vi.fn(), findUnique: vi.fn() },
  investmentPosition: { findMany: vi.fn() },
  investmentMovement: { findMany: vi.fn() },
  assetQuote: { findMany: vi.fn() },
  indexRate: { findMany: vi.fn() },
}));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

import { listPositions } from './investments.service.js';
import { loadPortfolio } from './portfolio.loader.js';

// Invented data only.
const HH = '00000000-0000-4000-8000-0000000000f0';
const ACC = '00000000-0000-4000-8000-000000000001';
const ACC2 = '00000000-0000-4000-8000-000000000002';
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const ASOF = '2026-12-07';

const account = (over: Record<string, unknown> = {}) => ({ id: ACC, householdId: HH, name: 'Corretora Exemplo', type: 'INVESTMENT', isActive: true, balance: dec(500), ...over });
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
  account: account(),
  ...over,
});
let n = 0;
const movement = (positionId: string, type: string, date: string, quantity: number | null, amount: number) => ({
  id: `00000000-0000-4000-8000-0000000002${String(++n).padStart(2, '0')}`,
  householdId: HH,
  positionId,
  type,
  date: day(date),
  quantity: quantity === null ? null : dec(quantity),
  unitPrice: quantity === null ? null : dec(amount / quantity),
  amount: dec(amount),
  notes: null,
  sourceRef: null,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
});

const FII = 'p-fii';
const CDB = 'p-cdb';
const OLD = 'p-old';
const positions = () => [
  position(FII),
  position(CDB, { kind: 'FIXED_INCOME', assetClass: null, ticker: null, name: 'CDB Exemplo', indexer: 'PREFIXED', rate: dec(12), anchorAmount: dec(1100), anchorDate: day(ASOF) }),
  position(OLD, { ticker: 'VELH11', assetClass: null, closedAt: day('2026-06-30') }),
];
const movements = () => [
  movement(FII, 'OPENING', '2026-01-10', 50, 5000),
  movement(FII, 'BUY', '2026-02-10', 10, 910),
  movement(FII, 'SELL', '2026-03-10', 10, 1050),
  movement(FII, 'INCOME', '2026-04-10', null, 300),
  movement(CDB, 'OPENING', '2026-02-01', null, 1000),
  movement(OLD, 'OPENING', '2026-01-05', 15, 1500),
  movement(OLD, 'SELL', '2026-06-30', 15, 1620),
];

beforeEach(() => {
  vi.clearAllMocks();
  n = 0;
  db.account.findMany.mockResolvedValue([account()]);
  db.investmentPosition.findMany.mockResolvedValue(positions());
  db.investmentMovement.findMany.mockResolvedValue(movements());
  db.assetQuote.findMany.mockResolvedValue([{ ticker: 'TEST11', date: day('2026-12-04'), close: dec(94.2) }]);
  db.indexRate.findMany.mockResolvedValue([]);
});

describe('loadPortfolio', () => {
  it('reads only the active investment accounts of the household', async () => {
    await loadPortfolio({ householdId: HH, asOf: ASOF });
    expect(db.account.findMany.mock.calls[0]![0].where).toMatchObject({ householdId: HH, type: 'INVESTMENT', isActive: true });
    expect(db.investmentPosition.findMany.mock.calls[0]![0].where).toMatchObject({ accountId: { in: [ACC] } });
  });

  it('values with the same rules as the account screen: FII at the close, the CDB at its anchor, the closed one at zero', async () => {
    const p = await loadPortfolio({ householdId: HH, asOf: ASOF });
    expect(p.summary.valueCents).toBe(471000 + 110000);
    expect(p.summary.costCents).toBe(492500 + 100000);
    expect(p.summary.positionsCount).toBe(2);
    // FII 150,00 + CDB 100,00 + closed 120,00
    expect(p.summary.profitCents).toBe(15000 + 10000 + 12000);
  });

  it('a position without a stored class is grouped by the effective one', async () => {
    const p = await loadPortfolio({ householdId: HH, asOf: ASOF });
    const classes = p.groups.flatMap((g) => g.classes);
    expect(classes.find((c) => c.assetClass === 'FIXED_INCOME')!.positions.map((x) => x.id)).toEqual([CDB]);
    // the closed exchange position without a class falls in "other", which then shows up with no open position
    expect(p.groups.map((g) => g.group)).toEqual(['FIXED_INCOME', 'VARIABLE_INCOME', 'OTHER']);
    expect(classes.find((c) => c.assetClass === 'OTHER')).toMatchObject({ positionsCount: 0, profitCents: 12000 });
  });

  it('cash at the broker = balance - buys + sells + income, apart from the value', async () => {
    const p = await loadPortfolio({ householdId: HH, asOf: ASOF });
    // 500,00 - 910,00 + 1.050,00 + 300,00 + 1.620,00
    expect(p.summary.cashCents).toBe(50000 - 91000 + 105000 + 30000 + 162000);
  });

  it('LOCK: value, cost and cash are exactly the ones of the account summary that already exists', async () => {
    const p = await loadPortfolio({ householdId: HH, asOf: ASOF });
    const byAccount = await listPositions(account() as never, { asOf: ASOF });
    expect(p.summary.valueCents).toBe(Math.round(byAccount.summary.positionsValue * 100));
    expect(p.summary.costCents).toBe(Math.round(byAccount.summary.positionsCost * 100));
    expect(p.summary.cashCents).toBe(Math.round(byAccount.summary.cashBalance * 100));
    expect(p.summary.unrealizedCents).toBe(Math.round(byAccount.summary.positionsResult * 100));
    const listed = p.groups.flatMap((g) => g.classes).flatMap((c) => c.positions);
    // the mock ignores the `closedAt: null` filter of the account screen: compare the open ones
    const openViews = byAccount.positions.filter((v) => v.closedAt === null);
    expect(openViews).toHaveLength(2);
    for (const view of openViews) {
      const mine = listed.find((x) => x.id === view.id)!;
      expect(mine.valueCents).toBe(Math.round(view.currentValue * 100));
      expect(mine.quantity).toBe(view.quantity);
      expect(mine.avgPrice).toBe(view.avgPrice);
    }
  });

  it('several accounts add up, each position carrying its account', async () => {
    db.account.findMany.mockResolvedValue([account(), account({ id: ACC2, name: 'Outra Corretora', balance: dec(10) })]);
    db.investmentPosition.findMany.mockResolvedValue([...positions(), position('p-b', { accountId: ACC2, ticker: 'TEST3', assetClass: 'STOCK' })]);
    db.investmentMovement.findMany.mockResolvedValue([...movements(), movement('p-b', 'OPENING', '2026-05-05', 10, 200)]);
    const p = await loadPortfolio({ householdId: HH, asOf: ASOF });
    expect(p.summary.positionsCount).toBe(3);
    // TEST3 has no close: worth its cost, marked
    expect(p.summary.valueCents).toBe(471000 + 110000 + 20000);
    expect(p.summary.hasNoQuote).toBe(true);
    const stock = p.groups.flatMap((g) => g.classes).find((c) => c.assetClass === 'STOCK')!.positions[0]!;
    expect(stock).toMatchObject({ accountId: ACC2, accountName: 'Outra Corretora' });
    expect(p.summary.cashCents).toBe(50000 - 91000 + 105000 + 30000 + 162000 + 1000);
  });

  it('narrows to one account when asked, and refuses one that is not an active investment account of the household', async () => {
    await loadPortfolio({ householdId: HH, accountId: ACC, asOf: ASOF });
    expect(db.account.findMany.mock.calls[0]![0].where).toMatchObject({ id: ACC, householdId: HH });
    db.account.findMany.mockResolvedValue([]);
    await expect(loadPortfolio({ householdId: HH, accountId: ACC2, asOf: ASOF })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('a household without investment account gets an empty portfolio and asks nothing else of the database', async () => {
    db.account.findMany.mockResolvedValue([]);
    const p = await loadPortfolio({ householdId: HH, asOf: ASOF });
    expect(p.summary).toMatchObject({ valueCents: 0, positionsCount: 0, cashCents: 0 });
    expect(db.investmentPosition.findMany).not.toHaveBeenCalled();
    expect(db.investmentMovement.findMany).not.toHaveBeenCalled();
  });
});
