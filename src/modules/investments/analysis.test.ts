import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { ANALYSIS_TYPES, analysisTypeOf, appliesToType, focusOf, industryOf, profitFalling, sameIndustry, typesOf } from './analysis.js';
import { answerQuestions } from './fii-data.js';
import { stockIndustriesFromB3 } from './sector-suggestions.js';

/** Graham e Gordon, tickets 01 and 02: the industry of an asset, its analysis type and what each type looks at. Invented data. */

const grid = [
  [null, 'SETOR', 'SUBSETOR', 'SEGMENTO', 'EMISSOR'],
  [null, null, null, null, 'NOME DE PREGÃO', 'CÓDIGO', 'SEGMENTO DE NEGOCIAÇÃO'],
  [null, 'Financeiro', 'Intermediários Financeiros', 'Bancos', 'BANCO AZUL', 'BAZU', 'Nível 1'],
  [null, '', '', '', 'BANCO VERDE', 'BVER', ''],
  [null, '', 'Previdência e Seguros', 'Seguradoras', 'SEGURA', 'SEGU', ''],
  // The sheet repeats its header in the middle.
  [null, 'SETOR ECONÔMICO', 'SUBSETOR', 'SEGMENTO', null, 'CÓDIGO'],
  [null, 'Outros', '', '', 'SEM RAMO', 'SRAM', ''],
  [null, 'Bens Industriais', 'Máquinas', 'Motores , Compressores e Outros', 'MOTOR', 'MOTO', ''],
].map((r) => r.map((c) => c ?? ''));

describe('the segment of the B3', () => {
  it('is read down the sheet by the 4-letter code; a new sector with no segment has none', () => {
    expect(stockIndustriesFromB3(grid)).toEqual({ BAZU: 'Bancos', BVER: 'Bancos', SEGU: 'Seguradoras', MOTO: 'Motores, Compressores e Outros' });
  });
});

const stock = (ticker: string, sector: string | null = null) => ({ ticker, assetClass: 'STOCK' as const, sector });
const fii = (ticker: string, sector: string | null = null) => ({ ticker, assetClass: 'REAL_ESTATE_FUND' as const, sector });

describe('industryOf: what the asset is, in words, and who said it', () => {
  const bank = { sector: 'Financeiro', industry: 'Bancos', source: 'B3' as const };
  it('a stock takes the segment of the B3; without one, its sector', () => {
    expect(industryOf(stock('BAZU4'), bank)).toEqual({ name: 'Bancos', source: 'B3' });
    expect(industryOf(stock('BAZU4'), { ...bank, industry: null })).toEqual({ name: 'Financeiro', source: 'B3' });
  });
  it('the broad sector the user confirmed keeps the segment; another one, typed by the user, wins', () => {
    expect(industryOf(stock('BAZU4', 'financeiro '), bank)).toEqual({ name: 'Bancos', source: 'B3' });
    expect(industryOf(stock('BAZU4', 'Holding'), bank)).toEqual({ name: 'Holding', source: 'USER' });
  });
  it('a FII takes the sector typed, or the one of the CVM', () => {
    expect(industryOf(fii('GALP11'), { sector: 'Logística', industry: null, source: 'CVM' })).toEqual({ name: 'Logística', source: 'CVM' });
    expect(industryOf(fii('GALP11', 'Shoppings'), { sector: 'Logística', industry: null, source: 'CVM' })).toEqual({ name: 'Shoppings', source: 'USER' });
  });
  it('nothing known is null; fixed income, crypto, ETF and BDR have no industry', () => {
    expect(industryOf(stock('ZZZZ3'), null)).toBeNull();
    for (const assetClass of ['FIXED_INCOME', 'TREASURY', 'CRYPTO', 'ETF', 'BDR'] as const) expect(industryOf({ ticker: 'BAZU4', assetClass, sector: 'Financeiro' }, bank)).toBeNull();
  });
});

describe('sameIndustry: how many others of the same industry the person holds and studies', () => {
  const all = [
    { id: '1', ticker: 'GALP11', industry: 'Logística', study: false },
    { id: '2', ticker: 'GALB11', industry: 'logística', study: true },
    { id: '3', ticker: 'GALC11', industry: 'Logística', study: true },
    { id: '4', ticker: 'SHOP11', industry: 'Shoppings', study: false },
    { id: '5', ticker: 'NADA11', industry: null, study: false },
    // The same fund at another broker is the same asset.
    { id: '6', ticker: 'GALP11', industry: 'Logística', study: false },
  ];
  it('never counts the asset itself, nor the same ticker at another broker', () => {
    expect(sameIndustry(all[0]!, all)).toEqual({ held: 0, studied: 2 });
    expect(sameIndustry(all[1]!, all)).toEqual({ held: 1, studied: 1 });
  });
  it('no industry, or the catch-all "Outros", warns of nothing', () => {
    expect(sameIndustry(all[4]!, all)).toEqual({ held: 0, studied: 0 });
    const others = [{ id: '1', ticker: 'AAAA11', industry: 'Outros', study: false }, { id: '2', ticker: 'BBBB11', industry: 'Outros', study: false }];
    expect(sameIndustry(others[0]!, others)).toEqual({ held: 0, studied: 0 });
  });
});

describe('analysisTypeOf', () => {
  const suggested = (industry: string) => analysisTypeOf({ assetClass: 'STOCK', analysisType: null, industry: { name: industry, source: 'B3' } });
  it.each([
    ['Exploração, Refino e Distribuição', 'CYCLICAL'],
    ['Minerais Metálicos', 'CYCLICAL'],
    ['Siderurgia', 'CYCLICAL'],
    ['Energia Elétrica', 'UTILITY'],
    ['Água e Saneamento', 'UTILITY'],
    ['Holdings Diversificadas', 'HOLDING'],
    ['Seguradoras', 'INSURER'],
    ['Bancos', 'BANK'],
  ])('the segment "%s" suggests %s', (industry, type) => {
    expect(suggested(industry)).toEqual({ type, source: 'SUGGESTED' });
  });
  it('a segment out of the table, a broad sector or no industry has no type: the app asks', () => {
    expect(suggested('Medicamentos e Outros Produtos')).toBeNull();
    expect(suggested('Financeiro')).toBeNull();
    expect(analysisTypeOf({ assetClass: 'STOCK', analysisType: null, industry: null })).toBeNull();
  });
  it('a FII by its sector; a hybrid one has no clear type', () => {
    const of = (name: string) => analysisTypeOf({ assetClass: 'REAL_ESTATE_FUND', analysisType: null, industry: { name, source: 'CVM' } });
    for (const s of ['Logística', 'Shoppings', 'Lajes corporativas']) expect(of(s)?.type).toBe('FII_PROPERTY');
    expect(of('Recebíveis')?.type).toBe('FII_CREDIT');
    expect(of('Híbrido')).toBeNull();
  });
  it('the type the user chose wins; one of another class is ignored', () => {
    expect(analysisTypeOf({ assetClass: 'STOCK', analysisType: 'HOLDING', industry: { name: 'Bancos', source: 'B3' } })).toEqual({ type: 'HOLDING', source: 'USER' });
    expect(analysisTypeOf({ assetClass: 'REAL_ESTATE_FUND', analysisType: 'BANK', industry: { name: 'Recebíveis', source: 'CVM' } })).toEqual({ type: 'FII_CREDIT', source: 'SUGGESTED' });
  });
  it('each class has its own types; the others have none', () => {
    expect([...typesOf('STOCK'), ...typesOf('REAL_ESTATE_FUND')].sort()).toEqual([...ANALYSIS_TYPES].sort());
    expect(typesOf('CRYPTO')).toEqual([]);
  });
});

describe('what each type looks at first, and what does not serve it', () => {
  it('every type has something to look at first', () => {
    expect(Object.fromEntries(ANALYSIS_TYPES.map((t) => [t, focusOf(t)]))).toEqual({
      CYCLICAL: ['PE_AVG_5Y'],
      UTILITY: ['GORDON'],
      HOLDING: ['HOLDING_DISCOUNT'],
      INSURER: ['ROE_12M', 'STOCK_PRICE_TO_BOOK'],
      BANK: ['ROE_12M', 'STOCK_PRICE_TO_BOOK'],
      FII_PROPERTY: ['DY_MINUS_IPCA'],
      FII_CREDIT: ['PRICE_TO_BOOK'],
    });
  });
  it('net debt does not serve a bank or an insurer; without a type everything applies', () => {
    for (const t of ['BANK', 'INSURER'] as const) expect(appliesToType('NET_DEBT_TO_EBIT_12M', t)).toBe(false);
    expect(appliesToType('NET_DEBT_TO_EBIT_12M', 'UTILITY')).toBe(true);
    expect(appliesToType('NET_DEBT_TO_EBIT_12M', null)).toBe(true);
  });
  it('a question that does not serve the type is neither yes nor no, even with an old answer of the user', () => {
    const rule = { indicator: 'NET_DEBT_TO_EBIT_12M' as const, op: '<=' as const, limit: 3 };
    const [a, b] = answerQuestions([{ id: 'debt', rule }, { id: 'mine', rule: null }], new Map([['debt', { yes: false, autoRef: null }], ['mine', { yes: true, autoRef: null }]]), null, 'BANK');
    expect(a).toEqual({ id: 'debt', yes: null, origin: null, auto: { yes: null, value: null, ref: null, missing: 'not_for_type' } });
    expect(b!.yes).toBe(true);
  });
});

describe('profitFalling: the caution that comes from checked data', () => {
  const year = (y: number, netIncome: number | null) => ({ year: y, netIncome });
  it('12 months below the last closed year, with how much', () => {
    expect(profitFalling([year(2024, 900), year(2025, 1000)], { periodEnd: '2026-09-30', netIncome: 800 })).toEqual({ year: 2025, periodEnd: '2026-09-30', changePct: -20 });
  });
  it('nothing when it grew, when the 12 months are the closed year itself, or when a number is missing', () => {
    expect(profitFalling([year(2025, 1000)], { periodEnd: '2026-09-30', netIncome: 1000 })).toBeNull();
    expect(profitFalling([year(2025, 1000)], { periodEnd: '2025-12-31', netIncome: 1000 })).toBeNull();
    expect(profitFalling([year(2025, null)], { periodEnd: '2026-09-30', netIncome: 800 })).toBeNull();
    expect(profitFalling([], null)).toBeNull();
  });
  it('from a loss there is no percentage; a deeper loss still says so', () => {
    expect(profitFalling([year(2025, -100)], { periodEnd: '2026-09-30', netIncome: -300 })).toEqual({ year: 2025, periodEnd: '2026-09-30', changePct: null });
  });
});

describe('add_analysis_type migration', () => {
  it('only adds two optional columns', () => {
    const dir = new URL('../../../prisma/migrations/', import.meta.url);
    const folder = readdirSync(dir).find((d) => d.endsWith('_add_analysis_type'));
    const sql = readFileSync(new URL(`${folder}/migration.sql`, dir), 'utf8');
    expect(sql).toMatch(/"sector_suggestions" ADD COLUMN "industry" VARCHAR\(80\);/);
    expect(sql).toMatch(/"investment_positions" ADD COLUMN "analysis_type" VARCHAR\(20\);/);
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME|NOT NULL)\b/i);
  });
});
