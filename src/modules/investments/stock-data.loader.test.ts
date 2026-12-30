import { describe, expect, it, vi } from 'vitest';

import { buildZip } from '../../shared/xlsx/__fixtures__/build-xlsx.js';
import { loadStockRuleData, refreshStockData, startStockData, STOCK_DATA_CRON } from './stock-data.loader.js';

// Carteira L21: the companies (FCA), their years (DFP of three files, two fiscal years each) and their liquidity
// (COTAHIST) kept in stock_companies and stock_years. Invented companies only.

const A = '11.111.111/0001-11';
const FCA_HEAD =
  'CNPJ_Companhia;Data_Referencia;Versao;ID_Documento;Nome_Empresarial;Valor_Mobiliario;Sigla_Classe_Acao_Preferencial;Classe_Acao_Preferencial;Codigo_Negociacao;Composicao_BDR_Unit;Mercado;Sigla_Entidade_Administradora;Entidade_Administradora;Data_Inicio_Negociacao;Data_Fim_Negociacao;Segmento;Data_Inicio_Listagem;Data_Fim_Listagem';
const DRE_HEAD = 'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;CD_CVM;GRUPO_DFP;MOEDA;ESCALA_MOEDA;ORDEM_EXERC;DT_INI_EXERC;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA;ST_CONTA_FIXA';
const dre = (year: number, code: string, desc: string, value: number, refer: number) =>
  `${A};${refer}-12-31;1;EMPRESA;1;DF Consolidado;REAL;MIL;ÚLTIMO;${year}-01-01;${year}-12-31;${code};${desc};${value};S`;

const fcaZip = (year: number) =>
  buildZip([
    {
      name: `fca_cia_aberta_valor_mobiliario_${year}.csv`,
      data: Buffer.from([FCA_HEAD, `${A};${year}-01-01;1;1;EMPRESA TESTE;Ações Ordinárias;;;TEST3;;Bolsa;B3;B3;2010-01-01;;Novo Mercado;2010-01-04;`].join('\n'), 'latin1'),
    },
  ]);
// The ITR of 2026: accumulated until September (90) and the same period of 2025 (80).
const itrZip = (year: number) =>
  buildZip([
    {
      name: `itr_cia_aberta_DRE_con_${year}.csv`,
      data: Buffer.from(
        [
          DRE_HEAD,
          `${A};${year}-09-30;1;EMPRESA;1;ITR;REAL;MIL;ÚLTIMO;${year}-01-01;${year}-09-30;3.11;Lucro/Prejuízo Consolidado do Período;90;S`,
          ...[['3.11.01', 'Atribuído a Sócios da Empresa Controladora', 90, 80], ['3.99.01.01', 'ON', 0.09, 0.08]].flatMap(([code, desc, now, before]) => [
            `${A};${year}-09-30;1;EMPRESA;1;ITR;REAL;MIL;ÚLTIMO;${year}-01-01;${year}-09-30;${code};${desc};${now};S`,
            `${A};${year}-09-30;1;EMPRESA;1;ITR;REAL;MIL;PENÚLTIMO;${year - 1}-01-01;${year - 1}-09-30;${code};${desc};${before};S`,
          ]),
          `${A};${year}-09-30;1;EMPRESA;1;ITR;REAL;MIL;PENÚLTIMO;${year - 1}-01-01;${year - 1}-09-30;3.11;Lucro/Prejuízo Consolidado do Período;80;S`,
        ].join('\n'),
        'latin1',
      ),
    },
    {
      name: `itr_cia_aberta_BPP_con_${year}.csv`,
      data: Buffer.from(
        [
          DRE_HEAD.replace('DT_INI_EXERC;', ''),
          `${A};${year}-09-30;1;EMPRESA;1;ITR;REAL;MIL;ÚLTIMO;${year}-09-30;2.03;Patrimônio Líquido Consolidado;9200;S`,
          `${A};${year}-09-30;1;EMPRESA;1;ITR;REAL;MIL;ÚLTIMO;${year}-09-30;2.03.09;Participação dos Acionistas Não Controladores;1200;S`,
        ].join('\n'),
        'latin1',
      ),
    },
    {
      name: `itr_cia_aberta_composicao_capital_${year}.csv`,
      data: Buffer.from(
        [
          'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;QT_ACAO_ORDIN_CAP_INTEGR;QT_ACAO_PREF_CAP_INTEGR;QT_ACAO_TOTAL_CAP_INTEGR;QT_ACAO_ORDIN_TESOURO;QT_ACAO_PREF_TESOURO;QT_ACAO_TOTAL_TESOURO',
          `${A};${year}-09-30;1;EMPRESA;1050000;0;1050000;50000;0;50000`,
        ].join('\n'),
        'latin1',
      ),
    },
  ]);
const dfpZip = (year: number) =>
  buildZip([
    { name: `dfp_cia_aberta_DRE_con_${year}.csv`, data: Buffer.from([DRE_HEAD, dre(year, '3.11', 'Lucro/Prejuízo Consolidado do Período', 100 + year - 2020, year), dre(year, '3.11.01', 'Atribuído a Sócios da Empresa Controladora', 100 + year - 2020, year), dre(year, '3.99.01.01', 'ON', (100 + year - 2020) / 1000, year), dre(year - 1, '3.11', 'Lucro/Prejuízo Consolidado do Período', 100 + year - 1 - 2020, year)].join('\n'), 'latin1') },
    { name: `dfp_cia_aberta_DRE_ind_${year}.csv`, data: Buffer.from([DRE_HEAD].join('\n'), 'latin1') },
  ]);
function cotahistZip(month: string): Buffer {
  const l = Array(245).fill(' ');
  const put = (from: number, text: string) => text.split('').forEach((c, i) => (l[from - 1 + i] = c));
  put(1, '01');
  put(3, `${month.replace('-', '')}03`);
  put(11, '02');
  put(13, 'TEST3'.padEnd(12));
  put(25, '010');
  put(171, String(1_200_000_000).padStart(18, '0'));
  put(231, 'BRTESTACNOR1');
  return buildZip([{ name: `COTAHIST_M${month.slice(5)}${month.slice(0, 4)}.TXT`, data: Buffer.from(l.join(''), 'latin1') }]);
}

const fakeFetch = (opts: { missing?: string[]; fail?: string[] } = {}) => {
  const calls: string[] = [];
  const body = (b: Buffer) => ({ ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  const fetch = vi.fn(async (url: string) => {
    calls.push(url);
    if (opts.fail?.some((f) => url.includes(f))) throw new Error('network');
    if (opts.missing?.some((m) => url.includes(m))) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const fca = /fca_cia_aberta_(\d{4})\.zip/.exec(url);
    if (fca) return body(fcaZip(Number(fca[1])));
    const itr = /itr_cia_aberta_(\d{4})\.zip/.exec(url);
    if (itr) return body(itrZip(Number(itr[1])));
    const dfp = /dfp_cia_aberta_(\d{4})\.zip/.exec(url);
    if (dfp) return body(dfpZip(Number(dfp[1])));
    const c = /COTAHIST_M(\d{2})(\d{4})\.ZIP/.exec(url);
    if (c) return body(cotahistZip(`${c[2]}-${c[1]}`));
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
};

const fakeDb = (companies: Array<Record<string, unknown>> = []) => {
  const state = { companies: [...companies], years: [] as Array<Record<string, unknown>>, ttm: [] as Array<Record<string, unknown>> };
  const table = (key: 'companies' | 'years' | 'ttm') => ({
    deleteMany: vi.fn(async () => {
      state[key] = [];
      return { count: 0 };
    }),
    createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
      state[key].push(...data.map((d) => ({ ...d, updatedAt: new Date('2026-12-08T06:00:00Z') })));
      return { count: data.length };
    }),
    aggregate: vi.fn(async () => ({
      _count: { _all: state[key].length, bookPerShare: state[key].filter((r) => r.bookPerShare).length },
      _max: { updatedAt: state[key].length ? new Date(Math.max(...state[key].map((r) => (r.updatedAt as Date).getTime()))) : null },
    })),
    findMany: vi.fn(async ({ where }: { where: Record<string, { in: string[] }> }) => {
      const [field, cond] = Object.entries(where)[0]!;
      return state[key].filter((r) => cond.in.includes(r[field] as string));
    }),
  });
  const stockCompany = table('companies');
  const stockYear = table('years');
  const stockTtm = table('ttm');
  const db: Record<string, unknown> = { stockCompany, stockYear, stockTtm };
  db.$transaction = vi.fn(async (fn: unknown) => {
    if (typeof fn !== 'function') throw new Error('expected an interactive transaction');
    return fn(db);
  });
  return { db: db as never, state, stockCompany };
};

describe('refreshStockData', () => {
  it('reads the FCA of the year, the DFP files of this year and the five before (a file has two fiscal years) and the COTAHIST of last month, and replaces both tables', async () => {
    const { db, state } = fakeDb([{ ticker: 'OLD3', updatedAt: new Date('2026-11-01') }]);
    const { fetch, calls } = fakeFetch({ missing: ['dfp_cia_aberta_2026'] });
    const r = await refreshStockData({ fetch, db, today: () => '2026-12-08' });
    expect(r).toMatchObject({ ok: true, companies: 1, years: 6, warnings: [] });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.stringContaining('FCA/DADOS/fca_cia_aberta_2026.zip'),
        expect.stringContaining('DFP/DADOS/dfp_cia_aberta_2026.zip'),
        expect.stringContaining('DFP/DADOS/dfp_cia_aberta_2025.zip'),
        expect.stringContaining('DFP/DADOS/dfp_cia_aberta_2024.zip'),
        expect.stringContaining('DFP/DADOS/dfp_cia_aberta_2023.zip'),
        expect.stringContaining('DFP/DADOS/dfp_cia_aberta_2022.zip'),
        expect.stringContaining('DFP/DADOS/dfp_cia_aberta_2021.zip'),
        expect.stringContaining('COTAHIST_M112026.ZIP'),
        expect.stringContaining('ITR/DADOS/itr_cia_aberta_2026.zip'),
      ]),
    );
    expect(state.companies).toEqual([
      expect.objectContaining({ ticker: 'TEST3', cnpj: A, shareClass: 'ON', segment: 'Novo Mercado', listingStart: new Date('2010-01-04T00:00:00Z'), liquidityMonth: '2026-11', avgDailyLiquidity: 12_000_000 }),
    ]);
    // Each fiscal year from the newest file that has it (2020 only as the previous year of the 2021 file).
    expect(state.years.map((y) => [y.year, y.netIncome])).toEqual([
      [2020, 100],
      [2021, 101],
      [2022, 102],
      [2023, 103],
      [2024, 104],
      [2025, 105],
    ]);
    // The ITR of the year before only matters while this year's does not exist (its quarters are older than the DFP).
    expect(calls.some((u) => u.includes('itr_cia_aberta_2025'))).toBe(false);
    // L21b: twelve months up to September 2026 = 2025 (105) − Jan–Sep 2025 (80) + Jan–Sep 2026 (90).
    expect(state.ttm).toEqual([expect.objectContaining({ cnpj: A, periodEnd: new Date('2026-09-30T00:00:00Z'), netIncome: 115 })]);
  });

  it('keeps the book value of a share, from the shares in circulation of the same quarter (Graham e Gordon 04)', async () => {
    const { db, state } = fakeDb();
    const { fetch } = fakeFetch({ missing: ['dfp_cia_aberta_2026'] });
    await refreshStockData({ fetch, db, today: () => '2026-12-08' });
    // R$ 9.200 mil of equity less R$ 1.200 mil of the minorities, over 1.000.000 shares (the 50.000 in treasury are out).
    expect(state.ttm[0]).toMatchObject({ controllersIncome: 115, bookPerShare: 8 });
    expect(state.ttm[0]).not.toHaveProperty('controllersEquity');
    expect(state.years.at(-1)).toMatchObject({ year: 2025, controllersIncome: 105 });
    expect(state.years.at(-1)).not.toHaveProperty('controllersEquity');
  });

  it('in the first months of the year, without the ITR of the year yet, reads the one of the year before', async () => {
    const { db } = fakeDb();
    const { fetch, calls } = fakeFetch({ missing: ['dfp_cia_aberta_2027', 'itr_cia_aberta_2027'] });
    await refreshStockData({ fetch, db, today: () => '2027-02-10' });
    expect(calls).toEqual(expect.arrayContaining([expect.stringContaining('itr_cia_aberta_2027.zip'), expect.stringContaining('itr_cia_aberta_2026.zip')]));
  });

  it('takes the liquidity already read by the FII job instead of downloading the COTAHIST again', async () => {
    const { db, state } = fakeDb();
    const { fetch, calls } = fakeFetch({ missing: ['dfp_cia_aberta_2026'] });
    await refreshStockData({ fetch, db, today: () => '2026-12-08', liquidity: { month: '2026-11', tradingDays: 2, stocks: new Map([['TEST3', 30_000_000]]) } });
    expect(calls.some((u) => u.includes('COTAHIST'))).toBe(false);
    expect(state.companies[0]).toMatchObject({ avgDailyLiquidity: 15_000_000 });
  });

  it('the FCA failing keeps the tables as they were; an old DFP failing only warns', async () => {
    const before = [{ ticker: 'OLD3', updatedAt: new Date('2026-11-01') }];
    const { db, state, stockCompany } = fakeDb(before);
    const failed = await refreshStockData({ fetch: fakeFetch({ fail: ['FCA'] }).fetch, db, today: () => '2026-12-08' });
    expect(failed.ok).toBe(false);
    expect(stockCompany.deleteMany).not.toHaveBeenCalled();
    expect(state.companies).toEqual(before);
    const partial = await refreshStockData({ fetch: fakeFetch({ missing: ['dfp_cia_aberta_2026'], fail: ['dfp_cia_aberta_2021'] }).fetch, db, today: () => '2026-12-08' });
    expect(partial).toMatchObject({ ok: true, years: 5 });
    expect(partial.warnings).toHaveLength(1);
  });

  it('writes in pieces of at most 500 rows inside one transaction', async () => {
    const { db, stockCompany } = fakeDb();
    await refreshStockData({ fetch: fakeFetch({ missing: ['dfp_cia_aberta_2026'] }).fetch, db, today: () => '2026-12-08' });
    for (const [arg] of stockCompany.createMany.mock.calls as unknown as Array<[{ data: unknown[] }]>) expect(arg.data.length).toBeLessThanOrEqual(500);
  });
});

describe('startStockData', () => {
  const NOW = Date.parse('2026-12-08T12:00:00Z');
  const ok = () => vi.fn().mockResolvedValue({ ok: true, companies: 0, years: 0, warnings: [] });

  it('runs on its own day of the week (never right after the sectors and the FIIs, to keep the memory low)', async () => {
    const schedule = vi.fn();
    const weekly = ok();
    const filled = fakeDb([{ ticker: 'TEST3', updatedAt: new Date(NOW) }]);
    filled.state.ttm.push({ cnpj: A, bookPerShare: 8, updatedAt: new Date(NOW) }); // fresh: nothing to load at boot
    await startStockData({ schedule, refresh: weekly, db: filled.db, now: () => NOW });
    expect(STOCK_DATA_CRON).toBe('30 6 * * 3'); // Wednesdays at 06:30 UTC; the FIIs ride on Mondays
    expect(schedule).toHaveBeenCalledWith(STOCK_DATA_CRON, expect.any(Function));
    await (schedule.mock.calls[0]![1] as () => Promise<void>)();
    expect(weekly).toHaveBeenCalledTimes(1);
  });

  it('fills the tables at boot when empty or older than eight days', async () => {
    const empty = ok();
    await startStockData({ refresh: empty, db: fakeDb().db, now: () => NOW });
    expect(empty).toHaveBeenCalledTimes(1);
    const fresh = ok();
    const withTtm = fakeDb([{ ticker: 'TEST3', updatedAt: new Date(NOW - 2 * 86_400_000) }]);
    withTtm.state.ttm.push({ cnpj: A, bookPerShare: 8, updatedAt: new Date(NOW - 2 * 86_400_000) });
    await startStockData({ refresh: fresh, db: withTtm.db, now: () => NOW });
    expect(fresh).not.toHaveBeenCalled();
  });

  it('also fills them when no company has its book value yet (Graham e Gordon 04), as right after the deploy that adds it', async () => {
    const refresh = ok();
    const old = fakeDb([{ ticker: 'TEST3', updatedAt: new Date(NOW - 2 * 86_400_000) }]);
    old.state.ttm.push({ cnpj: A, updatedAt: new Date(NOW - 2 * 86_400_000) });
    await startStockData({ refresh, db: old.db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('also fills them when the twelve months (L21b) are still empty, as right after the deploy that adds them', async () => {
    const noTtm = ok();
    const { db, state } = fakeDb([{ ticker: 'TEST3', updatedAt: new Date(NOW - 2 * 86_400_000) }]);
    expect(state.ttm).toEqual([]);
    await startStockData({ refresh: noTtm, db, now: () => NOW });
    expect(noTtm).toHaveBeenCalledTimes(1);
  });
});

describe('loadStockRuleData', () => {
  it('the company of each ticker, its years (numbers) and the latest quote', async () => {
    const { db, state } = fakeDb([
      { ticker: 'TEST3', cnpj: A, shareClass: 'ON', segment: 'Novo Mercado', listingStart: new Date('2010-01-04T00:00:00Z'), fcaRef: new Date('2026-01-01T00:00:00Z'), liquidityMonth: '2026-11', avgDailyLiquidity: '12000000.00', unitOn: null, unitPn: null },
    ]);
    state.years.push({ cnpj: A, year: 2025, revenue: '1000.00', ebit: '200.00', netIncome: '150.00', equity: '1200.00', loans: null, cash: null, dividends: '-50.00', epsOn: '1.50000000', epsPn: null, controllersIncome: '140.00' });
    state.ttm.push({ cnpj: A, periodEnd: new Date('2026-09-30T00:00:00Z'), revenue: '1100.00', ebit: null, netIncome: '160.00', equity: '1300.00', loans: null, cash: null, epsOn: '1.6000000000', epsPn: null, controllersIncome: '145.00', bookPerShare: '7.00000000' });
    const quotes = { findFirst: vi.fn(async () => ({ close: '18.000000', date: new Date('2026-12-04T00:00:00Z') })) };
    const data = await loadStockRuleData(['TEST3', 'NONE3'], { ...(db as object), assetQuote: quotes } as never);
    expect(data.get('TEST3')).toEqual({
      kind: 'stock',
      company: { ticker: 'TEST3', cnpj: A, shareClass: 'ON', segment: 'Novo Mercado', listingStart: '2010-01-04', fcaRef: '2026-01-01', liquidityMonth: '2026-11', avgDailyLiquidity: 12_000_000, unitOn: null, unitPn: null },
      years: [{ cnpj: A, year: 2025, revenue: 1000, ebit: 200, netIncome: 150, equity: 1200, loans: null, cash: null, dividends: -50, epsOn: 1.5, epsPn: null, controllersIncome: 140 }],
      ttm: { cnpj: A, periodEnd: '2026-09-30', revenue: 1100, ebit: null, netIncome: 160, equity: 1300, loans: null, cash: null, epsOn: 1.6, epsPn: null, controllersIncome: 145, bookPerShare: 7 },
      quote: { close: 18, date: '2026-12-04' },
    });
    expect(data.get('NONE3')).toMatchObject({ kind: 'stock', company: null, years: [], ttm: null });
  });
});
