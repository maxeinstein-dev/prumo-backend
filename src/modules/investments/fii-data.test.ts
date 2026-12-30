import { describe, expect, it } from 'vitest';
import {
  answerQuestions,
  evaluateRule,
  fiiDataFromCvm,
  INDICATORS,
  cotahistReader,
  liquidityFromCotahist,
  resolveAnswer,
  validateRule,
  type FiiFund,
  type FiiMonth,
} from './fii-data.js';

/**
 * Carteira L19 (specs/investimentos-carteira-fase2.md, section 8d): the yes/no questions of the rating answered from the
 * public data of the CVM and the B3. Rule of the user: an answer follows EXACTLY what the question asks; anything else
 * (a field the fund left blank or zeroed, a missing month, no quote) stays pending, never "no". Invented funds only.
 */

const GERAL_HEAD =
  'Tipo_Fundo_Classe;CNPJ_Fundo_Classe;Data_Referencia;Versao;Data_Entrega;Nome_Fundo_Classe;Data_Funcionamento;Publico_Alvo;Codigo_ISIN;Quantidade_Cotas_Emitidas;Fundo_Exclusivo;Cotistas_Vinculo_Familiar;Mandato;Segmento_Atuacao;Tipo_Gestao;Prazo_Duracao;Data_Prazo_Duracao;Encerramento_Exercicio_Social;Mercado_Negociacao_Bolsa';
const geral = (cnpj: string, ref: string, start: string, isin: string, bolsa = 'S', versao = '1') =>
  `Classe;${cnpj};${ref};${versao};2026-01-01;FUNDO TESTE;${start};GERAL;${isin};100;N;N;;Logística;Ativa;Indeterminado;;31/12;${bolsa}`;
const COMP_HEAD =
  'CNPJ_Fundo_Classe;Data_Referencia;Versao;Total_Numero_Cotistas;Valor_Ativo;Patrimonio_Liquido;Cotas_Emitidas;Valor_Patrimonial_Cotas;Percentual_Despesas_Taxa_Administracao;Percentual_Rentabilidade_Efetiva_Mes;Percentual_Rentabilidade_Patrimonial_Mes;Percentual_Dividend_Yield_Mes';
const comp = (cnpj: string, ref: string, o: { holders?: string; pl?: string; vp?: string; rent?: string; dy?: string; versao?: string } = {}) =>
  `${cnpj};${ref};${o.versao ?? '1'};${o.holders ?? '12000'};1;${o.pl ?? '1500000000.5'};1;${o.vp ?? '100.25'};0.001;0.01;${o.rent ?? '0.005'};${o.dy ?? '0.008'}`;
const IMOVEL_HEAD = 'CNPJ_Fundo_Classe;Data_Referencia;Versao;Classe;Nome_Imovel;Endereco;Area;Numero_Unidades;Outras_Caracteristicas_Relevantes;Percentual_Vacancia;Percentual_Inadimplencia;Percentual_Receitas_FII';
const imovel = (cnpj: string, ref: string, receita: string, versao = '1') => `${cnpj};${ref};${versao};Imóveis para renda acabados;Galpão;Rua X;1000;1;-;0;0;${receita}`;

const A = '11.111.111/0001-11';
const B = '22.222.222/0001-22';

/** Twelve months of the informe, from 2025-11 to 2026-10. */
const months12 = Array.from({ length: 12 }, (_, i) => {
  const d = new Date(Date.UTC(2025, 10 + i, 1));
  return d.toISOString().slice(0, 10);
});

function cotahistLine(date: string, ticker: string, tpmerc: string, volumeCents: number, isin: string): string {
  const line = Array(245).fill(' ');
  const put = (from: number, text: string) => text.split('').forEach((c, i) => (line[from - 1 + i] = c));
  put(1, '01');
  put(3, date.replaceAll('-', ''));
  put(11, '12');
  put(13, ticker.padEnd(12));
  put(25, tpmerc);
  put(171, String(volumeCents).padStart(18, '0'));
  put(231, isin);
  return line.join('');
}

describe('fiiDataFromCvm', () => {
  const geralCsv = [GERAL_HEAD, geral(A, '2026-09-01', '2015-03-10', 'BRTESTCTF000'), geral(A, '2026-10-01', '2015-03-10', 'BRTESTCTF000'), geral(B, '2026-10-01', '2024-01-01', 'BROUTRCTF000', 'N')].join('\n');
  const compCsv = [
    COMP_HEAD,
    comp(A, '2026-09-01', { pl: '1000' }),
    comp(A, '2026-10-01', { pl: '1200', versao: '1' }),
    comp(A, '2026-10-01', { pl: '1300', versao: '2' }), // a corrected informe replaces the first one
  ].join('\n');

  it('reads each fund traded on the exchange, its ticker from the ISIN and the latest version of each month', () => {
    const out = fiiDataFromCvm({ geral: [geralCsv], complemento: [compCsv] });
    expect(out.funds).toEqual([
      expect.objectContaining({ ticker: 'TEST11', cnpj: A, isin: 'BRTESTCTF000', startDate: '2015-03-10', quarterEnd: null, topPropertyRevenuePct: null, liquidityMonth: null, avgDailyLiquidity: null }),
    ]);
    const months = out.months.filter((m) => m.ticker === 'TEST11');
    expect(months.map((m) => [m.month, m.netWorth])).toEqual([
      ['2026-09', 1000],
      ['2026-10', 1300],
    ]);
    expect(months[1]).toMatchObject({ holders: 12000, navPerShare: 100.25, equityReturn: 0.005, dividendYield: 0.008 });
  });

  it('two registrations with the same ISIN make the ticker ambiguous: left out, so its questions stay pending', () => {
    const twice = [GERAL_HEAD, geral(A, '2026-10-01', '2015-03-10', 'BRTESTCTF000'), geral(B, '2026-10-01', '2020-01-01', 'BRTESTCTF000')].join('\n');
    const both = [COMP_HEAD, comp(A, '2026-10-01', { pl: '1300' }), comp(B, '2026-10-01', { pl: '900' })].join('\n');
    const out = fiiDataFromCvm({ geral: [twice], complemento: [both] });
    expect(out.funds).toEqual([]);
    expect(out.months).toEqual([]);
  });

  it('a blank field stays null (never a zero that would answer "no")', () => {
    const out = fiiDataFromCvm({ geral: [geralCsv], complemento: [[COMP_HEAD, comp(A, '2026-10-01', { holders: '', pl: '', vp: '', rent: '', dy: '' })].join('\n')] });
    expect(out.months[0]).toMatchObject({ holders: null, netWorth: null, navPerShare: null, equityReturn: null, dividendYield: null });
  });

  it('joins two years of informes (twelve months cross the turn of the year)', () => {
    const c2025 = [COMP_HEAD, comp(A, '2025-12-01')].join('\n');
    const c2026 = [COMP_HEAD, comp(A, '2026-01-01')].join('\n');
    const out = fiiDataFromCvm({ geral: [geralCsv], complemento: [c2025, c2026] });
    expect(out.months.map((m) => m.month)).toEqual(['2025-12', '2026-01']);
  });

  it('takes the ticker the exchange uses for the ISIN, and the liquidity of the last month', () => {
    const cotahist = { month: '2026-11', tradingDays: 2, byIsin: new Map([['BRTESTCTF000', { ticker: 'TEST11', volume: 3_000_000 }]]), stocks: new Map<string, number>() };
    const out = fiiDataFromCvm({ geral: [geralCsv], complemento: [compCsv], cotahist });
    expect(out.funds[0]).toMatchObject({ liquidityMonth: '2026-11', avgDailyLiquidity: 1_500_000 });
  });

  it('a fund the exchange did not trade in the month has no liquidity (pending, not zero)', () => {
    const cotahist = { month: '2026-11', tradingDays: 19, byIsin: new Map(), stocks: new Map<string, number>() };
    const out = fiiDataFromCvm({ geral: [geralCsv], complemento: [compCsv], cotahist });
    expect(out.funds[0]).toMatchObject({ liquidityMonth: null, avgDailyLiquidity: null });
  });

  describe('the largest property, in % of the revenue (informe trimestral)', () => {
    const run = (rows: string[]) => fiiDataFromCvm({ geral: [geralCsv], complemento: [compCsv], imovel: [IMOVEL_HEAD, ...rows].join('\n') }).funds[0]!;

    it('is the largest share of the latest quarter', () => {
      expect(run([imovel(A, '2026-06-30', '0.9'), imovel(A, '2026-09-30', '0.25'), imovel(A, '2026-09-30', '0.4'), imovel(A, '2026-09-30', '0.35')])).toMatchObject({
        quarterEnd: '2026-09-30',
        topPropertyRevenuePct: 40,
      });
    });

    it('a property left blank makes the largest one unknown (pending)', () => {
      expect(run([imovel(A, '2026-09-30', '0.25'), imovel(A, '2026-09-30', '')])).toMatchObject({ quarterEnd: '2026-09-30', topPropertyRevenuePct: null });
    });

    it('all zero = the fund did not fill it (pending), and an older quarter is never used instead', () => {
      expect(run([imovel(A, '2026-06-30', '0.5'), imovel(A, '2026-09-30', '0'), imovel(A, '2026-09-30', '0')])).toMatchObject({ quarterEnd: '2026-09-30', topPropertyRevenuePct: null });
    });

    it('a fund without properties in the informe (paper) has none', () => {
      expect(run([])).toMatchObject({ quarterEnd: null, topPropertyRevenuePct: null });
    });
  });

  it('reads the administration fee of each month (a blank one stays null)', () => {
    const out = fiiDataFromCvm({ geral: [geralCsv], complemento: [compCsv] });
    expect(out.months[0]).toMatchObject({ adminFee: 0.001 });
    const blank = [COMP_HEAD, comp(A, '2026-10-01').replace(';0.001;', ';;')].join('\n');
    expect(fiiDataFromCvm({ geral: [geralCsv], complemento: [blank] }).months[0]).toMatchObject({ adminFee: null });
  });

  describe('the largest asset of a fund without properties, in % of all its assets (same informe trimestral)', () => {
    const ATIVO_HEAD = 'CNPJ_Fundo_Classe;Data_Referencia;Versao;Tipo;Emissor;Valor';
    const ativo = (ref: string, valor: string) => `${A};${ref};1;CRI/CRA;SECURITIZADORA TESTE;${valor}`;
    const run = (rows: string[]) =>
      fiiDataFromCvm({ geral: [geralCsv], complemento: [compCsv], ativoTrimestral: [ATIVO_HEAD, ...rows].join('\n') }).funds[0]!;

    it('is the largest value over the sum of the values of the latest quarter (an older quarter is never used)', () => {
      expect(run([ativo('2026-06-30', '900'), ativo('2026-09-30', '250'), ativo('2026-09-30', '500'), ativo('2026-09-30', '250')])).toMatchObject({
        assetQuarterEnd: '2026-09-30',
        topAssetPct: 50,
      });
    });

    it('an asset without its value: pending', () => {
      expect(run([ativo('2026-09-30', '250'), ativo('2026-09-30', '')])).toMatchObject({ assetQuarterEnd: '2026-09-30', topAssetPct: null });
    });

    it('a fund with nothing in the file has none', () => {
      expect(run([])).toMatchObject({ assetQuarterEnd: null, topAssetPct: null });
    });
  });
});

describe('liquidityFromCotahist', () => {
  it('adds the volume of the cash market (010) by ISIN and counts the trading days of the file', () => {
    const lines = [
      '00COTAHIST.2026BOVESPA 20261130'.padEnd(245),
      cotahistLine('2026-11-03', 'TEST11', '010', 100_000_000, 'BRTESTCTF000'), // R$ 1.000.000,00
      cotahistLine('2026-11-03', 'TEST11F', '020', 900_000_000, 'BRTESTCTF000'), // fractional market: out
      cotahistLine('2026-11-04', 'TEST11', '010', 50_000_000, 'BRTESTCTF000'),
      cotahistLine('2026-11-05', 'ABCD3', '010', 1, 'BRABCDACNOR1'),
      '99COTAHIST.2026BOVESPA 20261130'.padEnd(245),
    ];
    const out = liquidityFromCotahist(Buffer.from(lines.join('\r\n'), 'latin1'));
    expect(out.month).toBe('2026-11');
    expect(out.tradingDays).toBe(3);
    expect(out.byIsin.get('BRTESTCTF000')).toEqual({ ticker: 'TEST11', volume: 1_500_000 });
    expect(out.byIsin.has('BRABCDACNOR1')).toBe(false); // only FIIs
  });

  it('gives the same result when the file comes in pieces cut in the middle of the lines (read while it unzips)', () => {
    const file = Buffer.from(
      [
        cotahistLine('2026-11-03', 'TEST11', '010', 100_000_000, 'BRTESTCTF000'),
        cotahistLine('2026-11-04', 'TEST11', '010', 50_000_000, 'BRTESTCTF000'),
        cotahistLine('2026-11-05', 'OUTR11', '010', 70_000_000, 'BROUTRCTF000'),
      ].join('\r\n'),
      'latin1',
    );
    const acc = cotahistReader();
    for (let i = 0; i < file.length; i += 97) acc.push(file.subarray(i, i + 97));
    expect(acc.result()).toEqual(liquidityFromCotahist(file));
    expect(acc.result().tradingDays).toBe(3);
  });
});

describe('validateRule', () => {
  it('accepts an indicator of the fixed list, a comparison and a number', () => {
    expect(validateRule({ indicator: 'NET_WORTH', op: '>', limit: 1_000_000_000 })).toEqual({ indicator: 'NET_WORTH', op: '>', limit: 1_000_000_000 });
    expect(INDICATORS).toEqual([
      'NET_WORTH',
      'AVG_DAILY_LIQUIDITY',
      'MONTHS_WITH_INCOME_12M',
      'PRICE_TO_BOOK',
      'FUND_AGE_YEARS',
      'HOLDERS',
      'EQUITY_RETURN_12M',
      'TOP_PROPERTY_REVENUE',
      'ADMIN_FEE_12M',
      'DY_MIN_OVER_AVG_12M',
      'CONCENTRATION_BY_TYPE',
      'DY_12M_ON_PRICE',
      'DY_MINUS_IPCA',
      'VACANCY',
    ]);
  });

  it('refuses anything else', () => {
    expect(() => validateRule({ indicator: 'INVENTED', op: '<', limit: 10 })).toThrow();
    expect(() => validateRule({ indicator: 'HOLDERS', op: '=', limit: 10 })).toThrow();
    expect(() => validateRule({ indicator: 'HOLDERS', op: '>', limit: Number.NaN })).toThrow();
  });
});

describe('evaluateRule', () => {
  const fund: FiiFund = {
    ticker: 'TEST11',
    cnpj: A,
    isin: 'BRTESTCTF000',
    startDate: '2020-12-08',
    quarterEnd: '2026-09-30',
    topPropertyRevenuePct: 40,
    liquidityMonth: '2026-11',
    avgDailyLiquidity: 1_500_000,
    assetQuarterEnd: '2026-09-30',
    topAssetPct: 25,
    vacancy: null,
  };
  const month = (m: string, o: Partial<FiiMonth> = {}): FiiMonth => ({
    ticker: 'TEST11',
    month: m,
    netWorth: 1_300_000_000,
    holders: 12000,
    navPerShare: 100,
    dividendYield: 0.008,
    equityReturn: 0.01,
    adminFee: 0.0008,
    ...o,
  });
  const series = months12.map((d) => month(d.slice(0, 7)));
  const data = (o: { months?: FiiMonth[]; fund?: Partial<FiiFund>; quote?: { close: number; date: string } | null } = {}) => ({
    fund: { ...fund, ...o.fund },
    months: o.months ?? series,
    quote: o.quote === undefined ? { close: 95, date: '2026-12-04' } : o.quote,
    today: '2026-12-07',
  });

  it('DY_12M_ON_PRICE: the income per quota of the 12 informes (DY of the month x book value of the quota) over the quote of the app, in % (carteira L20)', () => {
    // 12 x 0,8% x R$ 100 = R$ 9,60 a quota; at R$ 95 that is 10,105...%; on the book value it would be 9,6%.
    const r = evaluateRule({ indicator: 'DY_12M_ON_PRICE', op: '>=', limit: 10 }, data());
    expect(r).toMatchObject({ yes: true, ref: '2026-10', missing: null });
    expect(r.value).toBeCloseTo(10.1052631, 5);
    // The book value of each month counts: a month at R$ 80 pays 0,8% of R$ 80 in reais.
    const months = [month('2025-11', { navPerShare: 80 }), ...series.slice(1)];
    expect(evaluateRule({ indicator: 'DY_12M_ON_PRICE', op: '>=', limit: 10 }, data({ months })).value).toBeCloseTo(((11 * 0.8 + 0.64) / 95) * 100, 5);
  });

  it('DY_12M_ON_PRICE stays pending when the quotas were split or grouped: in the 12 informes or after the latest one', () => {
    const rule = { indicator: 'DY_12M_ON_PRICE', op: '>=', limit: 10 } as const;
    // A 10:1 split in the window: the book value of a quota falls from R$ 100 to R$ 10.
    const split = [month('2025-11', { navPerShare: 100 }), ...series.slice(1).map((m) => ({ ...m, navPerShare: 10 }))];
    expect(evaluateRule(rule, data({ months: split, quote: { close: 9.5, date: '2026-12-04' } }))).toMatchObject({ yes: null, missing: 'split' });
    // A split after the latest informe: the quote is a third of the book value of the quota.
    expect(evaluateRule(rule, data({ quote: { close: 33, date: '2026-12-04' } }))).toMatchObject({ yes: null, missing: 'split' });
    expect(evaluateRule(rule, data({ quote: { close: 210, date: '2026-12-04' } }))).toMatchObject({ yes: null, missing: 'split' });
    // An ordinary month-to-month move of the book value is not a split.
    const moved = [month('2025-11', { navPerShare: 130 }), ...series.slice(1)];
    expect(evaluateRule(rule, data({ months: moved })).missing).toBeNull();
  });

  it('DY_12M_ON_PRICE stays pending without a quote, with a missing month, a blank yield or book value, or yields zeroed in every month', () => {
    const rule = { indicator: 'DY_12M_ON_PRICE', op: '>=', limit: 10 } as const;
    expect(evaluateRule(rule, data({ quote: null }))).toMatchObject({ yes: null, missing: 'no_quote' });
    expect(evaluateRule(rule, data({ months: series.slice(1) }))).toMatchObject({ yes: null, missing: 'missing_months' });
    expect(evaluateRule(rule, data({ months: [month('2025-11', { dividendYield: null }), ...series.slice(1)] }))).toMatchObject({ yes: null, missing: 'not_filled' });
    expect(evaluateRule(rule, data({ months: [month('2025-11', { navPerShare: null }), ...series.slice(1)] }))).toMatchObject({ yes: null, missing: 'not_filled' });
    expect(evaluateRule(rule, data({ months: series.map((m) => ({ ...m, dividendYield: 0 })) }))).toMatchObject({ yes: null, missing: 'not_filled' });
  });

  it('patrimônio: the latest informe', () => {
    expect(evaluateRule({ indicator: 'NET_WORTH', op: '>', limit: 1e9 }, data())).toEqual({ yes: true, value: 1_300_000_000, ref: '2026-10', missing: null });
    expect(evaluateRule({ indicator: 'NET_WORTH', op: '>', limit: 2e9 }, data()).yes).toBe(false);
  });

  it('a value the fund did not fill in the latest informe is pending, never an older month', () => {
    const months = [...series.slice(0, 11), month('2026-10', { netWorth: null, holders: 0 })];
    expect(evaluateRule({ indicator: 'NET_WORTH', op: '>', limit: 1e9 }, data({ months }))).toMatchObject({ yes: null, ref: '2026-10', missing: 'not_filled' });
    expect(evaluateRule({ indicator: 'HOLDERS', op: '>', limit: 10000 }, data({ months }))).toMatchObject({ yes: null, missing: 'not_filled' });
  });

  it('no informe at all is pending', () => {
    expect(evaluateRule({ indicator: 'NET_WORTH', op: '>', limit: 1 }, { fund: null, months: [], quote: null, today: '2026-12-07' })).toEqual({ yes: null, value: null, ref: null, missing: 'no_data' });
  });

  it('cotistas', () => {
    expect(evaluateRule({ indicator: 'HOLDERS', op: '>', limit: 10000 }, data())).toMatchObject({ yes: true, value: 12000, ref: '2026-10' });
  });

  it('liquidez média diária: the month of the exchange file', () => {
    expect(evaluateRule({ indicator: 'AVG_DAILY_LIQUIDITY', op: '>', limit: 1e6 }, data())).toEqual({ yes: true, value: 1_500_000, ref: '2026-11', missing: null });
    expect(evaluateRule({ indicator: 'AVG_DAILY_LIQUIDITY', op: '>', limit: 1e6 }, data({ fund: { liquidityMonth: null, avgDailyLiquidity: null } })).yes).toBeNull();
  });

  it('P/VP: the quote of the app over the book value of the latest informe', () => {
    expect(evaluateRule({ indicator: 'PRICE_TO_BOOK', op: '<=', limit: 1.05 }, data())).toEqual({ yes: true, value: 0.95, ref: '2026-10', missing: null });
    expect(evaluateRule({ indicator: 'PRICE_TO_BOOK', op: '<=', limit: 1.05 }, data({ quote: null }))).toMatchObject({ yes: null, missing: 'no_quote' });
  });

  it('idade do fundo, in years since it started', () => {
    expect(evaluateRule({ indicator: 'FUND_AGE_YEARS', op: '>', limit: 5 }, data())).toMatchObject({ yes: true, ref: '2026-10' });
    expect(evaluateRule({ indicator: 'FUND_AGE_YEARS', op: '>', limit: 5 }, data({ fund: { startDate: '2021-12-08' } })).yes).toBe(false);
    expect(evaluateRule({ indicator: 'FUND_AGE_YEARS', op: '>', limit: 5 }, data({ fund: { startDate: null } }))).toMatchObject({ yes: null, missing: 'not_filled' });
  });

  describe('rendimento nos últimos 12 meses', () => {
    const rule = { indicator: 'MONTHS_WITH_INCOME_12M', op: '>=', limit: 12 } as const;

    it('counts the months with a yield above zero', () => {
      expect(evaluateRule(rule, data())).toEqual({ yes: true, value: 12, ref: '2026-10', missing: null });
      const months = series.map((m, i) => (i === 4 ? { ...m, dividendYield: 0 } : m));
      expect(evaluateRule(rule, data({ months }))).toMatchObject({ yes: false, value: 11 });
    });

    it('zero in every month = the fund did not fill it: pending, never "no"', () => {
      const months = series.map((m) => ({ ...m, dividendYield: 0 }));
      expect(evaluateRule(rule, data({ months }))).toMatchObject({ yes: null, missing: 'not_filled' });
    });

    it('fewer than twelve informes in a row is pending', () => {
      expect(evaluateRule(rule, data({ months: series.slice(1) }))).toMatchObject({ yes: null, missing: 'missing_months' });
      const gap = series.filter((_, i) => i !== 5);
      expect(evaluateRule(rule, data({ months: gap }))).toMatchObject({ yes: null, missing: 'missing_months' });
    });
  });

  describe('rentabilidade patrimonial em 12 meses (%)', () => {
    const rule = { indicator: 'EQUITY_RETURN_12M', op: '>', limit: 0 } as const;

    it('compounds the twelve months', () => {
      const r = evaluateRule(rule, data());
      expect(r.yes).toBe(true);
      expect(r.value).toBeCloseTo((1.01 ** 12 - 1) * 100, 6);
    });

    it('a negative year answers "no"', () => {
      const months = series.map((m) => ({ ...m, equityReturn: -0.01 }));
      expect(evaluateRule(rule, data({ months })).yes).toBe(false);
    });

    it('zero in every month, or a blank month, is pending', () => {
      expect(evaluateRule(rule, data({ months: series.map((m) => ({ ...m, equityReturn: 0 })) }))).toMatchObject({ yes: null, missing: 'not_filled' });
      expect(evaluateRule(rule, data({ months: series.map((m, i) => (i === 3 ? { ...m, equityReturn: null } : m)) }))).toMatchObject({ yes: null, missing: 'not_filled' });
    });
  });

  it('maior imóvel em % da receita: the latest quarter, pending when not filled', () => {
    expect(evaluateRule({ indicator: 'TOP_PROPERTY_REVENUE', op: '<=', limit: 30 }, data())).toEqual({ yes: false, value: 40, ref: '2026-09-30', missing: null });
    expect(evaluateRule({ indicator: 'TOP_PROPERTY_REVENUE', op: '<=', limit: 30 }, data({ fund: { topPropertyRevenuePct: null } }))).toMatchObject({ yes: null, missing: 'not_filled' });
    expect(evaluateRule({ indicator: 'TOP_PROPERTY_REVENUE', op: '<=', limit: 30 }, data({ fund: { quarterEnd: null, topPropertyRevenuePct: null } }))).toMatchObject({ yes: null, missing: 'no_data' });
  });

  describe('despesa com taxa de administração em 12 meses (% do patrimônio, soma dos meses)', () => {
    const rule = { indicator: 'ADMIN_FEE_12M', op: '<=', limit: 1 } as const;

    it('adds the twelve months', () => {
      const r = evaluateRule(rule, data());
      expect(r).toMatchObject({ yes: true, ref: '2026-10', missing: null });
      expect(r.value).toBeCloseTo(0.96, 8);
      expect(evaluateRule(rule, data({ months: series.map((m) => ({ ...m, adminFee: 0.001 })) })).yes).toBe(false);
    });

    it('a blank month, zero in every month or fewer than twelve informes: pending', () => {
      expect(evaluateRule(rule, data({ months: series.map((m, i) => (i === 2 ? { ...m, adminFee: null } : m)) }))).toMatchObject({ yes: null, missing: 'not_filled' });
      expect(evaluateRule(rule, data({ months: series.map((m) => ({ ...m, adminFee: 0 })) }))).toMatchObject({ yes: null, missing: 'not_filled' });
      expect(evaluateRule(rule, data({ months: series.slice(2) }))).toMatchObject({ yes: null, missing: 'missing_months' });
    });
  });

  describe('menor dividend yield dos 12 meses em % da média do período', () => {
    const rule = { indicator: 'DY_MIN_OVER_AVG_12M', op: '>=', limit: 80 } as const;

    it('is the lowest month over the average', () => {
      const months = series.map((m, i) => ({ ...m, dividendYield: i === 0 ? 0.006 : 0.008 })); // average 0.0078333
      const r = evaluateRule(rule, data({ months }));
      expect(r.value).toBeCloseTo((0.006 / (0.094 / 12)) * 100, 6);
      expect(r.yes).toBe(false);
      expect(evaluateRule(rule, data()).value).toBeCloseTo(100, 8);
    });

    it('zero in every month or a blank month: pending', () => {
      expect(evaluateRule(rule, data({ months: series.map((m) => ({ ...m, dividendYield: 0 })) }))).toMatchObject({ yes: null, missing: 'not_filled' });
      expect(evaluateRule(rule, data({ months: series.map((m, i) => (i === 7 ? { ...m, dividendYield: null } : m)) }))).toMatchObject({ yes: null, missing: 'not_filled' });
    });
  });

  describe('concentração conforme o tipo do fundo (informe trimestral)', () => {
    const rule = { indicator: 'CONCENTRATION_BY_TYPE', op: '<=', limit: 30 } as const;

    it('a fund with properties in the latest quarter: its largest property in % of the revenue', () => {
      expect(evaluateRule(rule, data({ fund: { quarterEnd: '2026-09-30', topPropertyRevenuePct: 40, assetQuarterEnd: '2026-09-30', topAssetPct: 10 } }))).toEqual({
        yes: false,
        value: 40,
        ref: '2026-09-30',
        missing: null,
        basis: 'property_revenue',
      });
      expect(evaluateRule(rule, data({ fund: { quarterEnd: '2026-09-30', topPropertyRevenuePct: null } }))).toMatchObject({ yes: null, missing: 'not_filled', basis: 'property_revenue' });
    });

    it('a fund without properties in the latest quarter: its largest asset in % of all its assets', () => {
      expect(evaluateRule(rule, data({ fund: { quarterEnd: null, topPropertyRevenuePct: null, assetQuarterEnd: '2026-09-30', topAssetPct: 25 } }))).toEqual({
        yes: true,
        value: 25,
        ref: '2026-09-30',
        missing: null,
        basis: 'asset_share',
      });
      // Properties only in an older quarter: the fund has none now.
      expect(evaluateRule(rule, data({ fund: { quarterEnd: '2026-06-30', topPropertyRevenuePct: 90, assetQuarterEnd: '2026-09-30', topAssetPct: 25 } })).value).toBe(25);
      expect(evaluateRule(rule, data({ fund: { quarterEnd: null, topPropertyRevenuePct: null, assetQuarterEnd: '2026-09-30', topAssetPct: null } }))).toMatchObject({ yes: null, missing: 'not_filled', basis: 'asset_share' });
    });

    it('nothing in the informe trimestral: pending', () => {
      expect(evaluateRule(rule, data({ fund: { quarterEnd: null, topPropertyRevenuePct: null, assetQuarterEnd: null, topAssetPct: null } }))).toMatchObject({ yes: null, missing: 'no_data' });
    });
  });

  it('every comparison', () => {
    const at = (op: '>=' | '<=' | '>' | '<') => evaluateRule({ indicator: 'HOLDERS', op, limit: 12000 }, data()).yes;
    expect([at('>='), at('<='), at('>'), at('<')]).toEqual([true, true, false, false]);
  });
});

describe('resolveAnswer', () => {
  const auto = { yes: true, value: 1, ref: '2026-10', missing: null };
  const pending = { yes: null, value: null, ref: null, missing: 'no_data' as const };

  it('a question without a rule is the manual answer, as before', () => {
    expect(resolveAnswer({ auto: null, manual: { yes: false, autoRef: null } })).toEqual({ yes: false, origin: 'MANUAL' });
    expect(resolveAnswer({ auto: null, manual: null })).toEqual({ yes: null, origin: null });
  });

  it('with a rule and data, the data answers', () => {
    expect(resolveAnswer({ auto, manual: null })).toEqual({ yes: true, origin: 'AUTO' });
  });

  it('the user may change an automatic answer; it lasts until the next informe', () => {
    expect(resolveAnswer({ auto, manual: { yes: false, autoRef: '2026-10' } })).toEqual({ yes: false, origin: 'MANUAL' });
    expect(resolveAnswer({ auto: { ...auto, ref: '2026-11' }, manual: { yes: false, autoRef: '2026-10' } })).toEqual({ yes: true, origin: 'AUTO' });
  });

  it('without data the manual answer stays (the data never makes an answer less exact)', () => {
    expect(resolveAnswer({ auto: pending, manual: { yes: true, autoRef: null } })).toEqual({ yes: true, origin: 'MANUAL' });
    expect(resolveAnswer({ auto: pending, manual: null })).toEqual({ yes: null, origin: null });
  });
});

describe('answerQuestions', () => {
  const months = Array.from({ length: 12 }, (_, i) => ({
    ticker: 'TEST11',
    month: new Date(Date.UTC(2025, 10 + i, 1)).toISOString().slice(0, 7),
    netWorth: 1_300_000_000,
    holders: 12000,
    navPerShare: 100,
    dividendYield: 0.008,
    equityReturn: 0.01,
    adminFee: 0.001,
  }));
  const data = { fund: null, months, quote: null, today: '2026-12-07' };
  const questions = [
    { id: 'q1', rule: { indicator: 'NET_WORTH', op: '>', limit: 1e9 } as const },
    { id: 'q2', rule: null },
    { id: 'q3', rule: { indicator: 'PRICE_TO_BOOK', op: '<=', limit: 1.05 } as const },
  ];

  it('answers each question by its rule, keeps the manual ones and says where each answer came from', () => {
    const manual = new Map([['q2', { yes: true, autoRef: null }]]);
    expect(answerQuestions(questions, manual, data)).toEqual([
      { id: 'q1', yes: true, origin: 'AUTO', auto: { yes: true, value: 1_300_000_000, ref: '2026-10', missing: null } },
      { id: 'q2', yes: true, origin: 'MANUAL', auto: null },
      { id: 'q3', yes: null, origin: null, auto: { yes: null, value: null, ref: '2026-10', missing: 'no_quote' } },
    ]);
  });

  it('an asset without public data (not a FII) leaves the rules pending', () => {
    expect(answerQuestions([questions[0]!], new Map(), null)).toEqual([{ id: 'q1', yes: null, origin: null, auto: { yes: null, value: null, ref: null, missing: 'no_data' } }]);
  });
});
