import { beforeEach, describe, expect, it, vi } from 'vitest';

// No `delete` or `deleteMany` on the market tables: a failed fetch can never erase what is stored. The quotes live in a
// small in-memory table (key ticker + day) so the tests read what ends up stored, not which call wrote it.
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
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const k = key(where.ticker_date.ticker, where.ticker_date.date);
        const row = quoteTable.has(k) ? { ...quoteTable.get(k)!, ...update } : { source: 'brapi', ...create };
        quoteTable.set(k, row);
        return row;
      }),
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
    savingsGoal: { aggregate: vi.fn() },
  };
  return d;
});
const stored = (ticker: string, dayStr: string) => {
  const r = quoteTable.get(`${ticker}|${dayStr}`);
  return r ? { close: r.close.toString(), source: r.source } : undefined;
};
const writes = () => db.assetQuote.upsert.mock.calls.length + db.assetQuote.updateMany.mock.calls.length + db.assetQuote.createMany.mock.calls.length;
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

const snapshots = vi.hoisted(() => ({ recordAccountSnapshots: vi.fn() }));
vi.mock('./investments.snapshot.js', () => snapshots);

import { InvestmentRefreshError, runInvestmentRefresh } from './investments.refresh.js';
import type { BcbClient } from './market-data/bcb.client.js';
import type { BrapiClient } from './market-data/brapi.client.js';

// Invented data only.
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const stock = (ticker: string) => ({ kind: 'STOCK_EXCHANGE', ticker, indexer: null, anchorDate: null, movements: [{ date: day('2026-10-01') }] });
const fixed = (indexer: string, first = '2026-11-02', anchor: string | null = null) => ({
  kind: 'FIXED_INCOME', ticker: null, indexer, anchorDate: anchor ? day(anchor) : null, movements: [{ date: day(first) }],
});

let brapi: { fetchQuotes: ReturnType<typeof vi.fn>; fetchIndexHistory: ReturnType<typeof vi.fn> };
let bcb: { fetchSeries: ReturnType<typeof vi.fn> };
const run = () => runInvestmentRefresh({ brapi: brapi as unknown as BrapiClient, bcb: bcb as unknown as BcbClient, today: '2026-11-25' });

beforeEach(() => {
  vi.clearAllMocks();
  quoteTable.clear();
  db.investmentPosition.findMany.mockResolvedValue([stock('TEST11'), stock('ABCD3'), stock('TEST11'), fixed('CDI')]);
  db.assetQuote.groupBy.mockResolvedValue([{ ticker: 'TEST11', _max: { date: day('2026-11-25') } }, { ticker: 'ABCD3', _max: { date: day('2026-11-25') } }]);
  db.indexRate.aggregate.mockResolvedValue({ _min: { date: null }, _max: { date: null } });
  db.indexRate.createMany.mockResolvedValue({ count: 0 });
  snapshots.recordAccountSnapshots.mockResolvedValue({ recorded: [{ accountId: 'a', totalCents: 1 }], failedAccountIds: [] });
  brapi = {
    fetchQuotes: vi.fn(async () => ({ quotes: [{ ticker: 'TEST11', date: '2026-11-25', close: 10.5 }, { ticker: 'ABCD3', date: '2026-11-25', close: 20 }], warnings: [] })),
    fetchIndexHistory: vi.fn(async () => ({ closes: [], warnings: [] })),
  };
  // No movement anywhere unless a test says so: the CDI and the IBOV of the comparison (L14) are then not asked.
  db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: null } });
  db.assetQuote.aggregate.mockResolvedValue({ _min: { date: null }, _max: { date: null } });
  db.savingsGoal.aggregate.mockResolvedValue({ _min: { retirementIncomeMonth: null } });
  bcb = { fetchSeries: vi.fn(async () => ({ rates: [{ date: '2026-11-24', value: 0.05 }], warnings: [] })) };
});

describe('runInvestmentRefresh', () => {
  it('a retirement goal asks the IPCA with no IPCA+ title held, from two months before its income was set', async () => {
    // Two months before, so the answer always has a published month (the newest comes out with weeks of delay).
    db.savingsGoal.aggregate.mockResolvedValue({ _min: { retirementIncomeMonth: '2026-11' } });
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledWith('IPCA', '2026-09-01', '2026-11-25');
  });

  it('asks the quotes of the open stock positions with a single fetchQuotes call, each ticker once', async () => {
    await run();
    expect(brapi.fetchQuotes).toHaveBeenCalledTimes(1);
    expect(brapi.fetchQuotes.mock.calls[0]![0].sort()).toEqual(['ABCD3', 'TEST11']);
    expect(db.investmentPosition.findMany.mock.calls[0]![0].where).toEqual({ closedAt: null });
  });

  it('saves each close once per ticker and day with its source', async () => {
    const r = await run();
    expect(stored('TEST11', '2026-11-25')).toEqual({ close: '10.5', source: 'brapi' });
    expect(stored('ABCD3', '2026-11-25')).toEqual({ close: '20', source: 'brapi' });
    expect(quoteTable.size).toBe(2);
    expect(r.quotesSaved).toBe(2);
  });

  it('a close of brapi stored earlier on the same day is brought up to date', async () => {
    await db.assetQuote.createMany({ data: [{ ticker: 'TEST11', date: day('2026-11-25'), close: 9, source: 'brapi' }] });
    const r = await run();
    expect(stored('TEST11', '2026-11-25')).toEqual({ close: '10.5', source: 'brapi' });
    expect(r.quotesSaved).toBe(2);
  });

  it('a close the user typed for the same day is neither deleted nor overwritten (carteira L8)', async () => {
    await db.assetQuote.createMany({ data: [{ ticker: 'TEST11', date: day('2026-11-25'), close: 11.25, source: 'manual' }] });
    const r = await run();
    expect(stored('TEST11', '2026-11-25')).toEqual({ close: '11.25', source: 'manual' });
    expect(stored('ABCD3', '2026-11-25')).toEqual({ close: '20', source: 'brapi' });
    expect(r.quotesSaved).toBe(1);
  });

  it('a close the user typed for an earlier day stays, and the newer brapi close is added beside it', async () => {
    await db.assetQuote.createMany({ data: [{ ticker: 'TEST11', date: day('2026-11-20'), close: 11.25, source: 'manual' }] });
    await run();
    expect(stored('TEST11', '2026-11-20')).toEqual({ close: '11.25', source: 'manual' });
    expect(stored('TEST11', '2026-11-25')).toEqual({ close: '10.5', source: 'brapi' });
  });

  it('the first run asks the CDI since the oldest date of the positions, up to today', async () => {
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledTimes(1);
    expect(bcb.fetchSeries).toHaveBeenCalledWith('CDI', '2026-11-02', '2026-11-25');
  });

  it('an anchor older than the first movement widens the window', async () => {
    db.investmentPosition.findMany.mockResolvedValue([fixed('CDI', '2026-11-02', '2026-10-15')]);
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledWith('CDI', '2026-10-15', '2026-11-25');
  });

  it('later runs ask from the last stored day on, and store with skipDuplicates', async () => {
    db.indexRate.aggregate.mockResolvedValue({ _min: { date: day('2026-11-02') }, _max: { date: day('2026-11-20') } });
    db.indexRate.createMany.mockResolvedValue({ count: 1 });
    const r = await run();
    expect(bcb.fetchSeries).toHaveBeenCalledWith('CDI', '2026-11-20', '2026-11-25');
    const call = db.indexRate.createMany.mock.calls[0]![0];
    expect(call.skipDuplicates).toBe(true);
    expect(call.data).toEqual([expect.objectContaining({ index: 'CDI', date: day('2026-11-24'), source: 'bcb' })]);
    expect(call.data[0].value.toString()).toBe('0.05');
    expect(r.ratesSaved).toBe(1);
  });

  it('a position older than what is stored goes back to its date', async () => {
    db.indexRate.aggregate.mockResolvedValue({ _min: { date: day('2026-11-10') }, _max: { date: day('2026-11-20') } });
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledWith('CDI', '2026-11-02', '2026-11-25');
  });

  it('IPCA starts on the 1st of the month of the oldest date; prefixed asks for nothing', async () => {
    db.investmentPosition.findMany.mockResolvedValue([fixed('IPCA', '2026-03-17'), fixed('PREFIXED', '2026-01-02')]);
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledTimes(1);
    expect(bcb.fetchSeries).toHaveBeenCalledWith('IPCA', '2026-03-01', '2026-11-25');
  });

  it('asks only the indexes in use, and nothing from the Banco Central without fixed income or movement', async () => {
    db.investmentPosition.findMany.mockResolvedValue([stock('TEST11')]);
    await run();
    expect(bcb.fetchSeries).not.toHaveBeenCalled();
  });

  it('L14: the CDI of the comparison is asked from the first movement of any position, even with no CDI position', async () => {
    db.investmentPosition.findMany.mockResolvedValue([stock('TEST11')]);
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2024-03-04') } });
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledTimes(1);
    expect(bcb.fetchSeries).toHaveBeenCalledWith('CDI', '2024-03-04', '2026-11-25');
  });

  it('L14: a CDI position newer than the first movement still asks the CDI from the first movement', async () => {
    db.investmentPosition.findMany.mockResolvedValue([fixed('CDI', '2026-11-02')]);
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2025-06-10') } });
    await run();
    expect(bcb.fetchSeries).toHaveBeenCalledWith('CDI', '2025-06-10', '2026-11-25');
  });

  it('L14: a CDI used only by the comparison is never reported stale', async () => {
    db.investmentPosition.findMany.mockResolvedValue([stock('TEST11'), stock('ABCD3')]);
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2025-06-10') } });
    bcb.fetchSeries.mockResolvedValue({ rates: [], warnings: ['Banco Central unavailable'] });
    const r = await run();
    expect(r.stale.staleIndexes).toEqual([]);
  });

  it('L14: with no IBOV stored, asks the IBOV history since the first movement and stores one close a day under ^BVSP', async () => {
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2025-03-04') } });
    brapi.fetchIndexHistory.mockResolvedValue({
      closes: [{ date: '2025-03-05', close: 120000 }, { date: '2026-11-24', close: 150000.5 }, { date: '2026-11-25', close: 151000 }],
      warnings: [],
    });
    const r = await run();
    expect(brapi.fetchIndexHistory).toHaveBeenCalledWith('2025-03-04', '2026-11-25');
    expect(stored('^BVSP', '2025-03-05')).toEqual({ close: '120000', source: 'brapi' });
    expect(stored('^BVSP', '2026-11-25')).toEqual({ close: '151000', source: 'brapi' });
    expect(r.indexClosesSaved).toBe(3);
  });

  it('L14: with closes stored, asks only from the last stored day', async () => {
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2025-03-04') } });
    db.assetQuote.aggregate.mockResolvedValue({ _min: { date: day('2025-03-05') }, _max: { date: day('2026-11-21') } });
    await run();
    expect(brapi.fetchIndexHistory).toHaveBeenCalledWith('2026-11-21', '2026-11-25');
  });

  it('L14: the close of the IBOV stored earlier on the same day is brought up to date', async () => {
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2025-03-04') } });
    quoteTable.set('^BVSP|2026-11-25', { ticker: '^BVSP', date: day('2026-11-25'), close: { toString: () => '149000' }, source: 'brapi' });
    brapi.fetchIndexHistory.mockResolvedValue({ closes: [{ date: '2026-11-25', close: 151000 }], warnings: [] });
    await run();
    expect(stored('^BVSP', '2026-11-25')).toEqual({ close: '151000', source: 'brapi' });
  });

  it('L14: a failed IBOV fetch is only a warning; nothing stored is touched and the run goes on', async () => {
    db.investmentMovement.aggregate.mockResolvedValue({ _min: { date: day('2025-03-04') } });
    brapi.fetchIndexHistory.mockResolvedValue({ closes: [], warnings: ['brapi unavailable (timeout) for the IBOV'] });
    const r = await run();
    expect(r.warnings).toContain('brapi unavailable (timeout) for the IBOV');
    expect(snapshots.recordAccountSnapshots).toHaveBeenCalled();
    expect(r.stale.staleTickers).toBe(0);
  });

  it('L14: no movement anywhere: the IBOV is not asked', async () => {
    await run();
    expect(brapi.fetchIndexHistory).not.toHaveBeenCalled();
  });

  it('no stock position: brapi is not called', async () => {
    db.investmentPosition.findMany.mockResolvedValue([fixed('CDI')]);
    await run();
    expect(brapi.fetchQuotes).not.toHaveBeenCalled();
  });

  it('a failed quote fetch keeps what is stored, warns, and the snapshots still run', async () => {
    brapi.fetchQuotes.mockResolvedValue({ quotes: [], warnings: ['brapi unavailable (timeout): quotes not updated'] });
    const r = await run();
    expect(r.warnings).toContain('brapi unavailable (timeout): quotes not updated');
    expect(writes()).toBe(0);
    expect(snapshots.recordAccountSnapshots).toHaveBeenCalledWith('2026-11-25');
    expect(r.quotesSaved).toBe(0);
  });

  it('a failed Banco Central fetch keeps what is stored, warns, and the snapshots still run', async () => {
    bcb.fetchSeries.mockResolvedValue({ rates: [], warnings: ['Banco Central unavailable (network error) for CDI: rates not updated'] });
    const r = await run();
    expect(r.warnings.join(' ')).toMatch(/Banco Central unavailable/);
    expect(db.indexRate.createMany).not.toHaveBeenCalled();
    expect(snapshots.recordAccountSnapshots).toHaveBeenCalled();
  });

  it('never deletes or rewrites market data (the tables have no delete in the test double)', async () => {
    brapi.fetchQuotes.mockResolvedValue({ quotes: [], warnings: ['x'] });
    bcb.fetchSeries.mockResolvedValue({ rates: [], warnings: ['y'] });
    await expect(run()).resolves.toBeDefined();
  });

  it('the snapshots take the day of the run and are reported', async () => {
    const r = await run();
    expect(snapshots.recordAccountSnapshots).toHaveBeenCalledWith('2026-11-25');
    expect(r.snapshots).toEqual([{ accountId: 'a', totalCents: 1 }]);
  });

  it('a snapshot that fails really fails the run, naming only account ids, after everything else was done', async () => {
    snapshots.recordAccountSnapshots.mockResolvedValue({ recorded: [], failedAccountIds: ['acc-9'] });
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(InvestmentRefreshError);
    expect(err.failedAccountIds).toEqual(['acc-9']);
    expect(err.message).toContain('acc-9');
    expect(quoteTable.size).toBe(2);
  });

  it('a database failure while saving is not swallowed', async () => {
    const writers = ['upsert', 'updateMany', 'createMany'];
    const kept = writers.map((m) => db.assetQuote[m].getMockImplementation());
    for (const m of writers) db.assetQuote[m].mockRejectedValue(new Error('db down'));
    try {
      await expect(run()).rejects.toThrow('db down');
    } finally {
      writers.forEach((m, i) => db.assetQuote[m].mockImplementation(kept[i]));
    }
  });

  it('reports what is still stale in the stored data: the tickers whose fetch failed and that have no recent close', async () => {
    brapi.fetchQuotes.mockResolvedValue({ quotes: [], warnings: ['brapi refused the request'] });
    db.assetQuote.groupBy.mockResolvedValue([{ ticker: 'TEST11', _max: { date: day('2026-11-24') } }]);
    const r = await run();
    expect(r.stale.staleTickers).toBe(1); // ABCD3 was never quoted; TEST11 has yesterday's close
    expect(snapshots.recordAccountSnapshots).toHaveBeenCalled(); // the snapshots were still recorded
  });

  it('nothing is stale when the closes are fresh and the CDI just came into use', async () => {
    db.investmentPosition.findMany.mockResolvedValue([stock('TEST11'), stock('ABCD3'), fixed('CDI', '2026-11-24')]);
    const r = await run();
    expect(r.stale).toEqual({ staleTickers: 0, staleIndexes: [] });
  });

  it('a CDI in use for weeks with no stored rate is stale', async () => {
    db.investmentPosition.findMany.mockResolvedValue([fixed('CDI', '2026-10-01')]);
    bcb.fetchSeries.mockResolvedValue({ rates: [], warnings: ['Banco Central unavailable'] });
    const r = await run();
    expect(r.stale.staleIndexes).toEqual(['CDI']);
  });
});
