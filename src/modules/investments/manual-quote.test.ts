import { beforeEach, describe, expect, it, vi } from 'vitest';

// Carteira L8: the close the user types for a stock position. The double has only what the rule may use: no delete.
const db = vi.hoisted(() => ({ assetQuote: { upsert: vi.fn() } }));
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

import { saveManualQuote } from './manual-quote.js';

// Invented data only.
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const position = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000010',
  householdId: '00000000-0000-4000-8000-0000000000f0',
  kind: 'STOCK_EXCHANGE',
  ticker: 'TEST11',
  closedAt: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.assetQuote.upsert.mockImplementation(async (args: { create: Record<string, unknown> }) => args.create);
});

describe('saveManualQuote', () => {
  it('stores the close of the ticker on the day with source manual, replacing that day only (upsert)', async () => {
    const r = await saveManualQuote(position() as never, { date: '2026-12-04', close: 98.123456 });
    expect(db.assetQuote.upsert).toHaveBeenCalledTimes(1);
    const call = db.assetQuote.upsert.mock.calls[0]![0];
    expect(call.where).toEqual({ ticker_date: { ticker: 'TEST11', date: day('2026-12-04') } });
    expect(call.create).toMatchObject({ ticker: 'TEST11', date: day('2026-12-04'), source: 'manual' });
    expect(call.create.close.toString()).toBe('98.123456');
    expect(call.update).toMatchObject({ source: 'manual' });
    expect(call.update.close.toString()).toBe('98.123456');
    expect(r).toEqual({ ticker: 'TEST11', date: '2026-12-04', close: 98.123456, source: 'manual' });
  });

  it.each([
    ['a fixed income position', { kind: 'FIXED_INCOME', ticker: null }],
    ['a fixed income position, even with a ticker', { kind: 'FIXED_INCOME', ticker: 'TEST11' }],
    ['a closed position', { closedAt: day('2026-11-30') }],
    ['a stock position without ticker', { ticker: null }],
  ])('refuses %s with 400 and writes nothing', async (_label, over) => {
    await expect(saveManualQuote(position(over) as never, { date: '2026-12-04', close: 10 })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.assetQuote.upsert).not.toHaveBeenCalled();
  });
});

describe('saveManualQuote for a crypto position (P43 L2)', () => {
  it('stores the close under the key of the coin ("CRYPTO:BTC"), source manual, and answers with the coin code', async () => {
    const r = await saveManualQuote(position({ kind: 'CRYPTO', ticker: 'BTC' }) as never, { date: '2026-12-09', close: 498765.4321 });
    const call = db.assetQuote.upsert.mock.calls[0]![0];
    expect(call.where).toEqual({ ticker_date: { ticker: 'CRYPTO:BTC', date: day('2026-12-09') } });
    expect(call.create).toMatchObject({ ticker: 'CRYPTO:BTC', source: 'manual' });
    expect(r).toEqual({ ticker: 'BTC', date: '2026-12-09', close: 498765.4321, source: 'manual' });
  });

  it('a closed crypto position is refused', async () => {
    await expect(saveManualQuote(position({ kind: 'CRYPTO', ticker: 'BTC', closedAt: day('2026-11-30') }) as never, { date: '2026-12-09', close: 1 })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.assetQuote.upsert).not.toHaveBeenCalled();
  });
});
