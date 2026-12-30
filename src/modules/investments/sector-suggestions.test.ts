import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { buildXlsx, buildZip } from '../../shared/xlsx/__fixtures__/build-xlsx.js';
import { readWorkbookSheets } from '../../shared/xlsx/workbook.js';
import { fiiSuggestionsFromCvm, stockSuggestionsFromB3, suggestSector } from './sector-suggestions.js';
import {
  lookupSectorSuggestion,
  sectorSuggestionsStatus,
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

// The live sheet of the B3 (the "Classificação setorial" page builds it on request) has a company the old file lacks.
const B3_LIVE_ROWS = [...B3_ROWS, [null, '', '', '', 'NOVA LISTADA', 'QRST', 'Novo Mercado']];

type FailMode = 'http' | 'throw' | 'garbage';
const fakeFetch = (opts: { cvmMissingYear?: number; cvm?: FailMode; b3Live?: FailMode; b3Backup?: FailMode } = {}) => {
  const cvmZip = buildZip([
    { name: 'inf_mensal_fii_geral_2026.csv', data: Buffer.from(GERAL, 'latin1') },
    { name: 'inf_mensal_fii_ativo_passivo_2026.csv', data: Buffer.from(ATIVO, 'latin1') },
  ]);
  const liveXlsx = buildXlsx({ sheets: [{ name: 'Plan1', rows: B3_LIVE_ROWS }] });
  const backupZip = buildZip([{ name: 'Relatório_Geral_05_09_2025 (português).xlsx', data: buildXlsx({ sheets: [{ name: 'Plan1', rows: B3_ROWS }] }) }]);
  const calls: string[] = [];
  const body = (b: Buffer) => ({ ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  const answer = (mode: FailMode | undefined, good: Buffer) => {
    if (mode === 'throw') throw new Error('network');
    if (mode === 'http') return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
    if (mode === 'garbage') return body(Buffer.from('<html>manutenção</html>'));
    return body(good);
  };
  const fetch = vi.fn(async (url: string) => {
    calls.push(url);
    if (url.includes('inf_mensal_fii_')) {
      if (opts.cvmMissingYear && url.includes(String(opts.cvmMissingYear))) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      return answer(opts.cvm, cvmZip);
    }
    if (url.includes('GetDownloadIndustryClassification')) return answer(opts.b3Live, liveXlsx);
    if (url.includes('ClassifSetorial.zip')) return answer(opts.b3Backup, backupZip);
    throw new Error(`unexpected ${url}`);
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
};

type Row = { code: string; kind: string; sector: string; industry?: string | null; updatedAt: Date };

/** A stand-in for the sector_suggestions table: replace one kind inside a transaction, stats of one kind, find one. */
const fakeDb = (rows: Row[] = [], initialRuns: Array<Record<string, unknown>> = []) => {
  const state = { rows: [...rows] };
  const ofKind = (where?: { kind?: string }) => state.rows.filter((r) => !where?.kind || r.kind === where.kind);
  const table = {
    deleteMany: vi.fn(async ({ where }: { where?: { kind?: string } } = {}) => {
      const gone = ofKind(where);
      state.rows = state.rows.filter((r) => !gone.includes(r));
      return { count: gone.length };
    }),
    createMany: vi.fn(async ({ data }: { data: Array<{ code: string; kind: string; sector: string; industry: string | null }> }) => {
      state.rows.push(...data.map((d) => ({ ...d, updatedAt: new Date('2026-12-07T05:00:00Z') })));
      return { count: data.length };
    }),
    aggregate: vi.fn(async ({ where }: { where?: { kind?: string } } = {}) => {
      const mine = ofKind(where);
      return { _count: { _all: mine.length, industry: mine.filter((r) => r.industry).length }, _max: { updatedAt: mine.length ? new Date(Math.max(...mine.map((r) => r.updatedAt.getTime()))) : null } };
    }),
    findUnique: vi.fn(async ({ where }: { where: { kind_code: { kind: string; code: string } } }) =>
      state.rows.find((r) => r.kind === where.kind_code.kind && r.code === where.kind_code.code) ?? null),
  };
  const runs: Array<Record<string, unknown>> = [...initialRuns];
  const runTable = {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      runs.push({ ...data, ranAt: new Date(Date.parse('2026-12-07T06:00:00Z') + runs.length) });
      return data;
    }),
    findFirst: vi.fn(async ({ where }: { where: { kind: string; ok?: boolean } }) =>
      [...runs].reverse().find((r) => r.kind === where.kind && (where.ok === undefined || r.ok === where.ok)) ?? null),
  };
  const db = { sectorSuggestion: table, sectorSuggestionRun: runTable, $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)) };
  return { db: db as never, state, table, runs };
};

const OLD: Row[] = [
  { code: 'OLD011', kind: 'FII', sector: 'Shoppings', updatedAt: new Date('2026-11-01') },
  { code: 'OLDS', kind: 'STOCK', sector: 'Financeiro', updatedAt: new Date('2026-11-01') },
];
const kinds = (rows: Row[], kind: string) => rows.filter((r) => r.kind === kind).map((r) => `${r.code}:${r.sector}`).sort();

describe('refreshSectorSuggestions: a trusted source, a backup one, and each kind on its own', () => {
  it('stocks come from the live sheet of the B3; the backup file is not even asked for', async () => {
    const { db, state } = fakeDb(OLD);
    const { fetch, calls } = fakeFetch();
    const result = await refreshSectorSuggestions({ fetch, db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, fii: 5, stocks: 5, sources: { fii: 'CVM 2026', stocks: 'B3 (ao vivo)' } });
    expect(kinds(state.rows, 'FII')).toEqual(['TSTA11:Recebíveis', 'TSTB11:Logística', 'TSTC11:Lajes corporativas', 'TSTE11:Híbrido', 'TSTF11:Outros']);
    expect(kinds(state.rows, 'STOCK')).toEqual(['ABCD:Consumo cíclico', 'EFGH:Consumo cíclico', 'IJKL:Utilidade pública', 'MNOP:Setor Novo da B3', 'QRST:Setor Novo da B3']);
    expect(calls.some((u) => u.includes('ClassifSetorial.zip'))).toBe(false);
    // Graham e Gordon 01: the segment goes along; a FII has none.
    expect(state.rows.find((r) => r.code === 'IJKL')!.industry).toBe('Energia Elétrica');
    expect(state.rows.find((r) => r.code === 'TSTA11')!.industry).toBeNull();
  });

  it.each(['http', 'throw', 'garbage'] as const)('the live sheet failing (%s) falls back to the backup file, and says so', async (mode) => {
    const { db, state } = fakeDb(OLD);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch({ b3Live: mode }).fetch, db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, stocks: 4, sources: { stocks: 'B3 (arquivo de reserva)' } });
    expect(result.warnings.some((w) => /ao vivo/.test(w))).toBe(true);
    expect(kinds(state.rows, 'STOCK')).not.toContain('QRST:Setor Novo da B3');
  });

  it('the CVM failing still updates the stocks, and keeps the FIIs it had', async () => {
    const { db, state } = fakeDb(OLD);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch({ cvm: 'http' }).fetch, db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, fii: 0, stocks: 5, sources: { fii: null, stocks: 'B3 (ao vivo)' } });
    expect(kinds(state.rows, 'FII')).toEqual(['OLD011:Shoppings']);
  });

  it('both B3 sources failing still updates the FIIs, and keeps the stocks it had', async () => {
    const { db, state } = fakeDb(OLD);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch({ b3Live: 'throw', b3Backup: 'http' }).fetch, db, today: () => '2026-12-07' });
    expect(result).toMatchObject({ ok: true, fii: 5, stocks: 0, sources: { fii: 'CVM 2026', stocks: null } });
    expect(kinds(state.rows, 'STOCK')).toEqual(['OLDS:Financeiro']);
  });

  it('everything failing leaves the table as it was and never throws', async () => {
    const { db, state, table } = fakeDb(OLD);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch({ cvm: 'throw', b3Live: 'http', b3Backup: 'garbage' }).fetch, db, today: () => '2026-12-07' });
    expect(result.ok).toBe(false);
    expect(result.warnings.length).toBeGreaterThanOrEqual(3);
    expect(table.deleteMany).not.toHaveBeenCalled();
    expect(state.rows).toEqual(OLD);
  });

  it('in January, without the file of the year yet, takes the one of the year before', async () => {
    const { db } = fakeDb();
    const { fetch, calls } = fakeFetch({ cvmMissingYear: 2027 });
    const result = await refreshSectorSuggestions({ fetch, db, today: () => '2027-01-05' });
    expect(result.sources.fii).toBe('CVM 2026');
    expect(calls.filter((u) => u.includes('inf_mensal_fii_'))).toEqual([
      expect.stringContaining('inf_mensal_fii_2027.zip'),
      expect.stringContaining('inf_mensal_fii_2026.zip'),
    ]);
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

describe('startSectorSuggestions: a daily check that downloads only what is stale', () => {
  const NOW = Date.parse('2026-12-07T12:00:00Z');
  const DAY = 86_400_000;
  const ok = () => vi.fn().mockResolvedValue({ ok: true, fii: 0, stocks: 0, sources: { fii: null, stocks: null }, warnings: [] });
  const run = (kind: string, source: string, dataDate: string, fallback = false) => ({
    kind, ok: true, source, fallback, official: kind === 'FII', rows: 1, dataDate: new Date(`${dataDate}T00:00:00Z`), warnings: '', ranAt: new Date(NOW - DAY),
  });
  /** Rows of each kind aged as asked, each with the run that wrote it (unless `noRuns`). */
  const both = (ageDays: { fii?: number; stock?: number }, noRuns: Array<'FII' | 'STOCK'> = []) =>
    fakeDb(
      [
        ...(ageDays.fii === undefined ? [] : [{ code: 'TSTA11', kind: 'FII', sector: 'Recebíveis', updatedAt: new Date(NOW - ageDays.fii * DAY) }]),
        ...(ageDays.stock === undefined ? [] : [{ code: 'ABCD', kind: 'STOCK', sector: 'Financeiro', industry: 'Bancos', updatedAt: new Date(NOW - ageDays.stock * DAY) }]),
      ],
      [
        ...(ageDays.fii === undefined || noRuns.includes('FII') ? [] : [run('FII', 'CVM 2026', '2026-11-01')]),
        ...(ageDays.stock === undefined || noRuns.includes('STOCK') ? [] : [run('STOCK', 'B3 (ao vivo)', '2026-12-07')]),
      ],
    );

  it('checks every day; at boot an empty table (first time, or emptied) is filled at once', async () => {
    const schedule = vi.fn();
    const refresh = ok();
    await startSectorSuggestions({ schedule, refresh, db: both({}).db, now: () => NOW });
    expect(SECTOR_SUGGESTIONS_CRON).toBe('0 6 * * *');
    expect(schedule).toHaveBeenCalledWith(SECTOR_SUGGESTIONS_CRON, expect.any(Function));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('one kind missing or older than a week is enough to download again; both fresh, nothing is downloaded', async () => {
    const refresh = ok();
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: both({ fii: 2, stock: 3 }).db, now: () => NOW });
    expect(refresh).not.toHaveBeenCalled();
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: both({ fii: 2 }).db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: both({ fii: 2, stock: 9 }).db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('stocks written before the segment was kept are downloaded again, once', async () => {
    const refresh = ok();
    const fresh = both({ fii: 1, stock: 1 });
    fresh.state.rows.forEach((r) => (r.industry = null));
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: fresh.db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('the daily task downloads only when stale, so a failed day is tried again the next one', async () => {
    const schedule = vi.fn();
    const refresh = ok();
    const fresh = both({ fii: 1, stock: 1 });
    await startSectorSuggestions({ schedule, refresh, db: fresh.db, now: () => NOW });
    const task = schedule.mock.calls[0]![1] as () => Promise<void>;
    await task();
    expect(refresh).not.toHaveBeenCalled();
    const stale = both({ fii: 8, stock: 1 });
    const schedule2 = vi.fn();
    await startSectorSuggestions({ schedule: schedule2, refresh, db: stale.db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
    await (schedule2.mock.calls[0]![1] as () => Promise<void>)();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('rows with no run in the history (written before it existed) have no known source: they are downloaded again', async () => {
    const refresh = ok();
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: both({ fii: 0, stock: 0 }, ['STOCK']).db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(1);
    const failedOnly = both({ fii: 0, stock: 0 });
    // A kind whose only run failed still has no source for its rows.
    (failedOnly as unknown as { runs: Array<Record<string, unknown>> }).runs.splice(1, 1, { kind: 'STOCK', ok: false, source: null, ranAt: new Date(NOW) });
    await startSectorSuggestions({ schedule: vi.fn(), refresh, db: failedOnly.db, now: () => NOW });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('a day with nothing to download still says, in one line, that the check ran and where each kind came from', async () => {
    const log = vi.fn();
    await startSectorSuggestions({ schedule: vi.fn(), refresh: ok(), log, db: both({ fii: 1, stock: 1 }).db, now: () => NOW });
    expect(log).toHaveBeenCalledWith('[sectors] em dia: FIIs de CVM 2026 (dados de 2026-11-01), ações de B3 (ao vivo) (dados de 2026-12-07)');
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

describe('the history of each refresh: where every kind came from, and how much to trust it', () => {
  it('each kind writes one run: its source, whether it was the backup, the date of the data and the rows', async () => {
    const { db, runs } = fakeDb(OLD);
    await refreshSectorSuggestions({ fetch: fakeFetch().fetch, db, today: () => '2026-12-07' });
    expect(runs).toEqual([
      expect.objectContaining({ kind: 'FII', ok: true, source: 'CVM 2026', fallback: false, official: true, rows: 5, dataDate: new Date('2026-10-01T00:00:00Z') }),
      expect.objectContaining({ kind: 'STOCK', ok: true, source: 'B3 (ao vivo)', fallback: false, official: false, rows: 5, dataDate: new Date('2026-12-07T00:00:00Z') }),
    ]);
  });

  it('the backup file is marked as such, dated by the name of the sheet inside it, and warned about', async () => {
    const { db, runs } = fakeDb(OLD);
    const result = await refreshSectorSuggestions({ fetch: fakeFetch({ b3Live: 'http' }).fetch, db, today: () => '2026-12-07' });
    expect(runs.find((r) => r.kind === 'STOCK')).toEqual(
      expect.objectContaining({ ok: true, source: 'B3 (arquivo de reserva)', fallback: true, official: false, dataDate: new Date('2025-09-05T00:00:00Z') }),
    );
    expect(String(runs.find((r) => r.kind === 'STOCK')!.warnings)).toMatch(/ao vivo/);
    expect(result.fallback).toBe(true);
  });

  it('a kind whose sources all failed writes a failed run, with the reasons, and its rows stay', async () => {
    const { db, runs, state } = fakeDb(OLD);
    await refreshSectorSuggestions({ fetch: fakeFetch({ cvm: 'http' }).fetch, db, today: () => '2026-12-07' });
    expect(runs.find((r) => r.kind === 'FII')).toEqual(expect.objectContaining({ ok: false, source: null, rows: 0, fallback: false }));
    expect(String(runs.find((r) => r.kind === 'FII')!.warnings)).toMatch(/CVM/);
    expect(kinds(state.rows, 'FII')).toEqual(['OLD011:Shoppings']);
  });

  it('the server log says loudly when the stocks came from the backup', async () => {
    const log = vi.fn();
    const refresh = vi.fn().mockResolvedValue({ ok: true, fii: 5, stocks: 4, fallback: true, sources: { fii: 'CVM 2026', stocks: 'B3 (arquivo de reserva)' }, warnings: ['B3 ao vivo: HTTP 503'] });
    await startSectorSuggestions({ schedule: vi.fn(), refresh, log, db: fakeDb().db, now: () => Date.parse('2026-12-07T12:00:00Z') });
    expect(log.mock.calls.flat().join('\n')).toMatch(/ATENÇÃO.*arquivo de reserva/);
  });

  it('the status tells, per kind, the rows, the last update and the last run (to check from outside)', async () => {
    const { db } = fakeDb(OLD);
    await refreshSectorSuggestions({ fetch: fakeFetch({ b3Live: 'throw' }).fetch, db, today: () => '2026-12-07' });
    const status = await sectorSuggestionsStatus(db);
    expect(status.FII).toEqual(expect.objectContaining({ rows: 5, lastRun: expect.objectContaining({ ok: true, source: 'CVM 2026', fallback: false }) }));
    expect(status.STOCK).toEqual(expect.objectContaining({ rows: 4, lastRun: expect.objectContaining({ source: 'B3 (arquivo de reserva)', fallback: true }) }));
    expect(status.STOCK.lastOk).toEqual(expect.objectContaining({ source: 'B3 (arquivo de reserva)' }));
  });
});

describe('add_sector_suggestion_runs migration', () => {
  const dir = new URL('../../../prisma/migrations/', import.meta.url);
  const folders = readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort();
  const folder = folders.find((d) => d.endsWith('_add_sector_suggestion_runs'));

  it('is additive, creates sector_suggestion_runs, and runs after sector_suggestions', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(new URL(`${folder}/migration.sql`, dir), 'utf8');
    expect(sql).toMatch(/CREATE TABLE "sector_suggestion_runs"/);
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME)\b/i);
    expect(folder! > folders.find((d) => d.endsWith('_add_sector_suggestions'))!).toBe(true);
  });
});
