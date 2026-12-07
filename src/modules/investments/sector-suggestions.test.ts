import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { buildXlsx, buildZip } from '../../shared/xlsx/__fixtures__/build-xlsx.js';
import { readWorkbookSheets } from '../../shared/xlsx/workbook.js';
import { fiiSuggestionsFromCvm, stockSuggestionsFromB3, suggestSector } from './sector-suggestions.js';
import {
  lookupSectorSuggestion,
  refreshSectorSuggestions,
  startSectorSuggestions,
  SECTOR_SUGGESTIONS_CRON,
} from './sector-suggestions.loader.js';

// Carteira L17b: the sector suggested from public data (FIIs: informe mensal of the CVM; stocks: sector classification
// of the B3). The suggestion is shown and the user confirms: nothing is written without them. Invented funds and codes.

const GERAL_HEAD =
  'Tipo_Fundo_Classe;CNPJ_Fundo_Classe;Data_Referencia;Versao;Data_Entrega;Nome_Fundo_Classe;Data_Funcionamento;Publico_Alvo;Codigo_ISIN;Quantidade_Cotas_Emitidas;Fundo_Exclusivo;Cotistas_Vinculo_Familiar;Mandato;Segmento_Atuacao;Tipo_Gestao;Prazo_Duracao;Data_Prazo_Duracao;Encerramento_Exercicio_Social;Mercado_Negociacao_Bolsa';
const geral = (cnpj: string, month: string, isin: string, segment: string, bolsa = 'S') =>
  `Classe;${cnpj};${month};1;2026-11-20;FUNDO EXEMPLO;2020-01-01;INVESTIDORES EM GERAL;${isin};1000;N;N;;${segment};Definida;Indeterminado;;31/12;${bolsa}`;
const ATIVO_HEAD =
  'CNPJ_Fundo_Classe;Data_Referencia;Versao;Total_Investido;Direitos_Bens_Imoveis;Imoveis_Renda_Acabados;FII;Acoes_Sociedades_Atividades_FII;Cotas_Sociedades_Atividades_FII;CRI;CRI_CRA;LCI;LCI_LCA;LIG;Letras_Hipotecarias';
// paper = CRI..Letras_Hipotecarias; brick = Direitos_Bens_Imoveis (a subtotal: Imoveis_Renda_Acabados is inside it) + shares of property companies; fof = FII.
const ativo = (cnpj: string, month: string, v: { brick?: number; fof?: number; spe?: number; cri?: number; lci?: number }) =>
  `${cnpj};${month};1;0;${v.brick ?? ''};${v.brick ?? ''};${v.fof ?? ''};${v.spe ?? ''};;${v.cri ?? ''};;${v.lci ?? ''};;;`;

const GERAL = [
  GERAL_HEAD,
  geral('11.111.111/0001-01', '2026-10-01', 'BRTSTACTF001', 'Outros'),
  geral('22.222.222/0001-02', '2026-09-01', 'BRTSTBCTF002', 'Shoppings'),
  geral('22.222.222/0001-02', '2026-10-01', 'BRTSTBCTF002', 'Logística'),
  geral('33.333.333/0001-03', '2026-10-01', 'BRTSTCCTF003', 'Escritórios'),
  geral('44.444.444/0001-04', '2026-10-01', 'BRTSTDCTF004', 'Multicategoria'),
  geral('55.555.555/0001-05', '2026-10-01', 'BRTSTECTF005', 'Multicategoria'),
  geral('66.666.666/0001-06', '2026-10-01', 'BRTSTFCTF006', 'Outros'),
  geral('77.777.777/0001-07', '2026-10-01', 'BRTSTGCTF007', 'Logística', 'N'),
  geral('88.888.888/0001-08', '2026-10-01', '', 'Logística'),
].join('\n');
const ATIVO = [
  ATIVO_HEAD,
  ativo('11.111.111/0001-01', '2026-10-01', { cri: 900, lci: 50, brick: 50 }),
  ativo('22.222.222/0001-02', '2026-09-01', { cri: 1000 }),
  ativo('22.222.222/0001-02', '2026-10-01', { brick: 800, spe: 150, cri: 50 }),
  ativo('33.333.333/0001-03', '2026-10-01', { brick: 1000 }),
  ativo('44.444.444/0001-04', '2026-10-01', { brick: 1000 }),
  ativo('55.555.555/0001-05', '2026-10-01', { brick: 500, cri: 500 }),
  ativo('66.666.666/0001-06', '2026-10-01', { fof: 900, cri: 100 }),
  ativo('77.777.777/0001-07', '2026-10-01', { brick: 1000 }),
  ativo('88.888.888/0001-08', '2026-10-01', { brick: 1000 }),
].join('\n');

const B3_ROWS = [
  [],
  [null, 'SETOR', 'SUBSETOR', 'SEGMENTO', 'EMISSOR'],
  [null, '', '', '', 'NOME DE PREGÃO', 'CÓDIGO', 'SEGMENTO DE NEGOCIAÇÃO'],
  [null, 'Consumo Cíclico', 'Comércio', 'Tecidos', 'LOJA EXEMPLO', 'ABCD', 'Novo Mercado'],
  [null, '', '', '', 'OUTRA LOJA', 'EFGH', 'Novo Mercado'],
  [null, 'Utilidade Pública', 'Energia Elétrica', 'Energia Elétrica', 'ENERGIA EXEMPLO', 'IJKL', 'Nível 1'],
  [null, 'Setor Novo da B3', 'X', 'Y', 'NOVA', 'MNOP', 'Básico'],
];

const b3Grid = async () => (await readWorkbookSheets(buildXlsx({ sheets: [{ name: 'Plan1', rows: B3_ROWS }] })))[0]!.grid;

describe('fiiSuggestionsFromCvm', () => {
  const table = fiiSuggestionsFromCvm(GERAL, ATIVO);

  it('paper funds are Recebíveis; brick funds take their segment; a mix is Híbrido; a fund of funds is Outros', () => {
    expect(table).toEqual({ TSTA11: 'Recebíveis', TSTB11: 'Logística', TSTC11: 'Lajes corporativas', TSTE11: 'Híbrido', TSTF11: 'Outros' });
  });
  it('the latest month of each fund wins', () => {
    expect(table.TSTB11).toBe('Logística');
  });
  it('a brick fund filed as Multicategoria gets no suggestion (its segment is unknown), nor funds off the exchange or with no ISIN', () => {
    expect(table.TSTD11).toBeUndefined();
    expect(table.TSTG11).toBeUndefined();
    expect(Object.keys(table)).toHaveLength(5);
  });
});

describe('stockSuggestionsFromB3', () => {
  it('reads the sector down the sheet, by the 4-letter code, with the names the app lists', async () => {
    expect(stockSuggestionsFromB3(await b3Grid())).toEqual({
      ABCD: 'Consumo cíclico',
      EFGH: 'Consumo cíclico',
      IJKL: 'Utilidade pública',
      MNOP: 'Setor Novo da B3',
    });
  });
});

describe('suggestSector', () => {
  const table = { updatedAt: '2026-12-07', fii: { TSTA11: 'Recebíveis' }, stocks: { ABCD: 'Consumo cíclico' } };
  it('a FII by its ticker (CVM), a stock by its first 4 letters (B3)', () => {
    expect(suggestSector(table, { ticker: 'tsta11', assetClass: 'REAL_ESTATE_FUND' })).toEqual({ sector: 'Recebíveis', source: 'CVM' });
    expect(suggestSector(table, { ticker: 'ABCD4', assetClass: 'STOCK' })).toEqual({ sector: 'Consumo cíclico', source: 'B3' });
  });
  it('nothing for fixed income, for an unknown ticker or without a table', () => {
    expect(suggestSector(table, { ticker: null, assetClass: 'FIXED_INCOME' })).toBeNull();
    expect(suggestSector(table, { ticker: 'ZZZZ11', assetClass: 'REAL_ESTATE_FUND' })).toBeNull();
    expect(suggestSector(null, { ticker: 'TSTA11', assetClass: 'REAL_ESTATE_FUND' })).toBeNull();
  });
});

const fakeFetch = (opts: { cvmMissingYear?: number; failB3?: boolean } = {}) => {
  const cvmZip = buildZip([
    { name: 'inf_mensal_fii_geral_2026.csv', data: Buffer.from(GERAL, 'latin1') },
    { name: 'inf_mensal_fii_ativo_passivo_2026.csv', data: Buffer.from(ATIVO, 'latin1') },
  ]);
  const b3Zip = buildZip([{ name: 'Relatorio_Geral.xlsx', data: buildXlsx({ sheets: [{ name: 'Plan1', rows: B3_ROWS }] }) }]);
  const calls: string[] = [];
  const body = (b: Buffer) => ({ ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  const fetch = vi.fn(async (url: string) => {
    calls.push(url);
    if (url.includes('inf_mensal_fii_')) {
      if (opts.cvmMissingYear && url.includes(String(opts.cvmMissingYear))) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      return body(cvmZip);
    }
    if (opts.failB3) throw new Error('network');
    return body(b3Zip);
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
};

type Row = { code: string; kind: string; sector: string; updatedAt: Date };

/** A stand-in for the sector_suggestions table: replace-all inside a transaction, count, newest update, find one. */
const fakeDb = (rows: Row[] = []) => {
  const state = { rows: [...rows] };
  const table = {
    deleteMany: vi.fn(async () => {
      const count = state.rows.length;
      state.rows = [];
      return { count };
    }),
    createMany: vi.fn(async ({ data }: { data: Array<{ code: string; kind: string; sector: string }> }) => {
      state.rows.push(...data.map((d) => ({ ...d, updatedAt: new Date('2026-12-07T05:00:00Z') })));
      return { count: data.length };
    }),
    aggregate: vi.fn(async () => ({
      _count: { _all: state.rows.length },
      _max: { updatedAt: state.rows.length ? new Date(Math.max(...state.rows.map((r) => r.updatedAt.getTime()))) : null },
    })),
    findUnique: vi.fn(async ({ where }: { where: { kind_code: { kind: string; code: string } } }) =>
      state.rows.find((r) => r.kind === where.kind_code.kind && r.code === where.kind_code.code) ?? null),
  };
  const db = { sectorSuggestion: table, $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)) };
  return { db: db as never, state, table };
};

describe('refreshSectorSuggestions: the table in the database', () => {
  it('downloads both sources and replaces the whole table in one transaction', async () => {
    const { db, state } = fakeDb([{ code: 'OLD011', kind: 'FII', sector: 'Shoppings', updatedAt: new Date('2026-11-01') }]);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch().fetch, db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, fii: 5, stocks: 4 });
    expect(state.rows.map((r) => `${r.kind}:${r.code}:${r.sector}`).sort()).toEqual([
      'FII:TSTA11:Recebíveis',
      'FII:TSTB11:Logística',
      'FII:TSTC11:Lajes corporativas',
      'FII:TSTE11:Híbrido',
      'FII:TSTF11:Outros',
      'STOCK:ABCD:Consumo cíclico',
      'STOCK:EFGH:Consumo cíclico',
      'STOCK:IJKL:Utilidade pública',
      'STOCK:MNOP:Setor Novo da B3',
    ]);
  });

  it('in January, without the file of the year yet, takes the one of the year before', async () => {
    const { db } = fakeDb();
    const { fetch, calls } = fakeFetch({ cvmMissingYear: 2027 });
    expect((await refreshSectorSuggestions({ fetch, db, today: () => '2027-01-05' })).ok).toBe(true);
    expect(calls.filter((u) => u.includes('inf_mensal_fii_'))).toEqual([
      expect.stringContaining('inf_mensal_fii_2027.zip'),
      expect.stringContaining('inf_mensal_fii_2026.zip'),
    ]);
  });

  it('a failing source leaves the table as it was and never throws', async () => {
    const before: Row[] = [{ code: 'OLD011', kind: 'FII', sector: 'Shoppings', updatedAt: new Date('2026-11-01') }];
    const { db, state, table } = fakeDb(before);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch({ failB3: true }).fetch, db, today: () => '2026-12-07' });
    expect(result.ok).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(table.deleteMany).not.toHaveBeenCalled();
    expect(state.rows).toEqual(before);
  });
});

describe('lookupSectorSuggestion', () => {
  it('a FII by its ticker, a stock by its first 4 letters; nothing for fixed income or an unknown ticker', async () => {
    const { db } = fakeDb([
      { code: 'TSTA11', kind: 'FII', sector: 'Recebíveis', updatedAt: new Date() },
      { code: 'ABCD', kind: 'STOCK', sector: 'Consumo cíclico', updatedAt: new Date() },
    ]);
    expect(await lookupSectorSuggestion({ ticker: 'TSTA11', assetClass: 'REAL_ESTATE_FUND' }, db)).toEqual({ sector: 'Recebíveis', source: 'CVM' });
    expect(await lookupSectorSuggestion({ ticker: 'ABCD3', assetClass: 'STOCK' }, db)).toEqual({ sector: 'Consumo cíclico', source: 'B3' });
    expect(await lookupSectorSuggestion({ ticker: 'ZZZZ11', assetClass: 'REAL_ESTATE_FUND' }, db)).toBeNull();
    expect(await lookupSectorSuggestion({ ticker: null, assetClass: 'FIXED_INCOME' }, db)).toBeNull();
  });
});

describe('startSectorSuggestions: the weekly job of the server', () => {
  const NOW = Date.parse('2026-12-07T12:00:00Z');
  const ok = () => vi.fn().mockResolvedValue({ ok: true, fii: 0, stocks: 0, warnings: [] });

  it('schedules the weekly refresh, and refreshes at boot when the table is empty (first time, or emptied)', async () => {
    const { db } = fakeDb();
    const schedule = vi.fn();
    const refresh = ok();
    await startSectorSuggestions({ schedule, refresh, db, now: () => NOW });
    expect(schedule).toHaveBeenCalledWith(SECTOR_SUGGESTIONS_CRON, expect.any(Function));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('a table updated less than a week ago is kept; an older one is refreshed', async () => {
    const fresh = fakeDb([{ code: 'TSTA11', kind: 'FII', sector: 'Recebíveis', updatedAt: new Date(NOW - 2 * 86_400_000) }]);
    const refresh = ok();
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: fresh.db, now: () => NOW });
    expect(refresh).not.toHaveBeenCalled();
    const old = fakeDb([{ code: 'TSTA11', kind: 'FII', sector: 'Recebíveis', updatedAt: new Date(NOW - 9 * 86_400_000) }]);
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: old.db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('add_sector_suggestions migration', () => {
  const dir = new URL('../../../prisma/migrations/', import.meta.url);
  const folders = readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort();
  const folder = folders.find((d) => d.endsWith('_add_sector_suggestions'));

  it('is additive, creates sector_suggestions keyed by kind and code, and runs after the L17 sector column', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(new URL(`${folder}/migration.sql`, dir), 'utf8');
    expect(sql).toMatch(/CREATE TABLE "sector_suggestions"/);
    expect(sql).toMatch(/PRIMARY KEY \("kind", "code"\)/);
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME)\b/i);
    expect(folder! > folders.find((d) => d.endsWith('_add_position_sector'))!).toBe(true);
  });

  it('matches the Prisma model', () => {
    const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');
    expect(schema).toMatch(/model SectorSuggestion \{[\s\S]*@@id\(\[kind, code\]\)[\s\S]*@@map\("sector_suggestions"\)/);
  });
});

describe('the detail of a position carries the suggestion while it has no sector', async () => {
  vi.resetModules();
  const dec = (n: number) => ({ toNumber: () => n });
  const row = (sector: string | null) => ({
    id: '00000000-0000-4000-8000-000000000010',
    householdId: '00000000-0000-4000-8000-0000000000f0',
    accountId: '00000000-0000-4000-8000-000000000001',
    kind: 'STOCK_EXCHANGE',
    assetClass: 'REAL_ESTATE_FUND',
    ticker: 'TSTA11',
    name: 'Fundo Exemplo',
    savingsGoalId: null,
    indexer: null,
    rate: null,
    maturityDate: null,
    anchorAmount: null,
    anchorDate: null,
    closedAt: null,
    sector,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    account: { id: '00000000-0000-4000-8000-000000000001', householdId: '00000000-0000-4000-8000-0000000000f0', type: 'INVESTMENT', isActive: true, balance: dec(0) },
  });
  const findUnique = vi.fn();
  vi.doMock('../../shared/db/prisma.js', () => ({
    prisma: {
      investmentPosition: { update: vi.fn().mockResolvedValue({}), findUnique },
      investmentMovement: { findMany: vi.fn().mockResolvedValue([]) },
      sectorSuggestion: { findUnique: vi.fn(async () => ({ code: 'TSTA11', kind: 'FII', sector: 'Recebíveis' })) },
    },
  }));
  const { updatePosition } = await import('./investments.service.js');

  it('no sector: the suggestion and where it came from; a sector chosen: no suggestion', async () => {
    findUnique.mockResolvedValueOnce(row(null));
    expect((await updatePosition(row(null) as never, { name: 'Fundo Exemplo' })).sectorSuggestion).toEqual({ sector: 'Recebíveis', source: 'CVM' });
    findUnique.mockResolvedValueOnce(row('Shoppings'));
    expect((await updatePosition(row('Shoppings') as never, { name: 'Fundo Exemplo' })).sectorSuggestion).toBeNull();
  });
});
