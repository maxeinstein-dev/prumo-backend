import { describe, expect, it } from 'vitest';
import { answerQuestions, cotahistReader, validateRule } from './fii-data.js';
import { companiesFromFca, dfpReader, evaluateStockRule, itrReader, STOCK_INDICATORS, ttmOf, type StockCompany, type StockTtm, type StockYear } from './stock-data.js';

/**
 * Carteira L21: the yes/no questions of stocks answered from public data: the annual statements of the CVM (DFP), the
 * registration form (FCA) and the quotes file of the B3. Same rule as the FIIs: an answer follows EXACTLY what the
 * question asks; a statement in another layout (banks, insurers), a missing year or a blank field stays pending.
 * Invented companies only.
 */

const A = '11.111.111/0001-11';
const B = '22.222.222/0001-22';

const FCA_HEAD =
  'CNPJ_Companhia;Data_Referencia;Versao;ID_Documento;Nome_Empresarial;Valor_Mobiliario;Sigla_Classe_Acao_Preferencial;Classe_Acao_Preferencial;Codigo_Negociacao;Composicao_BDR_Unit;Mercado;Sigla_Entidade_Administradora;Entidade_Administradora;Data_Inicio_Negociacao;Data_Fim_Negociacao;Segmento;Data_Inicio_Listagem;Data_Fim_Listagem';
const fca = (cnpj: string, ticker: string, o: { kind?: string; market?: string; end?: string; segment?: string; listed?: string; ref?: string; versao?: string } = {}) =>
  `${cnpj};${o.ref ?? '2026-01-01'};${o.versao ?? '1'};1;EMPRESA TESTE;${o.kind ?? 'Ações Ordinárias'};;;${ticker};;${o.market ?? 'Bolsa'};B3;B3;2010-01-01;${o.end ?? ''};${o.segment ?? 'Novo Mercado'};${o.listed ?? '2010-01-04'};`;

describe('companiesFromFca', () => {
  it('maps each ticker traded on the exchange to its company, class, segment and listing date', () => {
    const csv = [
      FCA_HEAD,
      fca(A, 'TEST3'),
      fca(A, 'TEST4', { kind: 'Ações Preferenciais', segment: 'Nível 1 de Governança Corporativa' }),
      fca(A, 'TEST11', { kind: 'Units' }),
      fca(A, 'TEST5', { end: '2020-01-01' }), // no longer traded
      fca(A, 'TESTX', { market: 'Balcão Organizado' }),
    ].join('\n');
    expect(companiesFromFca(csv)).toEqual([
      { ticker: 'TEST3', cnpj: A, shareClass: 'ON', segment: 'Novo Mercado', listingStart: '2010-01-04', fcaRef: '2026-01-01', liquidityMonth: null, avgDailyLiquidity: null },
      { ticker: 'TEST4', cnpj: A, shareClass: 'PN', segment: 'Nível 1 de Governança Corporativa', listingStart: '2010-01-04', fcaRef: '2026-01-01', liquidityMonth: null, avgDailyLiquidity: null },
      { ticker: 'TEST11', cnpj: A, shareClass: 'UNIT', segment: 'Novo Mercado', listingStart: '2010-01-04', fcaRef: '2026-01-01', liquidityMonth: null, avgDailyLiquidity: null },
    ]);
  });

  it('a blank segment or date stays null; a ticker filed by two companies is left out (ambiguous)', () => {
    const out = companiesFromFca([FCA_HEAD, fca(A, 'TEST3', { segment: '', listed: '' }), fca(A, 'DUPL3'), fca(B, 'DUPL3')].join('\n'));
    expect(out).toEqual([expect.objectContaining({ ticker: 'TEST3', segment: null, listingStart: null })]);
  });

  it('takes the liquidity of the month from the B3 by ticker', () => {
    const out = companiesFromFca([FCA_HEAD, fca(A, 'TEST3'), fca(A, 'TEST4')].join('\n'), { month: '2026-11', tradingDays: 4, stocks: new Map([['TEST3', 40_000_000]]) });
    expect(out.map((c) => [c.ticker, c.liquidityMonth, c.avgDailyLiquidity])).toEqual([
      ['TEST3', '2026-11', 10_000_000],
      ['TEST4', null, null],
    ]);
  });
});

describe('cotahistReader: stocks', () => {
  it('adds the volume of the round lot (BDI 02) of the cash market by ticker', () => {
    const line = (ticker: string, bdi: string, volumeCents: number, isin: string) => {
      const l = Array(245).fill(' ');
      const put = (from: number, text: string) => text.split('').forEach((c, i) => (l[from - 1 + i] = c));
      put(1, '01');
      put(3, '20261103');
      put(11, bdi);
      put(13, ticker.padEnd(12));
      put(25, '010');
      put(171, String(volumeCents).padStart(18, '0'));
      put(231, isin);
      return l.join('');
    };
    const r = cotahistReader();
    r.push(Buffer.from([line('TEST3', '02', 500_00, 'BRTESTACNOR1'), line('TEST3F', '96', 900_00, 'BRTESTACNOR1'), line('TEST3', '02', 250_00, 'BRTESTACNOR1')].join('\n'), 'latin1'));
    expect(r.result().stocks.get('TEST3')).toBe(750);
    expect(r.result().stocks.has('TEST3F')).toBe(false);
  });
});

// The DFP csv files: DRE and DVA have DT_INI_EXERC; BPA and BPP do not. Values in thousands (ratios only).
const DRE_HEAD = 'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;CD_CVM;GRUPO_DFP;MOEDA;ESCALA_MOEDA;ORDEM_EXERC;DT_INI_EXERC;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA;ST_CONTA_FIXA';
const BP_HEAD = 'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;CD_CVM;GRUPO_DFP;MOEDA;ESCALA_MOEDA;ORDEM_EXERC;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA;ST_CONTA_FIXA';
// The DVA (value added) has the same columns as the DRE: dividends and interest on equity are 7.xx.04.01/02.
const DVA_HEAD = DRE_HEAD;
const dre = (cnpj: string, refer: string, year: number, code: string, desc: string, value: number) =>
  `${cnpj};${refer};1;EMPRESA;1;DF Consolidado;REAL;MIL;ÚLTIMO;${year}-01-01;${year}-12-31;${code};${desc};${value};S`;
const bp = (cnpj: string, refer: string, year: number, code: string, desc: string, value: number) =>
  `${cnpj};${refer};1;EMPRESA;1;DF Consolidado;REAL;MIL;ÚLTIMO;${year}-12-31;${code};${desc};${value};S`;
const dva = dre;

describe('dfpReader', () => {
  const read = (files: Array<{ kind: 'DRE' | 'BPA' | 'BPP' | 'DVA'; consolidated: boolean; lines: string[] }>) => {
    const r = dfpReader();
    for (const f of files) {
      r.file(f.kind, f.consolidated);
      for (const l of f.lines) r.line(l);
    }
    return r.result();
  };

  it('reads revenue, EBIT, net income, earnings per share, equity, loans, cash and dividends of each year', () => {
    const years = read([
      {
        kind: 'DRE',
        consolidated: true,
        lines: [
          DRE_HEAD,
          dre(A, '2025-12-31', 2025, '3.01', 'Receita de Venda de Bens e/ou Serviços', 1000),
          dre(A, '2025-12-31', 2025, '3.05', 'Resultado Antes do Resultado Financeiro e dos Tributos', 200),
          dre(A, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo Consolidado do Período', 150),
          dre(A, '2025-12-31', 2025, '3.99.01.01', 'ON', 1.5),
          dre(A, '2025-12-31', 2025, '3.99.01.02', 'PN', 1.65),
          dre(A, '2025-12-31', 2025, '3.99.02.01', 'ON', 1.4), // diluted: not used
        ],
      },
      { kind: 'BPA', consolidated: true, lines: [BP_HEAD, bp(A, '2025-12-31', 2025, '1.01.01', 'Caixa e Equivalentes de Caixa', 80), bp(A, '2025-12-31', 2025, '1.01.02', 'Aplicações Financeiras', 20)] },
      {
        kind: 'BPP',
        consolidated: true,
        lines: [
          BP_HEAD,
          bp(A, '2025-12-31', 2025, '2.01.04', 'Empréstimos e Financiamentos', 120),
          bp(A, '2025-12-31', 2025, '2.02.01', 'Empréstimos e Financiamentos', 180),
          bp(A, '2025-12-31', 2025, '2.03', 'Patrimônio Líquido Consolidado', 1200),
        ],
      },
      {
        kind: 'DVA',
        consolidated: true,
        lines: [
          DVA_HEAD,
          dva(A, '2025-12-31', 2025, '7.08.04', 'Remuneração dos Sócios', 150), // the total: not added again
          dva(A, '2025-12-31', 2025, '7.08.04.01', 'Juros sobre o Capital Próprio', 10),
          dva(A, '2025-12-31', 2025, '7.08.04.02', 'Dividendos', 40),
          dva(A, '2025-12-31', 2025, '7.08.04.03', 'Lucros Retidos / Prejuízo do Período', 100),
        ],
      },
    ]);
    expect(years).toEqual([
      { cnpj: A, year: 2025, revenue: 1000, ebit: 200, netIncome: 150, equity: 1200, loans: 300, cash: 100, dividends: 50, epsOn: 1.5, epsPn: 1.65 },
    ]);
  });

  it('a bank (another layout) leaves revenue, EBIT, loans and cash empty; equity and net income are read', () => {
    const years = read([
      {
        kind: 'DRE',
        consolidated: true,
        lines: [
          DRE_HEAD,
          dre(B, '2025-12-31', 2025, '3.01', 'Receitas de Intermediação Financeira', 900),
          dre(B, '2025-12-31', 2025, '3.05', 'Resultado antes dos Tributos sobre o Lucro', 300),
          dre(B, '2025-12-31', 2025, '3.11', 'Lucro ou Prejuízo Líquido Consolidado do Período', 250),
        ],
      },
      { kind: 'BPA', consolidated: true, lines: [BP_HEAD, bp(B, '2025-12-31', 2025, '1.01.01', 'Caixa', 50), bp(B, '2025-12-31', 2025, '1.01.02', 'Aplicações de Liquidez', 70)] },
      { kind: 'BPP', consolidated: true, lines: [BP_HEAD, bp(B, '2025-12-31', 2025, '2.02.01', 'Depósitos', 5000), bp(B, '2025-12-31', 2025, '2.08', 'Patrimônio Líquido Consolidado', 2000)] },
    ]);
    expect(years).toEqual([{ cnpj: B, year: 2025, revenue: null, ebit: null, netIncome: 250, equity: 2000, loans: null, cash: null, dividends: null, epsOn: null, epsPn: null }]);
  });

  it('a DVA without dividends or interest on equity declared none (0); no DVA at all is null; a bank (7.09.04) counts too', () => {
    const years = read([
      { kind: 'DRE', consolidated: true, lines: [DRE_HEAD, dre(A, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo Consolidado do Período', 5)] },
      { kind: 'DVA', consolidated: true, lines: [DVA_HEAD, dva(A, '2025-12-31', 2025, '7.08.04.03', 'Lucros Retidos / Prejuízo do Período', 5), dva(B, '2025-12-31', 2025, '7.09.04.01', 'Juros sobre o Capital Próprio', 7)] },
    ]);
    expect(years.map((y) => [y.cnpj, y.dividends])).toEqual([
      [A, 0],
      [B, 7],
    ]);
  });

  it('the consolidated statement wins over the individual; a company with only the individual uses it', () => {
    const years = read([
      { kind: 'DRE', consolidated: false, lines: [DRE_HEAD, dre(A, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo do Período', 140), dre(B, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo do Período', 30)] },
      { kind: 'DRE', consolidated: true, lines: [DRE_HEAD, dre(A, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo Consolidado do Período', 150)] },
    ]);
    expect(years.map((y) => [y.cnpj, y.netIncome])).toEqual([
      [A, 150],
      [B, 30],
    ]);
  });

  it('reads only the companies asked for (those traded on the exchange), leaving the others out early', () => {
    const r = dfpReader(new Set([A]));
    r.file('DRE', true);
    for (const l of [DRE_HEAD, dre(A, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo Consolidado do Período', 5), dre(B, '2025-12-31', 2025, '3.11', 'Lucro/Prejuízo Consolidado do Período', 9)]) r.line(l);
    expect(r.result().map((y) => y.cnpj)).toEqual([A]);
  });

  it('a year in two files (as the previous year of the newer one) takes the newer, restated value', () => {
    const years = read([
      { kind: 'DRE', consolidated: true, lines: [DRE_HEAD, dre(A, '2025-12-31', 2024, '3.11', 'Lucro/Prejuízo Consolidado do Período', 77)] },
      { kind: 'DRE', consolidated: true, lines: [DRE_HEAD, dre(A, '2024-12-31', 2024, '3.11', 'Lucro/Prejuízo Consolidado do Período', 70)] },
    ]);
    expect(years[0]).toMatchObject({ year: 2024, netIncome: 77 });
  });
});

describe('evaluateStockRule', () => {
  const company: StockCompany = {
    ticker: 'TEST3',
    cnpj: A,
    shareClass: 'ON',
    segment: 'Novo Mercado',
    listingStart: '2010-01-04',
    fcaRef: '2026-01-01',
    liquidityMonth: '2026-11',
    avgDailyLiquidity: 12_000_000,
  };
  const year = (y: number, o: Partial<StockYear> = {}): StockYear => ({
    cnpj: A,
    year: y,
    revenue: 1000,
    ebit: 200,
    netIncome: 150,
    equity: 1200,
    loans: 300,
    cash: 100,
    dividends: -50,
    epsOn: 1.5,
    epsPn: null,
    ...o,
  });
  const six = [2020, 2021, 2022, 2023, 2024, 2025].map((y) => year(y));
  /** The last twelve months up to the latest quarter (L21b): flows of 12 months, balance at the end of the quarter. */
  const ttm: StockTtm = { cnpj: A, periodEnd: '2026-09-30', revenue: 1000, ebit: 200, netIncome: 150, equity: 1200, loans: 300, cash: 100, epsOn: 1.5, epsPn: null };
  const data = (o: { years?: StockYear[]; ttm?: Partial<StockTtm> | null; company?: Partial<StockCompany> | null; quote?: { close: number; date: string } | null } = {}) => ({
    kind: 'stock' as const,
    company: o.company === null ? null : { ...company, ...o.company },
    years: o.years ?? six,
    ttm: o.ttm === null ? null : { ...ttm, ...o.ttm },
    quote: o.quote === undefined ? { close: 18, date: '2026-12-04' } : o.quote,
    today: '2026-12-08',
  });
  const ev = (indicator: string, op: string, limit: number, d = data()) => evaluateStockRule({ indicator, op, limit } as never, d);

  it('lists the indicators of stocks', () => {
    expect(STOCK_INDICATORS).toEqual([
      'PROFIT_YEARS_5Y',
      'ROE_12M',
      'NET_DEBT_TO_EBIT_12M',
      'DIVIDEND_YEARS_5Y',
      'REVENUE_GROWTH_5Y',
      'NET_MARGIN_12M',
      'NOVO_MERCADO',
      'STOCK_LIQUIDITY',
      'LISTED_YEARS',
      'PE_AVG_5Y',
      'PRICE_TO_GRAHAM',
      'STOCK_PRICE_TO_BOOK',
      'PE_12M_WITH_PROFIT',
    ]);
  });

  it('lucro em cada um dos 5 anos: counts the years with net income above zero', () => {
    expect(ev('PROFIT_YEARS_5Y', '>=', 5)).toEqual({ yes: true, value: 5, ref: '2025', missing: null });
    const loss = six.map((y) => (y.year === 2023 ? { ...y, netIncome: -1 } : y));
    expect(ev('PROFIT_YEARS_5Y', '>=', 5, data({ years: loss }))).toMatchObject({ yes: false, value: 4 });
    expect(ev('PROFIT_YEARS_5Y', '>=', 5, data({ years: six.filter((y) => y.year !== 2022) }))).toMatchObject({ yes: null, missing: 'missing_years' });
    expect(ev('PROFIT_YEARS_5Y', '>=', 5, data({ years: [] }))).toMatchObject({ yes: null, missing: 'no_data' });
  });

  it('ROE de 12 meses: net income of the last twelve months over equity at the end of the latest quarter', () => {
    expect(ev('ROE_12M', '>', 10)).toMatchObject({ yes: true, value: 12.5, ref: '2026-09-30' });
    expect(ev('ROE_12M', '>', 10, data({ ttm: { equity: -5 } }))).toMatchObject({ yes: null, missing: 'not_applicable' });
    expect(ev('ROE_12M', '>', 10, data({ ttm: null }))).toMatchObject({ yes: null, missing: 'no_data' });
  });

  it('dívida líquida sobre o EBIT de 12 meses: (loans − cash) ÷ EBIT; another layout or EBIT not positive is pending', () => {
    expect(ev('NET_DEBT_TO_EBIT_12M', '<', 2)).toMatchObject({ yes: true, value: 1, ref: '2026-09-30' });
    expect(ev('NET_DEBT_TO_EBIT_12M', '<', 2, data({ ttm: { loans: 50 } })).value).toBe(-0.25); // net cash
    expect(ev('NET_DEBT_TO_EBIT_12M', '<', 2, data({ ttm: { loans: null, cash: null, ebit: null } }))).toMatchObject({ yes: null, missing: 'not_applicable' });
    expect(ev('NET_DEBT_TO_EBIT_12M', '<', 2, data({ ttm: { ebit: -3 } }))).toMatchObject({ yes: null, missing: 'not_applicable' });
  });

  it('dividendos ou JCP declarados em cada um dos 5 anos', () => {
    expect(ev('DIVIDEND_YEARS_5Y', '>=', 5)).toMatchObject({ yes: true, value: 5 });
    const none = six.map((y) => (y.year === 2024 ? { ...y, dividends: 0 } : y));
    expect(ev('DIVIDEND_YEARS_5Y', '>=', 5, data({ years: none }))).toMatchObject({ yes: false, value: 4 });
    const blank = six.map((y) => (y.year === 2024 ? { ...y, dividends: null } : y));
    expect(ev('DIVIDEND_YEARS_5Y', '>=', 5, data({ years: blank }))).toMatchObject({ yes: null, missing: 'not_filled' });
  });

  it('receita do último ano sobre a de 5 anos antes', () => {
    const grew = six.map((y) => (y.year === 2025 ? { ...y, revenue: 1500 } : y));
    expect(ev('REVENUE_GROWTH_5Y', '>', 0, data({ years: grew }))).toMatchObject({ yes: true, value: 50, ref: '2025' });
    expect(ev('REVENUE_GROWTH_5Y', '>', 0, data({ years: six.slice(1) }))).toMatchObject({ yes: null, missing: 'missing_years' });
    expect(ev('REVENUE_GROWTH_5Y', '>', 0, data({ years: six.map((y) => ({ ...y, revenue: null })) }))).toMatchObject({ yes: null, missing: 'not_applicable' });
  });

  it('margem líquida de 12 meses', () => {
    expect(ev('NET_MARGIN_12M', '>', 10)).toMatchObject({ yes: true, value: 15, ref: '2026-09-30' });
  });

  it('Novo Mercado, liquidez e anos de listagem come from the FCA and the B3', () => {
    expect(ev('NOVO_MERCADO', '>=', 1)).toEqual({ yes: true, value: 1, ref: '2026-01-01', missing: null });
    expect(ev('NOVO_MERCADO', '>=', 1, data({ company: { segment: 'Nível 2 de Governança Corporativa' } }))).toMatchObject({ yes: false, value: 0 });
    expect(ev('NOVO_MERCADO', '>=', 1, data({ company: { segment: null } }))).toMatchObject({ yes: null, missing: 'not_filled' });
    expect(ev('STOCK_LIQUIDITY', '>', 10_000_000)).toEqual({ yes: true, value: 12_000_000, ref: '2026-11', missing: null });
    expect(ev('LISTED_YEARS', '>', 10)).toMatchObject({ yes: true, ref: '2026-01-01' });
    expect(ev('LISTED_YEARS', '>', 10, data({ company: null }))).toMatchObject({ yes: null, missing: 'no_data' });
  });

  it('P/L de 12 meses com lucro: the quote over the earnings per share of 12 months of its class; a loss answers "no"', () => {
    expect(ev('PE_12M_WITH_PROFIT', '<', 15)).toEqual({ yes: true, value: 12, ref: '2026-09-30', missing: null });
    expect(ev('PE_12M_WITH_PROFIT', '<', 15, data({ ttm: { epsOn: -0.2 } }))).toEqual({ yes: false, value: null, ref: '2026-09-30', missing: null, basis: 'loss' });
    expect(ev('PE_12M_WITH_PROFIT', '<', 15, data({ company: { shareClass: 'UNIT' } }))).toMatchObject({ yes: null, missing: 'not_applicable' });
    expect(ev('PE_12M_WITH_PROFIT', '<', 15, data({ quote: null }))).toMatchObject({ yes: null, missing: 'no_quote' });
  });
});

describe('itrReader and ttmOf: the last twelve months from the ITR (balance of the quarter) and the DFP', () => {
  const ITR_HEAD = 'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;CD_CVM;GRUPO_DFP;MOEDA;ESCALA_MOEDA;ORDEM_EXERC;DT_INI_EXERC;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA;ST_CONTA_FIXA';
  const ITR_BP_HEAD = 'CNPJ_CIA;DT_REFER;VERSAO;DENOM_CIA;CD_CVM;GRUPO_DFP;MOEDA;ESCALA_MOEDA;ORDEM_EXERC;DT_FIM_EXERC;CD_CONTA;DS_CONTA;VL_CONTA;ST_CONTA_FIXA';
  const flow = (refer: string, order: string, ini: string, fim: string, code: string, desc: string, value: number) =>
    `${A};${refer};1;EMPRESA;1;ITR;REAL;MIL;${order};${ini};${fim};${code};${desc};${value};S`;
  const bal = (refer: string, order: string, fim: string, code: string, desc: string, value: number) => `${A};${refer};1;EMPRESA;1;ITR;REAL;MIL;${order};${fim};${code};${desc};${value};S`;
  const LUCRO = 'Lucro/Prejuízo Consolidado do Período';

  const readQ3 = (o: { ini?: string; prev?: boolean } = {}) => {
    const r = itrReader(new Set([A]));
    r.file('DRE', true);
    const lines = [
      ITR_HEAD,
      flow('2026-09-30', 'ÚLTIMO', o.ini ?? '2026-01-01', '2026-09-30', '3.11', LUCRO, 90), // accumulated of the year
      flow('2026-09-30', 'ÚLTIMO', '2026-07-01', '2026-09-30', '3.11', LUCRO, 35), // the quarter alone: not used
      flow('2026-09-30', 'ÚLTIMO', o.ini ?? '2026-01-01', '2026-09-30', '3.99.01.01', 'ON', 0.9),
    ];
    if (o.prev !== false) lines.push(flow('2026-09-30', 'PENÚLTIMO', '2025-01-01', '2025-09-30', '3.11', LUCRO, 80), flow('2026-09-30', 'PENÚLTIMO', '2025-01-01', '2025-09-30', '3.99.01.01', 'ON', 0.8));
    for (const l of lines) r.line(l);
    r.file('BPP', true);
    for (const l of [ITR_BP_HEAD, bal('2026-09-30', 'ÚLTIMO', '2026-09-30', '2.03', 'Patrimônio Líquido Consolidado', 1300), bal('2026-09-30', 'PENÚLTIMO', '2025-12-31', '2.03', 'Patrimônio Líquido Consolidado', 1200)]) r.line(l);
    return r.result();
  };
  const annual = (y: number, o: Partial<StockYear> = {}): StockYear => ({ cnpj: A, year: y, revenue: null, ebit: null, netIncome: 100, equity: 1200, loans: null, cash: null, dividends: 0, epsOn: 1, epsPn: null, ...o });

  it('reads the accumulated of the year and of the year before, and the balance at the end of the quarter', () => {
    const [q] = readQ3();
    expect(q).toMatchObject({ cnpj: A, end: '2026-09-30', equity: 1300 });
    expect(q!.flows['2026-01-01|2026-09-30']).toMatchObject({ netIncome: 90, epsOn: 0.9 });
    expect(q!.flows['2025-01-01|2025-09-30']).toMatchObject({ netIncome: 80 });
  });

  it('twelve months = the year before − its accumulated until the quarter + the accumulated of this year', () => {
    expect(ttmOf([annual(2025)], readQ3())).toEqual({ cnpj: A, periodEnd: '2026-09-30', revenue: null, ebit: null, netIncome: 110, equity: 1300, loans: null, cash: null, epsOn: 1.1, epsPn: null });
  });

  it('when the DFP is the newest, its year is the twelve months (balance of the year)', () => {
    expect(ttmOf([annual(2025), annual(2026, { netIncome: 120, equity: 1400 })], readQ3())).toMatchObject({ periodEnd: '2026-12-31', netIncome: 120, equity: 1400 });
    expect(ttmOf([annual(2025)], [])).toMatchObject({ periodEnd: '2025-12-31', netIncome: 100 });
  });

  it('pending (null) when the pieces do not close: no year before, no same quarter of the year before, or a fiscal year off January', () => {
    expect(ttmOf([annual(2024)], readQ3())).toBeNull();
    expect(ttmOf([annual(2025)], readQ3({ prev: false }))).toBeNull();
    expect(ttmOf([annual(2025)], readQ3({ ini: '2026-04-01' }))).toBeNull();
    expect(ttmOf([], [])).toBeNull();
  });
});

describe('rules by type of asset', () => {
  it('a stock question takes only indicators of stocks, a FII question only those of FIIs', () => {
    expect(validateRule({ indicator: 'NET_MARGIN_12M', op: '>', limit: 10 }, 'STOCK')).toEqual({ indicator: 'NET_MARGIN_12M', op: '>', limit: 10 });
    expect(() => validateRule({ indicator: 'NET_WORTH', op: '>', limit: 1 }, 'STOCK')).toThrow();
    expect(() => validateRule({ indicator: 'NET_MARGIN_12M', op: '>', limit: 1 }, 'REAL_ESTATE_FUND')).toThrow();
  });

  it('answerQuestions answers a stock with its data', () => {
    const d = {
      kind: 'stock' as const,
      company: null,
      years: [2021, 2022, 2023, 2024, 2025].map((y) => ({ cnpj: A, year: y, revenue: 1, ebit: 1, netIncome: 1, equity: 1, loans: 0, cash: 0, dividends: -1, epsOn: 1, epsPn: null })),
      ttm: null,
      quote: null,
      today: '2026-12-08',
    };
    const [a] = answerQuestions([{ id: 'q', rule: { indicator: 'PROFIT_YEARS_5Y', op: '>=', limit: 5 } as never }], new Map(), d);
    expect(a).toMatchObject({ yes: true, origin: 'AUTO' });
  });
});
