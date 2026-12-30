import { describe, expect, it, vi } from 'vitest';

import { buildZip } from '../../shared/xlsx/__fixtures__/build-xlsx.js';
import { openZip } from '../../shared/xlsx/zip.js';
import { FII_DATA_CRON, loadRuleData, refreshFiiData, startFiiData } from './fii-data.loader.js';
import { refreshSectorSuggestions } from './sector-suggestions.loader.js';

// Carteira L19: the numbers of the FIIs downloaded from the CVM (informe mensal of two years, informe trimestral) and
// the B3 (COTAHIST of the last month), kept in fii_funds and fii_monthly. Invented funds only.

const GERAL_HEAD =
  'Tipo_Fundo_Classe;CNPJ_Fundo_Classe;Data_Referencia;Versao;Data_Entrega;Nome_Fundo_Classe;Data_Funcionamento;Publico_Alvo;Codigo_ISIN;Quantidade_Cotas_Emitidas;Fundo_Exclusivo;Cotistas_Vinculo_Familiar;Mandato;Segmento_Atuacao;Tipo_Gestao;Prazo_Duracao;Data_Prazo_Duracao;Encerramento_Exercicio_Social;Mercado_Negociacao_Bolsa';
const COMP_HEAD =
  'CNPJ_Fundo_Classe;Data_Referencia;Versao;Total_Numero_Cotistas;Patrimonio_Liquido;Valor_Patrimonial_Cotas;Percentual_Rentabilidade_Patrimonial_Mes;Percentual_Dividend_Yield_Mes;Percentual_Despesas_Taxa_Administracao';
const ATIVO_HEAD = 'CNPJ_Fundo_Classe;Data_Referencia;Versao;Total_Investido;Direitos_Bens_Imoveis;CRI';
const IMOVEL_HEAD = 'CNPJ_Fundo_Classe;Data_Referencia;Versao;Classe;Nome_Imovel;Percentual_Receitas_FII;Area;Percentual_Vacancia';
const A = '11.111.111/0001-11';

const mensalZip = (year: number) =>
  buildZip([
    { name: `inf_mensal_fii_geral_${year}.csv`, data: Buffer.from([GERAL_HEAD, `Classe;${A};${year}-10-01;1;x;FUNDO;2015-01-01;GERAL;BRTESTCTF000;1;N;N;;Logística;Ativa;Indeterminado;;31/12;S`].join('\n'), 'latin1') },
    { name: `inf_mensal_fii_complemento_${year}.csv`, data: Buffer.from([COMP_HEAD, `${A};${year}-10-01;1;12000;1300000000;100;0.01;0.008;0.0007`].join('\n'), 'latin1') },
    { name: `inf_mensal_fii_ativo_passivo_${year}.csv`, data: Buffer.from([ATIVO_HEAD, `${A};${year}-10-01;1;0;100;0`].join('\n'), 'latin1') },
  ]);
const trimestralZip = (year: number) =>
  buildZip([
    { name: `inf_trimestral_fii_imovel_${year}.csv`, data: Buffer.from([IMOVEL_HEAD, ...['Galpão;0.4;4000;0.05', 'Torre;0.04;1000;1', 'Loja;0.35;5000;0'].map((p) => `${A};${year}-09-30;1;Imóveis para renda acabados;${p}`)].join('\n'), 'latin1') },
    {
      name: `inf_trimestral_fii_ativo_${year}.csv`,
      data: Buffer.from(['CNPJ_Fundo_Classe;Data_Referencia;Versao;Tipo;Valor', `${A};${year}-09-30;1;CRI/CRA;350`, `${A};${year}-09-30;1;FII;650`].join('\n'), 'latin1'),
    },
  ]);
function cotahistZip(month: string): Buffer {
  const line = Array(245).fill(' ');
  const put = (from: number, text: string) => text.split('').forEach((c, i) => (line[from - 1 + i] = c));
  put(1, '01');
  put(3, `${month.replace('-', '')}03`);
  put(11, '12');
  put(13, 'TEST11'.padEnd(12));
  put(25, '010');
  put(171, String(200_000_000).padStart(18, '0'));
  put(231, 'BRTESTCTF000');
  return buildZip([{ name: `COTAHIST_M${month.slice(5)}${month.slice(0, 4)}.TXT`, data: Buffer.from(line.join(''), 'latin1') }]);
}

const fakeFetch = (opts: { missing?: string[]; fail?: string[] } = {}) => {
  const calls: string[] = [];
  const body = (b: Buffer) => ({ ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  const fetch = vi.fn(async (url: string) => {
    calls.push(url);
    if (opts.fail?.some((f) => url.includes(f))) throw new Error('network');
    if (opts.missing?.some((m) => url.includes(m))) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    const mensal = /inf_mensal_fii_(\d{4})\.zip/.exec(url);
    if (mensal) return body(mensalZip(Number(mensal[1])));
    const trimestral = /inf_trimestral_fii_(\d{4})\.zip/.exec(url);
    if (trimestral) return body(trimestralZip(Number(trimestral[1])));
    const cotahist = /COTAHIST_M(\d{2})(\d{4})\.ZIP/.exec(url);
    if (cotahist) return body(cotahistZip(`${cotahist[2]}-${cotahist[1]}`));
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
};

/** Stand-ins for fii_funds and fii_monthly: replace-all inside a transaction, count, newest update. */
const fakeDb = (funds: Array<Record<string, unknown>> = []) => {
  const state = { funds: [...funds], months: [] as Array<Record<string, unknown>> };
  const tableOf = (key: 'funds' | 'months') => ({
    deleteMany: vi.fn(async () => {
      state[key] = [];
      return { count: 0 };
    }),
    createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
      state[key].push(...data.map((d) => ({ ...d, updatedAt: new Date('2026-12-07T06:00:00Z') })));
      return { count: data.length };
    }),
    aggregate: vi.fn(async () => ({
      _count: { _all: state[key].length },
      _max: { updatedAt: state[key].length ? new Date(Math.max(...state[key].map((r) => (r.updatedAt as Date).getTime()))) : null },
    })),
    findUnique: vi.fn(async ({ where }: { where: { ticker: string } }) => state.funds.find((f) => f.ticker === where.ticker) ?? null),
    findMany: vi.fn(async ({ where }: { where: { ticker: { in: string[] } } }) => state[key].filter((r) => where.ticker.in.includes(r.ticker as string))),
  });
  const fiiFund = tableOf('funds');
  const fiiMonthly = tableOf('months');
  // Only the interactive form: the rows go in small pieces, one query after the other (the server has little memory).
  const db: Record<string, unknown> = { fiiFund, fiiMonthly };
  db.$transaction = vi.fn(async (fn: unknown) => {
    if (typeof fn !== 'function') throw new Error('expected an interactive transaction');
    return fn(db);
  });
  return { db: db as never, state, fiiFund };
};

describe('refreshFiiData', () => {
  it('reads the informe mensal of this year and the one before, the trimestral and the COTAHIST of last month, and replaces both tables', async () => {
    const { db, state } = fakeDb([{ ticker: 'OLD011', updatedAt: new Date('2026-11-01') }]);
    const { fetch, calls } = fakeFetch();
    const result = await refreshFiiData({ fetch, db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, funds: 1, months: 2, warnings: [] });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.stringContaining('INF_MENSAL/DADOS/inf_mensal_fii_2026.zip'),
        expect.stringContaining('INF_MENSAL/DADOS/inf_mensal_fii_2025.zip'),
        expect.stringContaining('INF_TRIMESTRAL/DADOS/inf_trimestral_fii_2026.zip'),
        expect.stringContaining('COTAHIST_M112026.ZIP'),
      ]),
    );
    expect(state.funds).toEqual([
      expect.objectContaining({ ticker: 'TEST11', isin: 'BRTESTCTF000', startDate: new Date('2015-01-01T00:00:00Z'), quarterEnd: new Date('2026-09-30T00:00:00Z'), topPropertyRevenuePct: 40, liquidityMonth: '2026-11', avgDailyLiquidity: 2_000_000, assetQuarterEnd: new Date('2026-09-30T00:00:00Z'), topAssetPct: 65, vacancyQuarterEnd: new Date('2026-09-30T00:00:00Z'), vacancyPct: 12, vacancyMissing: null, vacancyEmptyCount: 1, vacancyEmptyPoints: 10 }),
    ]);
    expect(state.months.map((m) => [m.ticker, m.month, m.netWorth, m.holders, m.adminFee])).toEqual([
      ['TEST11', '2025-10', 1_300_000_000, 12000, 0.0007],
      ['TEST11', '2026-10', 1_300_000_000, 12000, 0.0007],
    ]);
  });

  it('writes in pieces of at most 500 rows, one after the other, inside one transaction', async () => {
    const { db, fiiFund } = fakeDb();
    await refreshFiiData({ fetch: fakeFetch().fetch, db, today: () => '2026-12-07' });
    expect((db as unknown as { $transaction: { mock: { calls: unknown[] } } }).$transaction.mock.calls).toHaveLength(1);
    for (const [arg] of fiiFund.createMany.mock.calls as unknown as Array<[{ data: unknown[] }]>) expect(arg.data.length).toBeLessThanOrEqual(500);
  });

  it('uses the informe mensal already downloaded by the sector job, without fetching it again', async () => {
    const { db } = fakeDb();
    const { fetch, calls } = fakeFetch();
    await refreshFiiData({ fetch, db, today: () => '2026-12-07', mensal: { year: 2026, zip: openZip(mensalZip(2026), { maxUncompressedBytes: 1e6, maxEntries: 10 }) } });
    expect(calls.filter((u) => u.includes('inf_mensal_fii_2026'))).toEqual([]);
    expect(calls.filter((u) => u.includes('inf_mensal_fii_2025'))).toHaveLength(1);
  });

  it('in January, before the files of the new year, reads the two years before and the COTAHIST of December', async () => {
    const { db } = fakeDb();
    const { fetch, calls } = fakeFetch({ missing: ['inf_mensal_fii_2027', 'inf_trimestral_fii_2027'] });
    expect((await refreshFiiData({ fetch, db, today: () => '2027-01-05' })).ok).toBe(true);
    expect(calls).toEqual(expect.arrayContaining([expect.stringContaining('inf_mensal_fii_2026.zip'), expect.stringContaining('inf_mensal_fii_2025.zip'), expect.stringContaining('inf_trimestral_fii_2026.zip'), expect.stringContaining('COTAHIST_M122026.ZIP')]));
  });

  it('the trimestral or the B3 failing leaves those numbers empty (pending), with a warning', async () => {
    const { db, state } = fakeDb();
    const result = await refreshFiiData({ fetch: fakeFetch({ fail: ['INF_TRIMESTRAL', 'COTAHIST'] }).fetch, db, today: () => '2026-12-07' });
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(2);
    expect(state.funds[0]).toMatchObject({ quarterEnd: null, topPropertyRevenuePct: null, liquidityMonth: null, avgDailyLiquidity: null });
  });

  it('reads the trimestral of the year before too, for the vacancy; without it the rest stands', async () => {
    const { db } = fakeDb();
    const { fetch, calls } = fakeFetch();
    await refreshFiiData({ fetch, db, today: () => '2026-12-07' });
    expect(calls.filter((u) => u.includes('inf_trimestral_fii_2025'))).toHaveLength(1);

    const later = fakeDb();
    const result = await refreshFiiData({ fetch: fakeFetch({ fail: ['inf_trimestral_fii_2025'] }).fetch, db: later.db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, warnings: [expect.stringContaining('2025')] });
    expect(later.state.funds[0]).toMatchObject({ topPropertyRevenuePct: 40, vacancyPct: 12 });
  });

  it('the informe mensal failing keeps the tables as they were and never throws', async () => {
    const before = [{ ticker: 'OLD011', updatedAt: new Date('2026-11-01') }];
    const { db, state, fiiFund } = fakeDb(before);
    const result = await refreshFiiData({ fetch: fakeFetch({ fail: ['INF_MENSAL'] }).fetch, db, today: () => '2026-12-07' });
    expect(result.ok).toBe(false);
    expect(fiiFund.deleteMany).not.toHaveBeenCalled();
    expect(state.funds).toEqual(before);
  });
});

describe('the sector job hands its informe mensal over (one download a week)', () => {
  it('refreshSectorSuggestions calls onInformeMensal with the zip it read', async () => {
    const onInformeMensal = vi.fn(async () => undefined);
    const { fetch } = fakeFetch();
    await refreshSectorSuggestions({ fetch, db: { sectorSuggestion: { deleteMany: vi.fn(), createMany: vi.fn() }, $transaction: vi.fn() } as never, today: () => '2026-12-07', onInformeMensal });
    expect(onInformeMensal).toHaveBeenCalledWith(2026, expect.objectContaining({ read: expect.any(Function) }));
  });
});

describe('startFiiData', () => {
  const NOW = Date.parse('2026-12-07T12:00:00Z');
  const ok = () => vi.fn().mockResolvedValue({ ok: true, funds: 0, months: 0, warnings: [] });

  it('checks every day and refreshes when the table is empty or older than eight days (the sector job keeps it fresh)', async () => {
    const schedule = vi.fn();
    const refresh = ok();
    await startFiiData({ schedule, refresh, db: fakeDb().db, now: () => NOW });
    expect(schedule).toHaveBeenCalledWith(FII_DATA_CRON, expect.any(Function));
    expect(refresh).toHaveBeenCalledTimes(1);

    const fresh = ok();
    await startFiiData({ schedule: vi.fn(), refresh: fresh, db: fakeDb([{ ticker: 'TEST11', updatedAt: new Date(NOW - 3 * 86_400_000) }]).db, now: () => NOW });
    expect(fresh).not.toHaveBeenCalled();
    const old = ok();
    await startFiiData({ schedule: vi.fn(), refresh: old, db: fakeDb([{ ticker: 'TEST11', updatedAt: new Date(NOW - 9 * 86_400_000) }]).db, now: () => NOW });
    expect(old).toHaveBeenCalledTimes(1);
  });
});

describe('loadRuleData', () => {
  it('the fund, its months (numbers, not decimals) and the latest quote of the ticker', async () => {
    const { db, state } = fakeDb([{ ticker: 'TEST11', cnpj: A, isin: 'BRTESTCTF000', startDate: new Date('2015-01-01T00:00:00Z'), quarterEnd: null, topPropertyRevenuePct: null, liquidityMonth: '2026-11', avgDailyLiquidity: '2000000.00', assetQuarterEnd: new Date('2026-09-30T00:00:00Z'), topAssetPct: '25.0000', vacancyQuarterEnd: new Date('2026-09-30T00:00:00Z'), vacancyPct: '7.5000', vacancyMissing: null, vacancyEmptyCount: 1, vacancyEmptyPoints: '2.5000' }]);
    state.months.push({ ticker: 'TEST11', month: '2026-10', netWorth: '1300000000.00', holders: 12000, navPerShare: '100.00000000', dividendYield: '0.0080000000', equityReturn: null, adminFee: '0.0008000000' });
    const quotes = { findFirst: vi.fn(async () => ({ close: '95.000000', date: new Date('2026-12-04T00:00:00Z') })) };
    const data = await loadRuleData(['TEST11', 'NONE11'], { ...(db as object), assetQuote: quotes, treasuryRealRate: { findFirst: vi.fn(async () => ({ date: new Date('2026-12-04T00:00:00Z'), ratePct: '6.2500' })) } } as never);
    expect(data.get('TEST11')).toEqual({
      fund: { ticker: 'TEST11', cnpj: A, isin: 'BRTESTCTF000', startDate: '2015-01-01', quarterEnd: null, topPropertyRevenuePct: null, liquidityMonth: '2026-11', avgDailyLiquidity: 2_000_000, assetQuarterEnd: '2026-09-30', topAssetPct: 25, vacancy: { quarterEnd: '2026-09-30', pct: 7.5, missing: null, emptyCount: 1, emptyPoints: 2.5 } },
      months: [{ ticker: 'TEST11', month: '2026-10', netWorth: 1_300_000_000, holders: 12000, navPerShare: 100, dividendYield: 0.008, equityReturn: null, adminFee: 0.0008 }],
      quote: { close: 95, date: '2026-12-04' },
      realRate: { date: '2026-12-04', ratePct: 6.25 },
    });
    expect(data.get('NONE11')).toEqual({ fund: null, months: [], quote: { close: 95, date: '2026-12-04' }, realRate: { date: '2026-12-04', ratePct: 6.25 } });
  });
});
