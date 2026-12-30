import { describe, expect, it } from 'vitest';
import { appliesToType, focusOf } from './analysis.js';
import { evaluateRule, fiiDataFromCvm, validateRule, type FiiFund } from './fii-data.js';

/**
 * Graham e Gordon 07: the physical vacancy of a FII of properties, from the informe trimestral of the CVM. A filing that
 * does not hold together leaves the fund without data, never with a wrong number. Invented funds only.
 */

const A = '11.111.111/0001-11';
const GERAL = [
  'CNPJ_Fundo_Classe;Data_Referencia;Versao;Data_Funcionamento;Codigo_ISIN;Mercado_Negociacao_Bolsa',
  `${A};2026-10-01;1;2015-03-10;BRTESTCTF000;S`,
].join('\n');
const COMP = 'CNPJ_Fundo_Classe;Data_Referencia;Versao;Patrimonio_Liquido';
const HEAD = 'CNPJ_Fundo_Classe;Data_Referencia;Versao;Classe;Nome_Imovel;Area;Percentual_Vacancia;Percentual_Receitas_FII';
const RENT = 'Imóveis para renda acabados';

interface Property {
  name?: string;
  area?: string;
  vacancy?: string;
  revenue?: string;
  ref?: string;
  versao?: string;
  classe?: string;
}
let n = 0;
const row = (p: Property) =>
  [A, p.ref ?? '2026-09-30', p.versao ?? '1', p.classe ?? RENT, p.name ?? `Galpão ${++n}`, p.area ?? '1000', p.vacancy ?? '0', p.revenue ?? '0.5'].join(';');
const csv = (rows: Property[]) => [HEAD, ...rows.map(row)].join('\n');
const vacancy = (rows: Property[], before?: Property[]) =>
  fiiDataFromCvm({ geral: [GERAL], complemento: [COMP], imovel: csv(rows), imovelBefore: before && csv(before) }).funds[0]!.vacancy;

describe('the vacancy of a fund', () => {
  it('is weighted by the area: 10% of 3,000 m² and 50% of 1,000 m² = 20%, not 30%', () => {
    expect(vacancy([{ area: '3000', vacancy: '0.1' }, { area: '1000', vacancy: '0.5' }])).toEqual({
      quarterEnd: '2026-09-30', pct: 20, missing: null, emptyCount: 0, emptyPoints: 0,
    });
  });

  it('reads the latest quarter and its highest version', () => {
    expect(vacancy([{ ref: '2026-06-30', vacancy: '0.9', revenue: '0' }, { vacancy: '0.4', revenue: '1' }, { vacancy: '0.1', revenue: '1', versao: '2' }])).toMatchObject({ pct: 10 });
  });

  it('only finished properties for rent count: not the ones under construction or for sale', () => {
    expect(
      vacancy([{ vacancy: '0.1', revenue: '1' }, { classe: 'Imóveis para renda em obras', vacancy: '1' }, { classe: 'Imóveis para venda acabados', area: '', vacancy: '' }]),
    ).toMatchObject({ pct: 10, missing: null });
    expect(vacancy([{ classe: 'Imóveis para venda acabados' }])).toBeNull();
    expect(vacancy([])).toBeNull();
  });

  it('an almost empty property without revenue counts, and is told apart', () => {
    expect(vacancy([{ area: '3000', vacancy: '0.12', revenue: '0.9' }, { area: '1000', vacancy: '1', revenue: '0' }])).toMatchObject({ pct: 34, emptyCount: 1, emptyPoints: 25 });
  });

  it('nothing vacant is a number: 0%', () => {
    expect(vacancy([{}, {}])).toMatchObject({ pct: 0, missing: null });
  });

  const noData = (missing: string, rows: Property[], before?: Property[]) =>
    expect(vacancy(rows, before)).toEqual({ quarterEnd: '2026-09-30', pct: null, missing, emptyCount: 0, emptyPoints: 0 });

  it('a blank area, vacancy or revenue, or no revenue at all: not filled', () => {
    noData('not_filled', [{}, { area: '' }]);
    noData('not_filled', [{}, { vacancy: '' }]);
    noData('not_filled', [{}, { revenue: '' }]);
    noData('not_filled', [{ revenue: '0' }, { revenue: '0' }]);
  });

  it('properties with less than half of the revenue of the fund: only part of the list', () => {
    noData('partial_list', [{ revenue: '0.2' }, { revenue: '0.29' }]);
    expect(vacancy([{ revenue: '0.2' }, { revenue: '0.3' }])).toMatchObject({ missing: null });
  });

  it('numbers that do not hold together: an impossible area, a vacancy above 100%, revenue above 110%', () => {
    noData('incoherent', [{}, { area: '0' }]);
    noData('incoherent', [{}, { area: '1' }]);
    noData('incoherent', [{}, { area: '500001' }]);
    noData('incoherent', [{}, { vacancy: '1.2' }]);
    noData('incoherent', [{ revenue: '1' }, { revenue: '1' }]);
    expect(vacancy([{}, { area: '500000' }])).toMatchObject({ missing: null });
  });

  it('almost empty properties that bring 5% or more of the revenue: the occupancy was filed as the vacancy', () => {
    noData('incoherent', [{ vacancy: '0.95', revenue: '0.5' }, { vacancy: '0.97', revenue: '0.4' }]);
    noData('incoherent', [{ revenue: '0.9' }, { vacancy: '0.8', revenue: '0.05' }]);
    // Left by the tenant during the quarter: a little revenue is not a mistake.
    expect(vacancy([{ revenue: '0.9' }, { vacancy: '1', revenue: '0.04' }])).toMatchObject({ pct: 50, missing: null });
  });

  describe('the area of the same property against the quarter before', () => {
    it('changed by half or more: incoherent, also when the quarter before is in the file of the year before', () => {
      noData('incoherent', [{ ref: '2026-06-30', name: 'Torre Sul', area: '1000' }, { name: 'Torre Sul', area: '1500', revenue: '1' }]);
      noData('incoherent', [{ name: 'Torre Sul', area: '1000', revenue: '1' }], [{ ref: '2025-12-31', name: 'Torre Sul', area: '9000' }]);
    });
    it('a small change, another property or a repeated name says nothing', () => {
      expect(vacancy([{ ref: '2026-06-30', name: 'Torre Sul', area: '1000' }, { name: 'Torre Sul', area: '1400', revenue: '1' }])).toMatchObject({ missing: null });
      expect(vacancy([{ ref: '2026-06-30', name: 'Torre Norte', area: '9000' }, { name: 'Torre Sul', area: '1000', revenue: '1' }])).toMatchObject({ missing: null });
      const floors = [{ name: 'Torre Sul', area: '1000' }, { name: 'Torre Sul', area: '9000' }];
      expect(vacancy([...floors.map((f) => ({ ...f, ref: '2026-06-30' })), ...floors])).toMatchObject({ missing: null });
    });
  });

  it('a fund not yet in the file of the new year keeps the last quarter of the year before', () => {
    expect(vacancy([], [{ ref: '2025-12-31', vacancy: '0.1', revenue: '1' }])).toMatchObject({ quarterEnd: '2025-12-31', pct: 10 });
  });
});

describe('VACANCY as an indicator of a question', () => {
  const rule = { indicator: 'VACANCY', op: '<=', limit: 10 } as const;
  const answer = (v: Partial<NonNullable<FiiFund['vacancy']>> | null, today = '2026-12-30') =>
    evaluateRule(rule, {
      fund: { vacancy: v && { quarterEnd: '2026-09-30', pct: 8, missing: null, emptyCount: 0, emptyPoints: 0, ...v } } as FiiFund,
      months: [], quote: null, today,
    });

  it('is offered to the FIIs, and answers with the number and its quarter', () => {
    expect(validateRule(rule)).toEqual(rule);
    expect(() => validateRule(rule, 'STOCK')).toThrow();
    expect(answer({})).toEqual({ yes: true, value: 8, ref: '2026-09-30', missing: null });
    expect(answer({ pct: 11 })).toMatchObject({ yes: false });
    expect(answer({ pct: 0 })).toMatchObject({ yes: true, value: 0 });
  });

  it('without a number it is pending, with the reason: never "no"', () => {
    for (const missing of ['not_filled', 'partial_list', 'incoherent'] as const) expect(answer({ pct: null, missing })).toEqual({ yes: null, value: null, ref: '2026-09-30', missing });
    expect(answer(null)).toEqual({ yes: null, value: null, ref: null, missing: 'no_data' });
  });

  it('an informe older than 200 days is pending', () => {
    expect(answer({}, '2027-04-18')).toMatchObject({ yes: true });
    expect(answer({}, '2027-04-19')).toEqual({ yes: null, value: null, ref: '2026-09-30', missing: 'old_report' });
  });

  it('does not serve a fund of receivables, and is not what a fund of properties looks at first', () => {
    expect(appliesToType('VACANCY', 'FII_CREDIT')).toBe(false);
    expect(appliesToType('VACANCY', 'FII_PROPERTY')).toBe(true);
    expect(focusOf('FII_PROPERTY')).not.toContain('VACANCY');
  });
});
