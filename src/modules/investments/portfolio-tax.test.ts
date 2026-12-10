import { describe, expect, it } from 'vitest';

import type { CalcMovement, MovementType } from './investments.calc.js';
import { darfEstimates, fixedIncomeTax, lastBusinessDayOfMonth, productOf, type TaxRate } from './portfolio-tax.js';
import { SEEDED_TAX_RATES as RATES, taxRate as rate } from './tax-rates.fixture.js';

// Invented data only. RATES are the rows the migration seeds (tax-rates.migration.test.ts pins the two together).
let seq = 0;
const mv = (type: MovementType, date: string, amountCents: number, quantity: number | null = null): CalcMovement => ({
  id: `m${++seq}`,
  type,
  date,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
  quantity,
  amountCents,
});

const ASOF = '2026-12-07';
const daysBefore = (n: number): string => new Date(Date.parse(`${ASOF}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

describe('fixedIncomeTax: IR regressivo sobre o rendimento, pelo prazo de cada aplicação', () => {
  it('spec 10.4: CDB de R$ 1.000 aplicado há 200 dias com R$ 100 de rendimento tem IR estimado de R$ 20 (20%)', () => {
    const tax = fixedIncomeTax({ name: 'CDB Banco Exemplo', movements: [mv('OPENING', daysBefore(200), 100_000)], valueCents: 110_000, costCents: 100_000 }, RATES, ASOF);
    expect(tax).toEqual({ estimatedCents: 2_000, ratePct: 20, days: 200, exempt: false, nextRate: { date: daysBefore(200 - 361), ratePct: 17.5 } });
  });

  it('a próxima alíquota só aparece se o título ainda não tiver vencido nessa data', () => {
    const cdb = (maturityDate: string | null) =>
      fixedIncomeTax({ name: 'CDB Exemplo', maturityDate, movements: [mv('OPENING', daysBefore(311), 100_000)], valueCents: 110_000, costCents: 100_000 }, RATES, ASOF);
    // a faixa de 17,5% começaria 50 dias depois de hoje; o título vence em 28 dias: não há próxima alíquota
    expect(cdb(daysBefore(-28))!.nextRate).toBeNull();
    expect(cdb(daysBefore(-28))!.estimatedCents).toBe(2_000);
    // vence depois da troca: a troca aparece
    expect(cdb(daysBefore(-120))!.nextRate).toEqual({ date: daysBefore(-50), ratePct: 17.5 });
    // sem vencimento cadastrado: como antes
    expect(cdb(null)!.nextRate).toEqual({ date: daysBefore(-50), ratePct: 17.5 });
  });

  it('LCA e LCI dão zero (isentas para pessoa física)', () => {
    const lca = fixedIncomeTax({ name: 'LCA Banco Verde', movements: [mv('OPENING', daysBefore(200), 100_000)], valueCents: 110_000, costCents: 100_000 }, RATES, ASOF);
    expect(lca).toEqual({ estimatedCents: 0, ratePct: 0, days: 200, exempt: true, nextRate: null });
    expect(productOf('lci banco azul')).toBe('LCI');
    expect(productOf('CDB Banco Azul')).toBeNull();
    // a word containing the letters is not the product
    expect(productOf('Placa Investimentos')).toBeNull();
    // the name written out, with or without accents, and CRI and CRA (also exempt for individuals)
    expect(productOf('Letra de Crédito do Agronegócio Banco X')).toBe('LCA');
    expect(productOf('LETRA DE CREDITO IMOBILIARIO 2028')).toBe('LCI');
    expect(productOf('CRA Empresa Exemplo')).toBe('CRA');
    expect(productOf('cri exemplo ipca')).toBe('CRI');
    expect(productOf('Cristal Renda')).toBeNull();
    const cra = fixedIncomeTax({ name: 'CRA Empresa Exemplo', movements: [mv('OPENING', daysBefore(200), 100_000)], valueCents: 110_000, costCents: 100_000 }, RATES, ASOF);
    expect(cra).toMatchObject({ estimatedCents: 0, exempt: true });
  });

  it('a troca de alíquota numa data nova vale só a partir dela', () => {
    const newLaw = [
      ...RATES.map((r) => (r.rule === 'IR_FIXED_INCOME' && r.product === null ? { ...r, validTo: '2027-01-31' } : r)),
      rate({ rule: 'IR_FIXED_INCOME', ratePct: 17.5, minDays: 0, validFrom: '2027-02-01' }),
    ];
    const cdb = (asOf: string) =>
      fixedIncomeTax({ name: 'CDB Exemplo', movements: [mv('OPENING', '2026-10-01', 100_000)], valueCents: 110_000, costCents: 100_000 }, newLaw, asOf);
    expect(cdb('2027-01-31')!.estimatedCents).toBe(2_250); // 122 dias, 22,5% da tabela antiga
    expect(cdb('2027-02-01')!.estimatedCents).toBe(1_750); // a nova, de 17,5%, a partir do dia dela
  });

  it('aplicações em datas diferentes contam cada uma pelo seu prazo (rendimento dividido por valor × dias)', () => {
    // R$ 1.000 há 400 dias (17,5%) e R$ 1.000 há 100 dias (22,5%): o rendimento de R$ 250 se divide 4 para 1.
    const tax = fixedIncomeTax(
      { name: 'CDB Exemplo', movements: [mv('OPENING', daysBefore(400), 100_000), mv('BUY', daysBefore(100), 100_000)], valueCents: 225_000, costCents: 200_000 },
      RATES,
      ASOF,
    );
    // 200,00 x 17,5% = 35,00 ; 50,00 x 22,5% = 11,25
    expect(tax).toEqual({ estimatedCents: 4_625, ratePct: null, days: null, exempt: false, nextRate: null });
  });

  it('um resgate consome as aplicações mais antigas primeiro', () => {
    const tax = fixedIncomeTax(
      {
        name: 'CDB Exemplo',
        movements: [mv('OPENING', daysBefore(400), 100_000), mv('BUY', daysBefore(100), 100_000), mv('SELL', daysBefore(50), 100_000)],
        valueCents: 105_000,
        costCents: 100_000,
      },
      RATES,
      ASOF,
    );
    // sobra só a aplicação de 100 dias: 50,00 x 22,5%
    expect(tax!.estimatedCents).toBe(1_125);
    expect(tax!.days).toBe(100);
  });

  it('antes de 30 dias o IOF sai primeiro do rendimento, e o IR incide sobre o que sobra', () => {
    const tax = fixedIncomeTax({ name: 'CDB Exemplo', movements: [mv('OPENING', daysBefore(10), 100_000)], valueCents: 101_000, costCents: 100_000 }, RATES, ASOF);
    // IOF de 10 dias = 66% de 10,00 = 6,60 ; IR 22,5% de 3,40 = 0,765 -> 0,77
    expect(tax!.estimatedCents).toBe(660 + 77);
  });

  it('sem rendimento (ou com perda) o IR é zero; os juros já pagos não entram (o IR deles já foi retido)', () => {
    const loss = fixedIncomeTax({ name: 'CDB Exemplo', movements: [mv('OPENING', daysBefore(200), 100_000)], valueCents: 99_000, costCents: 100_000 }, RATES, ASOF);
    expect(loss!.estimatedCents).toBe(0);
    const paid = fixedIncomeTax(
      { name: 'CDB Exemplo', movements: [mv('OPENING', daysBefore(200), 100_000), mv('INCOME', daysBefore(20), 5_000)], valueCents: 101_000, costCents: 100_000 },
      RATES,
      ASOF,
    );
    expect(paid!.estimatedCents).toBe(200);
  });

  it('sem linha de tabela vigente na data não inventa alíquota: devolve null', () => {
    const tax = fixedIncomeTax({ name: 'CDB Exemplo', movements: [mv('OPENING', '2004-06-01', 100_000)], valueCents: 110_000, costCents: 100_000 }, RATES, '2004-12-01');
    expect(tax).toBeNull();
  });
});

describe('lastBusinessDayOfMonth', () => {
  it('pula fim de semana, feriado e o 31/12 (sem expediente bancário)', () => {
    expect(lastBusinessDayOfMonth('2026-12')).toBe('2026-12-30');
    expect(lastBusinessDayOfMonth('2027-01')).toBe('2027-01-29'); // 30 e 31 são sábado e domingo
    expect(lastBusinessDayOfMonth('2026-05')).toBe('2026-05-29'); // 30 e 31 são fim de semana
  });
});

describe('darfEstimates: vendas com ganho, DARF até o último dia útil do mês seguinte', () => {
  const fii = (movements: CalcMovement[]) => ({ kind: 'STOCK_EXCHANGE' as const, assetClass: 'REAL_ESTATE_FUND' as const, ticker: 'DEMO11', movements });
  const stock = (ticker: string, movements: CalcMovement[]) => ({ kind: 'STOCK_EXCHANGE' as const, assetClass: 'STOCK' as const, ticker, movements });

  it('venda de cota de FII com ganho: 20% do ganho, sobre o preço médio', () => {
    const darf = darfEstimates([fii([mv('OPENING', '2026-01-10', 100_000, 10), mv('BUY', '2026-02-10', 120_000, 10), mv('SELL', '2026-11-20', 66_000, 5)])], RATES, ASOF);
    // preço médio 110,00; 5 cotas custam 550,00; ganho 110,00; 20% = 22,00
    expect(darf).toEqual([{ month: '2026-11', dueDate: '2026-12-30', amountCents: 2_200, gainCents: 11_000, tickers: ['DEMO11'] }]);
  });

  it('ações: vendas de até R$ 20 mil no mês são isentas; acima, 15% do ganho', () => {
    const under = darfEstimates([stock('DEMO3', [mv('OPENING', '2026-01-10', 1_000_000, 100), mv('SELL', '2026-12-02', 1_500_000, 100)])], RATES, ASOF);
    expect(under).toEqual([]);
    const over = darfEstimates([stock('DEMO3', [mv('OPENING', '2026-01-10', 2_000_000, 200), mv('SELL', '2026-12-02', 2_500_000, 200)])], RATES, ASOF);
    expect(over).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 75_000, gainCents: 500_000, tickers: ['DEMO3'] }]);
  });

  it('perda e ganho no mesmo mês se compensam; FII e ações somam no mesmo DARF', () => {
    const darf = darfEstimates(
      [
        fii([mv('OPENING', '2026-01-10', 100_000, 10), mv('SELL', '2026-12-03', 60_000, 5)]), // ganho 100,00
        { ...fii([mv('OPENING', '2026-01-10', 100_000, 10), mv('SELL', '2026-12-04', 45_000, 5)]), ticker: 'OUTR11' }, // perda 50,00
        stock('DEMO3', [mv('OPENING', '2026-01-10', 2_000_000, 200), mv('SELL', '2026-12-02', 2_100_000, 200)]), // ganho 1.000,00
      ],
      RATES,
      ASOF,
    );
    // FII: 50,00 x 20% = 10,00 ; ações: 1.000,00 x 15% = 150,00
    expect(darf).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 16_000, gainCents: 105_000, tickers: ['DEMO11', 'OUTR11', 'DEMO3'] }]);
  });

  const etf = (movements: CalcMovement[], assetClass: 'ETF' | 'BDR' = 'ETF') => ({ kind: 'STOCK_EXCHANGE' as const, assetClass, ticker: 'DEMO11', movements });
  const coin = (movements: CalcMovement[]) => ({ kind: 'CRYPTO' as const, assetClass: 'CRYPTO' as const, ticker: 'BTC', movements });

  it('ETF e BDR: venda de R$ 15 mil com ganho paga 15%, sem a isenção de R$ 20 mil das ações', () => {
    for (const cls of ['ETF', 'BDR'] as const) {
      const darf = darfEstimates([etf([mv('OPENING', '2026-01-10', 1_200_000, 100), mv('SELL', '2026-12-02', 1_500_000, 100)], cls)], RATES, ASOF);
      expect(darf).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 45_000, gainCents: 300_000, tickers: ['DEMO11'] }]);
    }
  });

  it('ETF: a perda do mês abate o ganho do ETF, mas não o do BDR (cada regra por si)', () => {
    const darf = darfEstimates(
      [
        etf([mv('OPENING', '2026-01-10', 1_000_000, 100), mv('SELL', '2026-12-02', 1_100_000, 100)]), // ganho 1.000,00
        { ...etf([mv('OPENING', '2026-01-10', 500_000, 50), mv('SELL', '2026-12-03', 450_000, 50)]), ticker: 'OUTR11' }, // perda 500,00
        etf([mv('OPENING', '2026-01-10', 500_000, 50), mv('SELL', '2026-12-04', 450_000, 50)], 'BDR'), // perda de BDR: não abate o ETF
      ],
      RATES,
      ASOF,
    );
    expect(darf).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 7_500, gainCents: 50_000, tickers: ['DEMO11', 'OUTR11'] }]);
  });

  it('cripto: R$ 30 mil vendidos no mês são isentos; R$ 40 mil com R$ 4 mil de ganho pagam R$ 600', () => {
    expect(darfEstimates([coin([mv('OPENING', '2026-01-10', 2_500_000, 1), mv('SELL', '2026-12-02', 3_000_000, 1)])], RATES, ASOF)).toEqual([]);
    expect(darfEstimates([coin([mv('OPENING', '2026-01-10', 3_600_000, 1), mv('SELL', '2026-12-02', 4_000_000, 1)])], RATES, ASOF)).toEqual([
      { month: '2026-12', dueDate: '2027-01-29', amountCents: 60_000, gainCents: 400_000, tickers: ['BTC'] },
    ]);
  });

  it('cripto: o limite de R$ 35 mil soma as vendas de todas as moedas do mês, e passou dele todo o ganho é tributado', () => {
    const eth = { ...coin([mv('OPENING', '2026-01-10', 1_000_000, 10), mv('SELL', '2026-12-05', 2_000_000, 10)]), ticker: 'ETH' }; // vende 20 mil, ganho 10 mil
    const btc = coin([mv('OPENING', '2026-01-10', 1_000_000, 1), mv('SELL', '2026-12-03', 1_600_000, 1)]); // vende 16 mil, ganho 6 mil
    // 36 mil no mês, acima de 35 mil: 15% de 16 mil
    expect(darfEstimates([btc, eth], RATES, ASOF)).toEqual([{ month: '2026-12', dueDate: '2027-01-29', amountCents: 240_000, gainCents: 1_600_000, tickers: ['BTC', 'ETH'] }]);
  });

  it('só os meses cujo DARF ainda não venceu; renda fixa não entra (IR retido na fonte)', () => {
    const darf = darfEstimates(
      [
        fii([mv('OPENING', '2026-01-10', 100_000, 10), mv('SELL', '2026-10-10', 60_000, 5)]), // venceu em 30/11
        { kind: 'FIXED_INCOME' as const, assetClass: 'FIXED_INCOME' as const, ticker: null, movements: [mv('OPENING', '2026-01-10', 100_000), mv('SELL', '2026-12-01', 120_000)] },
      ],
      RATES,
      ASOF,
    );
    expect(darf).toEqual([]);
  });
});
