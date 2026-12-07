import { describe, expect, it } from 'vitest';

import { compareOffers, ipca12mPct, titleRates, type MarketLevels } from './fixed-income-rates.js';
import type { CalcMovement, MovementType } from './investments.calc.js';
import { SEEDED_TAX_RATES as RATES } from './tax-rates.fixture.js';

// Invented data only (carteira L18, specs/investimentos-carteira-fase2.md section 8b).
let seq = 0;
const mv = (type: MovementType, date: string, amountCents: number): CalcMovement => ({
  id: `m${++seq}`,
  type,
  date,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
  quantity: null,
  amountCents,
});

// A Monday.
const ASOF = '2026-12-07';
const shift = (n: number): string => new Date(Date.parse(`${ASOF}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** CDI of 0,05% a day; IPCA of 4% in 12 months. */
const MARKET: MarketLevels = { cdiDailyPct: 0.05, selicDailyPct: 0.049, ipca12mPct: 4 };
const cdiYearPct = ((1 + 0.05 / 100) ** 252 - 1) * 100;

const title = (over: Partial<Parameters<typeof titleRates>[0]>) => ({
  name: 'CDB Banco Exemplo',
  indexer: 'CDI' as string | null,
  rate: 100 as number | null,
  maturityDate: shift(800) as string | null,
  valueCents: 100_000,
  costCents: 100_000,
  movements: [mv('OPENING', shift(-200), 100_000)],
  ...over,
});

describe('titleRates: taxa equivalente a um CDB', () => {
  it('LCA de 92% do CDI com 300 dias até o vencimento (IR de 20%) equivale a CDB de 115% do CDI', () => {
    const r = titleRates(title({ name: 'LCA Banco Verde', rate: 92, maturityDate: shift(300) }), MARKET, RATES, ASOF)!;
    expect(r.exempt).toBe(true);
    expect(r.remainingDays).toBe(300);
    expect(r.irRatePct).toBe(20);
    expect(r.equivalentCdiPct).toBe(115);
    expect(r.estimated).toBe(false);
  });

  it('CDB de 110% do CDI é ele mesmo, com o IR do prazo que falta', () => {
    const r = titleRates(title({ rate: 110 }), MARKET, RATES, ASOF)!;
    expect(r).toMatchObject({ exempt: false, equivalentCdiPct: 110, irRatePct: 15, remainingDays: 800, estimated: false });
  });

  it('prefixado que rende o mesmo que o CDI no ano dá 100% do CDI, marcado como estimativa', () => {
    const r = titleRates(title({ indexer: 'PREFIXED', rate: cdiYearPct }), MARKET, RATES, ASOF)!;
    expect(r.equivalentCdiPct).toBe(100);
    expect(r.estimated).toBe(true);
  });

  it('IPCA + 6% com IPCA de 4% em 12 meses equivale ao prefixado de 10,24% a.a.', () => {
    const ipca = titleRates(title({ indexer: 'IPCA', rate: 6 }), MARKET, RATES, ASOF)!;
    const pre = titleRates(title({ indexer: 'PREFIXED', rate: 10.24 }), MARKET, RATES, ASOF)!;
    expect(ipca.equivalentCdiPct).toBe(pre.equivalentCdiPct);
    expect(ipca.estimated).toBe(true);
    expect(ipca.equivalentCdiPct).toBeLessThan(100);
  });

  it('sem vencimento, a LCA não tem prazo para a alíquota: sem equivalente e sem projeção', () => {
    const r = titleRates(title({ name: 'LCA Banco Verde', rate: 92, maturityDate: null }), MARKET, RATES, ASOF)!;
    expect(r).toMatchObject({ remainingDays: null, irRatePct: null, equivalentCdiPct: null, maturity: null });
  });

  it('sem CDI guardado, o prefixado não tem equivalente; o CDB em % do CDI continua com a própria taxa', () => {
    const none: MarketLevels = { cdiDailyPct: null, selicDailyPct: null, ipca12mPct: null };
    expect(titleRates(title({ indexer: 'PREFIXED', rate: 12 }), none, RATES, ASOF)!.equivalentCdiPct).toBeNull();
    const cdb = titleRates(title({ rate: 105 }), none, RATES, ASOF)!;
    expect(cdb.equivalentCdiPct).toBe(105);
    expect(cdb.maturity).toBeNull();
  });

  it('sem indexador ou sem taxa não há o que mostrar', () => {
    expect(titleRates(title({ indexer: null }), MARKET, RATES, ASOF)).toBeNull();
    expect(titleRates(title({ rate: null }), MARKET, RATES, ASOF)).toBeNull();
  });
});

describe('titleRates: valor no vencimento, se o CDI ficar como hoje', () => {
  it('CDB 100% do CDI, 10 dias úteis até o vencimento: bruto, IR de 20% sobre o ganho e líquido', () => {
    // 07/12 (segunda) a 21/12: 10 dias úteis. 1.000,00 x 1,0005^10 = 1.005,01; ganho 5,01; IR 20% = 1,00.
    const r = titleRates(title({ maturityDate: shift(14) }), MARKET, RATES, ASOF)!;
    expect(r.maturity).toEqual({ date: shift(14), grossCents: 100_501, taxCents: 100, netCents: 100_401 });
  });

  it('LCA no vencimento: líquido igual ao bruto', () => {
    const r = titleRates(title({ name: 'LCA Banco Verde', rate: 92, maturityDate: shift(300) }), MARKET, RATES, ASOF)!;
    expect(r.maturity!.taxCents).toBe(0);
    expect(r.maturity!.netCents).toBe(r.maturity!.grossCents);
    expect(r.maturity!.grossCents).toBeGreaterThan(100_000);
  });

  it('o IR do vencimento conta os dias desde a aplicação, não desde hoje', () => {
    // aplicada há 200 dias, vence em 600: no vencimento são 800 dias, alíquota 15%
    const r = titleRates(title({ maturityDate: shift(600) }), MARKET, RATES, ASOF)!;
    const gain = r.maturity!.grossCents - 100_000;
    expect(r.maturity!.taxCents).toBe(Math.round(gain * 0.15));
  });

  it('título já vencido não tem projeção', () => {
    expect(titleRates(title({ maturityDate: shift(-1) }), MARKET, RATES, ASOF)!.maturity).toBeNull();
  });
});

describe('compareOffers: líquido no vencimento de cada oferta, lado a lado', () => {
  it('LCI de 98% do CDI (equivale a CDB de 115%) rende mais que CDB de 112% em dois anos (IR de 15%)', () => {
    const out = compareOffers(
      [
        { product: 'CDB', indexer: 'CDI', rate: 112, days: 730, amountCents: 100_000 },
        { product: 'LCI', indexer: 'CDI', rate: 98, days: 730, amountCents: 100_000 },
        { product: 'CDB', indexer: 'PREFIXED', rate: 13.5, days: 730, amountCents: 100_000 },
      ],
      MARKET,
      RATES,
      ASOF,
    )!;
    expect(out.bestIndex).toBe(1);
    for (const o of out.offers) expect(o.netCents).toBe(o.grossCents - o.taxCents);
    expect(out.offers[1]!.taxCents).toBe(0);
    const cdb = out.offers[0]!;
    expect(cdb.taxCents).toBe(Math.round((cdb.grossCents - 100_000) * 0.15));
    expect(out.offers[1]!.equivalentCdiPct).toBeCloseTo(98 / 0.85, 1);
  });

  it('prazo curto paga IOF antes do IR', () => {
    const out = compareOffers([{ product: 'CDB', indexer: 'CDI', rate: 100, days: 10, amountCents: 1_000_000 }], MARKET, RATES, ASOF)!;
    const o = out.offers[0]!;
    expect(o.taxCents).toBeGreaterThan(Math.round((o.grossCents - 1_000_000) * 0.225));
  });

  it('sem CDI guardado não compara oferta em % do CDI', () => {
    expect(compareOffers([{ product: 'CDB', indexer: 'CDI', rate: 100, days: 365, amountCents: 100_000 }], { cdiDailyPct: null, selicDailyPct: null, ipca12mPct: null }, RATES, ASOF)).toBeNull();
  });
});

describe('ipca12mPct', () => {
  it('compõe os últimos 12 meses guardados', () => {
    // 14 meses de 2025-01 a 2026-02: os dois primeiros (5%) ficam de fora
    const months = Array.from({ length: 14 }, (_, i) => ({ date: new Date(Date.UTC(2025, i, 1)).toISOString().slice(0, 10), value: i < 2 ? 5 : 0.5 }));
    expect(ipca12mPct(months)).toBeCloseTo((1.005 ** 12 - 1) * 100, 6);
    expect(ipca12mPct(months.slice(0, 5))).toBeNull();
  });
});
