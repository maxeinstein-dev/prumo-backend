import { beforeEach, describe, expect, it, vi } from 'vitest';

// P43 L2: the daily routine quotes the coins of the open crypto positions in reais. A fetch that fails keeps the last close
// (nothing is deleted or rewritten) and a close the user typed is never overwritten. Same in-memory table as refresh.test.ts.
type Row = { ticker: string; date: Date; close: { toString(): string }; source: string };
const quoteTable = vi.hoisted(() => new Map<string, Row>());
const db = vi.hoisted(() => {
  const key = (ticker: string, date: Date) => `${ticker}|${date.toISOString().slice(0, 10)}`;
  const matches = (r: Row, where: any) =>
    r.ticker === where.ticker && r.date.getTime() === where.date.getTime() && (where.source?.not === undefined || r.source !== where.source.not);
  const d: Record<string, any> = {
    investmentPosition: { findMany: vi.fn() },
    investmentMovement: { aggregate: vi.fn() },
    assetQuote: {
      groupBy: vi.fn(),
      aggregate: vi.fn(),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const [k, r] of quoteTable) if (matches(r, where)) { quoteTable.set(k, { ...r, ...data }); count += 1; }
        return { count };
      }),
      createMany: vi.fn(async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const row of data) {
          const k = key(row.ticker, row.date);
          if (quoteTable.has(k)) { if (skipDuplicates) continue; throw new Error('unique violation'); }
          quoteTable.set(k, { source: 'brapi', ...row });
          count += 1;
        }
        return { count };
      }),
    },
    indexRate: { aggregate: vi.fn(), createMany: vi.fn() },
    savingsGoal: { aggregate: vi.fn(async () => ({ _min: { retirementIncomeMonth: null } })) },
  };
  return d;
});
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
const snapshots = vi.hoisted(() => ({ recordAccountSnapshots: vi.fn() }));
vi.mock('./investments.snapshot.js', () => snapshots);

import { runInvestmentRefresh } from './investments.refresh.js';
import type { BcbClient } from './market-data/bcb.client.js';
import type { BrapiClient } from './market-data/brapi.client.js';

// Invented data only.
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const stored = (ticker: string, d: string) => {
  const r = quoteTable.get(`${ticker}|${d}`);
  return r ? { close: r.close.toString(), source: r.source } : undefined;
};
const stock = (ticker: string) => ({ kind: 'STOCK_EXCHANGE', ticker, indexer: null, anchorDate: null, movements: [{ date: day('2026-10-01') }] });
const coin = (ticker: string) => ({ kind: 'CRYPTO', ticker, indexer: null, anchorDate: null, movements: [{ date: day('2026-10-01') }] });

let brapi: { fetchQuotes: ReturnType<typeof vi.fn>; fetchCryptoQuotes: ReturnType<typeof vi.fn>; fetchIndexHistory: ReturnType<typeof vi.fn> };
const bcb = { fetchSeries: vi.fn(async () => ({ rates: [], warnings: [] })) };
const run = () => runInvestmentRefresh({ brapi: brapi as unknown as BrapiClient, bcb: bcb as unknown as BcbClient, today: '2026-12-10' });

beforeEach(() => {
  vi.clearAllMocks();
  quoteTable.clear();
  db.investmentPosition.findMany.mockResolvedValue([stock('TEST11'), coin('BTC'), coin('BTC'), coin('ETH')]);
  db.assetQuote.groupBy.mockResolvedValue([{ ticker: 'TEST11', _max: { date: day('2026-12-10') } }]);
  db.indexRate.aggregate.mockResolvedValue({ _min: { date: null }, _max: { date: null } });
  db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: null } });
  db.assetQuote.aggregate.mockResolvedValue({ _min: { date: null }, _max: { date: null } });
  snapshots.recordAccountSnapshots.mockResolvedValue({ recorded: [], failedAccountIds: [] });
  brapi = {
    fetchQuotes: vi.fn(async () => ({ quotes: [{ ticker: 'TEST11', date: '2026-12-10', close: 10 }], warnings: [] })),
    fetchCryptoQuotes: vi.fn(async () => ({ quotes: [{ ticker: 'BTC', date: '2026-12-10', close: 500000 }, { ticker: 'ETH', date: '2026-12-10', close: 15000 }], warnings: [] })),
    fetchIndexHistory: vi.fn(async () => ({ closes: [], warnings: [] })),
  };
});

describe('runInvestmentRefresh with crypto positions', () => {
  it('asks the coins of the open crypto positions once each, and the exchange tickers apart from them', async () => {
    await run();
    expect(brapi.fetchCryptoQuotes).toHaveBeenCalledTimes(1);
    expect(brapi.fetchCryptoQuotes.mock.calls[0]![0].sort()).toEqual(['BTC', 'ETH']);
    expect(brapi.fetchQuotes.mock.calls[0]![0]).toEqual(['TEST11']);
  });

  it('saves the close of a coin under "CRYPTO:<COIN>", with source brapi', async () => {
    const r = await run();
    expect(stored('CRYPTO:BTC', '2026-12-10')).toEqual({ close: '500000', source: 'brapi' });
    expect(stored('CRYPTO:ETH', '2026-12-10')).toEqual({ close: '15000', source: 'brapi' });
    expect(stored('BTC', '2026-12-10')).toBeUndefined();
    expect(r.quotesSaved).toBe(3);
  });

  it('a failed fetch is a warning: the last close stays and nothing is written for the coin', async () => {
    await db.assetQuote.createMany({ data: [{ ticker: 'CRYPTO:BTC', date: day('2026-12-05'), close: 480000, source: 'brapi' }] });
    brapi.fetchCryptoQuotes.mockResolvedValue({ quotes: [], warnings: ['brapi answered HTTP 403 for BTC: quote not updated'] });
    const r = await run();
    expect(stored('CRYPTO:BTC', '2026-12-05')).toEqual({ close: '480000', source: 'brapi' });
    expect([...quoteTable.keys()].filter((k) => k.startsWith('CRYPTO:BTC'))).toEqual(['CRYPTO:BTC|2026-12-05']);
    expect(r.warnings).toContain('brapi answered HTTP 403 for BTC: quote not updated');
  });

  it('a close the user typed for the day is not overwritten', async () => {
    await db.assetQuote.createMany({ data: [{ ticker: 'CRYPTO:BTC', date: day('2026-12-10'), close: 123456, source: 'manual' }] });
    await run();
    expect(stored('CRYPTO:BTC', '2026-12-10')).toEqual({ close: '123456', source: 'manual' });
  });

  it('a coin without a fresh quote does not fail the run (a plan without crypto leaves the routine green): the selo shows it', async () => {
    brapi.fetchCryptoQuotes.mockResolvedValue({ quotes: [], warnings: ['x'] });
    const r = await run();
    expect(r.stale.staleTickers).toBe(0);
  });

  it('with no crypto position, crypto is not asked at all', async () => {
    db.investmentPosition.findMany.mockResolvedValue([stock('TEST11')]);
    await run();
    expect(brapi.fetchCryptoQuotes).not.toHaveBeenCalled();
  });
});
