import { describe, expect, it } from 'vitest';
import { bookPerShare, capitalFromCvm, companiesFromFca, dfpReader, evaluateStockRule, itrReader, ttmOf, unitOf, type StockCompany, type StockTtm, type StockYear } from './stock-data.js';

/**
 * Graham e Gordon, tickets 03 and 04: the price over the average profit of five years and over the value of Graham.
 * Both only with exact data: the profit and the equity of the controllers (without the minorities), the shares in
 * circulation in a scale confirmed against the profit per share, and units by their composition. Invented companies only.
 */

const A = '11.111.111/0001-11';

describe('unitOf: how many shares a unit holds, as the company filed it', () => {
  it.each([
    ['1 ON / 2 PN', { on: 1, pn: 2 }],
    ['1 ON E 2 PNA', { on: 1, pn: 2 }],
    ['1 ON e 2PNs', { on: 1, pn: 2 }],
    ['1 ação ordinária e 4 ações preferenciais', { on: 1, pn: 4 }],
    ['2 ações preferenciais e 1 ação ordinária', { on: 1, pn: 2 }],
    ['1 TEST3 + 4 TEST4', { on: 1, pn: 4 }],
  ])('"%s"', (text, unit) => expect(unitOf(text)).toEqual(unit));
  it('anything it does not read whole is unknown, never half read', () => {
    for (const text of ['', '1 PN + 3 Recibos de Subscrição', 'uma ON e duas PN', 'ON']) expect(unitOf(text)).toBeNull();
  });
  it('goes along with the company, for units only', () => {
    const head = 'CNPJ_Companhia;Data_Referencia;Versao;Valor_Mobiliario;Codigo_Negociacao;Composicao_BDR_Unit;Mercado;Data_Fim_Negociacao;Segmento;Data_Inicio_Listagem';
    const [unit, on] = companiesFromFca([head, `${A};2026-01-01;1;Units;TEST11;1 ON / 2 PN;Bolsa;;;`, `${A};2026-01-01;1;Ações Ordinárias;TEST3;;Bolsa;;;`].join('\n'));
    expect(unit).toMatchObject({ unitOn: 1, unitPn: 2 });
    expect(on!.unitOn).toBeUndefined();
  });
});

describe('capitalFromCvm: shares in circulation at the end of each period', () => {
  it('takes the treasury ones out and keeps the newest version', () => {
    const csv = [
      'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;QT_ACAO_ORDIN_CAP_INTEGR;QT_ACAO_PREF_CAP_INTEGR;QT_ACAO_TOTAL_CAP_INTEGR;QT_ACAO_ORDIN_TESOURO;QT_ACAO_PREF_TESOURO;QT_ACAO_TOTAL_TESOURO',
      `${A};2026-09-30;2;EMPRESA;1000;500;1500;100;0;100`,
      `${A};2026-09-30;1;EMPRESA;9;9;18;0;0;0`,
    ].join('\n');
    expect(capitalFromCvm(csv).get(`${A}|2026-09-30`)).toEqual({ on: 900, pn: 500 });
  });
});

describe('bookPerShare: the equity of the controllers over the shares, in reais', () => {
  // R$ 800 mil of profit, R$ 8 milhões of equity (statement in thousands), 1.000.000 shares: R$ 0,80 and R$ 8,00 a share.
  const t = { controllersIncome: 800, controllersEquity: 8000, epsOn: 0.8, epsPn: null };
  it('common shares', () => expect(bookPerShare(t, { on: 1_000_000, pn: 0 })).toBeCloseTo(8, 8));
  it('both classes', () => expect(bookPerShare({ ...t, epsPn: 0.8 }, { on: 400_000, pn: 600_000 })).toBeCloseTo(8, 8));
  it('shares filed in thousands, or a statement in units, are told by the profit per share', () => {
    expect(bookPerShare(t, { on: 1_000, pn: 0 })).toBeCloseTo(8, 8);
    expect(bookPerShare({ ...t, controllersIncome: 800_000, controllersEquity: 8_000_000 }, { on: 1_000_000, pn: 0 })).toBeCloseTo(8, 8);
  });
  it('a quantity that does not match the profit per share in any scale is unknown (a split, a new issue)', () => {
    expect(bookPerShare(t, { on: 2_000_000, pn: 0 })).toBeNull();
    expect(bookPerShare(t, { on: 0, pn: 0 })).toBeNull();
    expect(bookPerShare(t, { on: 400_000, pn: 600_000 })).toBeNull(); // no profit per share of the PN
    expect(bookPerShare({ ...t, controllersEquity: null }, { on: 1_000_000, pn: 0 })).toBeNull();
    expect(bookPerShare(t, null)).toBeNull();
  });
});

const DRE = 'CNPJ_CIA;DT_REFER;VERSAO;DT_INI_EXERC;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA';
const BP = 'CNPJ_CIA;DT_REFER;VERSAO;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA';

describe('the profit and the equity of the controllers', () => {
  const dfp = (consolidated: boolean, lines: string[], balance: string[]) => {
    const r = dfpReader();
    r.file('DRE', consolidated);
    [DRE, ...lines.map((l) => `${A};2025-12-31;1;2025-01-01;2025-12-31;${l}`)].forEach((l) => r.line(l));
    r.file('BPP', consolidated);
    [BP, ...balance.map((l) => `${A};2025-12-31;1;2025-12-31;${l}`)].forEach((l) => r.line(l));
    return r.result()[0]!;
  };
  it('leave the minorities out', () => {
    const y = dfp(true, ['3.11;Lucro/Prejuízo Consolidado do Período;1000', '3.11.01;Atribuído a Sócios da Empresa Controladora;800'], ['2.03;Patrimônio Líquido Consolidado;9000', '2.03.09;Participação dos Acionistas Não Controladores;1000']);
    expect(y).toMatchObject({ netIncome: 1000, controllersIncome: 800, equity: 9000, controllersEquity: 8000 });
  });
  it('in the layout of banks too', () => {
    const y = dfp(true, ['3.09;Lucro/Prejuízo Consolidado do Período;1000', '3.09.01;Atribuído aos Sócios da Empresa Controladora;800'], ['2.07;Patrimônio Líquido Consolidado;9000', '2.07.02;Patrimônio Líquido Atribuído aos Não Controladores;1000']);
    expect(y).toMatchObject({ netIncome: 1000, controllersIncome: 800, controllersEquity: 8000 });
  });
  it('are the whole company in an individual statement, and unknown in a consolidated one that does not say', () => {
    expect(dfp(false, ['3.11;Lucro/Prejuízo do Período;500'], ['2.03;Patrimônio Líquido;4000'])).toMatchObject({ controllersIncome: 500, controllersEquity: 4000 });
    const y = dfp(true, ['3.11;Lucro/Prejuízo Consolidado do Período;1000'], ['2.03;Patrimônio Líquido Consolidado;9000']);
    expect([y.controllersIncome ?? null, y.controllersEquity ?? null]).toEqual([null, null]);
  });
  it('come from the individual statement when the consolidated one leaves them blank or at zero', () => {
    const r = dfpReader();
    const feed = (kind: 'DRE' | 'BPP', consolidated: boolean, lines: string[]) => {
      r.file(kind, consolidated);
      [kind === 'DRE' ? DRE : BP, ...lines].forEach((l) => r.line(l));
    };
    feed('DRE', true, [`${A};2025-12-31;1;2025-01-01;2025-12-31;3.11;Lucro/Prejuízo Consolidado do Período;1000`, `${A};2025-12-31;1;2025-01-01;2025-12-31;3.11.01;Atribuído a Sócios da Empresa Controladora;0`]);
    feed('DRE', false, [`${A};2025-12-31;1;2025-01-01;2025-12-31;3.11;Lucro/Prejuízo do Período;800`]);
    feed('BPP', true, [`${A};2025-12-31;1;2025-12-31;2.03;Patrimônio Líquido Consolidado;9000`]);
    feed('BPP', false, [`${A};2025-12-31;1;2025-12-31;2.03;Patrimônio Líquido;8000`]);
    expect(r.result()[0]).toMatchObject({ netIncome: 1000, controllersIncome: 800, equity: 9000, controllersEquity: 8000 });
  });
  it('go into the twelve months', () => {
    const itr = itrReader();
    itr.file('DRE', true);
    [
      DRE,
      `${A};2026-09-30;1;2026-01-01;2026-09-30;3.11.01;Atribuído a Sócios da Empresa Controladora;700`,
      `${A};2026-09-30;1;2025-01-01;2025-09-30;3.11.01;Atribuído a Sócios da Empresa Controladora;600`,
    ].forEach((l) => itr.line(l));
    itr.file('BPP', true);
    [BP, `${A};2026-09-30;1;2026-09-30;2.03;Patrimônio Líquido Consolidado;9500`, `${A};2026-09-30;1;2026-09-30;2.03.09;Participação dos Acionistas Não Controladores;500`].forEach((l) => itr.line(l));
    const before = dfp(true, ['3.11.01;Atribuído a Sócios da Empresa Controladora;800'], []);
    expect(ttmOf([before], itr.result())).toMatchObject({ controllersIncome: 900, controllersEquity: 9000 });
  });
});

const year = (y: number, epsOn: number, o: Partial<StockYear> = {}): StockYear => ({
  cnpj: A, year: y, revenue: null, ebit: null, netIncome: epsOn * 1000, equity: null, loans: null, cash: null, dividends: null, epsOn, epsPn: null, controllersIncome: epsOn * 1000, ...o,
});
const data = (o: { years?: StockYear[]; ttm?: Partial<StockTtm>; company?: Partial<StockCompany>; close?: number | null } = {}) => ({
  kind: 'stock' as const,
  company: { ticker: 'TEST3', cnpj: A, shareClass: 'ON', segment: null, listingStart: null, fcaRef: '2026-01-01', liquidityMonth: null, avgDailyLiquidity: null, ...o.company } as StockCompany,
  years: o.years ?? [year(2021, 1), year(2022, 2), year(2023, 3), year(2024, 4), year(2025, 5)],
  ttm: { cnpj: A, periodEnd: '2026-09-30', revenue: null, ebit: null, netIncome: 2000, equity: null, loans: null, cash: null, epsOn: 2, epsPn: null, controllersIncome: 2000, bookPerShare: 10, ...o.ttm } as StockTtm,
  quote: o.close === null ? null : { close: o.close ?? 30, date: '2026-12-01' },
  today: '2026-12-08',
});
const ev = (indicator: string, limit: number, d = data()) => evaluateStockRule({ indicator, op: '<=', limit } as never, d);

describe('PE_AVG_5Y: price over the average profit per share of the five closed years', () => {
  it('30 / ((1+2+3+4+5)/5) = 10', () => {
    expect(ev('PE_AVG_5Y', 12)).toEqual({ yes: true, value: 10, ref: '2025', missing: null });
    expect(ev('PE_AVG_5Y', 8).yes).toBe(false);
  });
  it('four years stay pending', () => {
    expect(ev('PE_AVG_5Y', 12, data({ years: [year(2022, 2), year(2023, 3), year(2024, 4), year(2025, 5)] })).missing).toBe('missing_years');
  });
  it('an average loss answers "no", whatever the limit', () => {
    expect(ev('PE_AVG_5Y', 99, data({ years: [year(2021, -9), year(2022, 1), year(2023, 1), year(2024, 1), year(2025, 1)] }))).toEqual({ yes: false, value: null, ref: '2025', missing: null, basis: 'loss' });
  });
  it('a 2-for-1 split on the way makes the years incomparable: pending; also one after the last closed year', () => {
    const split = [year(2021, 1), year(2022, 2), year(2023, 1.5, { controllersIncome: 3000 }), year(2024, 2, { controllersIncome: 4000 }), year(2025, 2.5, { controllersIncome: 5000 })];
    expect(ev('PE_AVG_5Y', 12, data({ years: split, ttm: { epsOn: 1, controllersIncome: 2000 } })).missing).toBe('split');
    expect(ev('PE_AVG_5Y', 12, data({ ttm: { epsOn: 1, controllersIncome: 2000 } })).missing).toBe('split');
  });
  it('a unit adds its shares; without a composition it stays pending', () => {
    const years = [2021, 2022, 2023, 2024, 2025].map((y) => year(y, 1, { epsPn: 1 }));
    expect(ev('PE_AVG_5Y', 12, data({ years, ttm: { epsOn: 1, epsPn: 1, controllersIncome: 1000 }, company: { shareClass: 'UNIT', unitOn: 1, unitPn: 2 } })).value).toBe(10);
    expect(ev('PE_AVG_5Y', 12, data({ years, company: { shareClass: 'UNIT' } })).missing).toBe('not_filled');
  });
  it('no quote, or a year without the profit per share, stays pending', () => {
    expect(ev('PE_AVG_5Y', 12, data({ close: null })).missing).toBe('no_quote');
    expect(ev('PE_AVG_5Y', 12, data({ years: [year(2021, 1), year(2022, 2, { epsOn: null }), year(2023, 3), year(2024, 4), year(2025, 5)] })).missing).toBe('not_filled');
  });
});

describe('PRICE_TO_GRAHAM: price over the square root of 15 x 1.5 x profit x book value, a share', () => {
  it('30 / sqrt(15 x 1.5 x 2 x 10) = 1.4142', () => {
    expect(ev('PRICE_TO_GRAHAM', 1).yes).toBe(false);
    expect(ev('PRICE_TO_GRAHAM', 1).value).toBeCloseTo(Math.SQRT2, 6);
    expect(ev('PRICE_TO_GRAHAM', 1, data({ close: 20 })).yes).toBe(true);
  });
  it('a unit of 3 shares multiplies both', () => {
    const d = data({ close: 90, ttm: { epsPn: 2 }, company: { shareClass: 'UNIT', unitOn: 1, unitPn: 2 } });
    expect(ev('PRICE_TO_GRAHAM', 1, d).value).toBeCloseTo(Math.SQRT2, 6);
  });
  it('a loss or a negative equity does not apply: never "no"', () => {
    expect(ev('PRICE_TO_GRAHAM', 1, data({ ttm: { epsOn: -1 } }))).toEqual({ yes: null, value: null, ref: '2026-09-30', missing: 'not_applicable' });
    expect(ev('PRICE_TO_GRAHAM', 1, data({ ttm: { bookPerShare: -3 } })).missing).toBe('not_applicable');
  });
  it('no book value (another layout, a quantity that does not match) or no quote stays pending', () => {
    expect(ev('PRICE_TO_GRAHAM', 1, data({ ttm: { bookPerShare: null } })).missing).toBe('not_filled');
    expect(ev('PRICE_TO_GRAHAM', 1, data({ close: null })).missing).toBe('no_quote');
  });
});

describe('STOCK_PRICE_TO_BOOK: what banks and insurers look at next to the ROE', () => {
  it('30 / 10 = 3; a negative equity does not apply', () => {
    expect(ev('STOCK_PRICE_TO_BOOK', 1)).toEqual({ yes: false, value: 3, ref: '2026-09-30', missing: null });
    expect(ev('STOCK_PRICE_TO_BOOK', 1, data({ ttm: { bookPerShare: 0 } })).missing).toBe('not_applicable');
  });
});
