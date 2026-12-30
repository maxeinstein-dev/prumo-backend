import { describe, expect, it, vi } from 'vitest';
import { evaluateRule, type FiiMonth } from './fii-data.js';
import { treasuryRealRate, refreshTreasuryRate, startTreasuryRate, TREASURY_RATE_CRON } from './treasury-rate.js';

/** Graham e Gordon, ticket 05: the rate of the Tesouro IPCA+ and the DY of a FII above it. Invented rates. */

const CSV = [
  'Tipo Titulo;Data Vencimento;Data Base;Taxa Compra Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha',
  'Tesouro Selic;01/03/2037;29/12/2026;0,06;0,07;1,00;1,00;1,00',
  'Tesouro IPCA+;15/05/2035;28/12/2026;9,99;9,99;1,00;1,00;1,00',
  'Tesouro IPCA+;15/05/2029;29/12/2026;5,10;5,22;1,00;1,00;1,00',
  'Tesouro IPCA+;15/05/2035;29/12/2026;6,25;6,37;1,00;1,00;1,00',
  'Tesouro IPCA+;15/08/2040;29/12/2026;6,40;6,52;1,00;1,00;1,00',
  'Tesouro IPCA+ com Juros Semestrais;15/08/2036;29/12/2026;7,00;7,12;1,00;1,00;1,00',
  'Tesouro IPCA+;15/05/2035;31/12/2004;8,00;8,12;1,00;1,00;1,00',
].join('\r\n');

describe('treasuryRealRate', () => {
  it('takes the buying rate of the latest day, of the IPCA+ without coupons maturing closest to ten years ahead', () => {
    expect(treasuryRealRate(Buffer.from(CSV, 'latin1'))).toEqual({ date: '2026-12-29', maturity: '2035-05-15', ratePct: 6.25 });
  });
  it('a file in another layout, or without the bond, gives nothing', () => {
    expect(treasuryRealRate(Buffer.from('a;b;c\n1;2;3'))).toBeNull();
    expect(treasuryRealRate(Buffer.from(CSV.split('\r\n').slice(0, 2).join('\n')))).toBeNull();
  });
});

const fakeDb = (latest: string | null = null) => {
  const rows: Array<Record<string, unknown>> = latest ? [{ date: new Date(`${latest}T00:00:00Z`) }] : [];
  const treasuryRealRate = {
    upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => rows.push(create)),
    findFirst: vi.fn(async () => rows.at(-1) ?? null),
  };
  return { db: { treasuryRealRate } as never, rows, upsert: treasuryRealRate.upsert };
};
const answer = (body: string, ok = true) => vi.fn(async () => ({ ok, status: ok ? 200 : 503, arrayBuffer: async () => new Uint8Array(Buffer.from(body, 'latin1')).buffer })) as never;

describe('keeping the rate', () => {
  it('writes the rate of the day; a source that fails keeps what there is and throws nothing', async () => {
    const { db, rows } = fakeDb();
    expect(await refreshTreasuryRate({ fetch: answer(CSV), db })).toMatchObject({ ok: true, date: '2026-12-29' });
    expect(rows).toEqual([{ date: new Date('2026-12-29T00:00:00Z'), maturity: new Date('2035-05-15T00:00:00Z'), ratePct: 6.25 }]);
    const failed = fakeDb();
    expect((await refreshTreasuryRate({ fetch: answer('', false), db: failed.db })).ok).toBe(false);
    expect(failed.upsert).not.toHaveBeenCalled();
  });
  it('asks every day, and at boot only when the last rate is older than four days', async () => {
    const schedule = vi.fn();
    const refresh = vi.fn(async () => ({ ok: true, date: '2026-12-29' }));
    const now = () => Date.parse('2026-12-30T12:00:00Z');
    await startTreasuryRate({ schedule, refresh, db: fakeDb('2026-12-28').db, now, log: () => undefined });
    expect(schedule).toHaveBeenCalledWith(TREASURY_RATE_CRON, expect.any(Function));
    expect(refresh).not.toHaveBeenCalled();
    await startTreasuryRate({ refresh, db: fakeDb('2026-12-20').db, now, log: () => undefined });
    await startTreasuryRate({ refresh, db: fakeDb().db, now, log: () => undefined });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('DY_MINUS_IPCA: the DY of 12 months on the price less that rate, in points', () => {
  // 12 x 1% x R$ 10 = R$ 1.20 a quota, at R$ 10: 12%.
  const months = (n = 12): FiiMonth[] =>
    Array.from({ length: n }, (_, i) => ({ ticker: 'TEST11', month: new Date(Date.UTC(2025, 10 + i, 1)).toISOString().slice(0, 7), netWorth: null, holders: null, navPerShare: 10, dividendYield: 0.01, equityReturn: null, adminFee: null }));
  const ev = (o: object = {}) =>
    evaluateRule({ indicator: 'DY_MINUS_IPCA', op: '>=', limit: 5 }, { fund: null, months: months(), quote: { close: 10, date: '2026-12-29' }, realRate: { date: '2026-12-29', ratePct: 6.25 }, today: '2026-12-30', ...o });
  it('12% - 6.25% = 5.75 points', () => expect(ev()).toEqual({ yes: true, value: 5.75, ref: '2026-10', missing: null }));
  it('a DY that is pending stays pending, for its own reason', () => {
    expect(ev({ months: months(11) }).missing).toBe('missing_months');
    expect(ev({ quote: null }).missing).toBe('no_quote');
  });
  it('no rate, or one older than ten days, stays pending', () => {
    expect(ev({ realRate: null }).missing).toBe('no_rate');
    expect(ev({ realRate: { date: '2026-12-19', ratePct: 6.25 } }).missing).toBe('no_rate');
    expect(ev({ realRate: { date: '2026-12-20', ratePct: 6.25 } }).missing).toBeNull();
  });
});
