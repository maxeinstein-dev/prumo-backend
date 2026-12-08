import { describe, expect, it } from 'vitest';
import { MAX_STUDY_ASSETS, validateStudyAsset } from './study.js';

// Carteira L20: the user types the ticker of an asset to study. The app brings no list, search or suggestion of funds:
// it only checks the shape of what was typed. Invented tickers.

describe('validateStudyAsset', () => {
  it('takes a ticker of the B3 (four letters and one or two digits), trimmed and in capitals', () => {
    expect(validateStudyAsset({ ticker: ' estu11 ', assetClass: 'REAL_ESTATE_FUND' })).toEqual({ ticker: 'ESTU11', assetClass: 'REAL_ESTATE_FUND', name: 'ESTU11' });
    expect(validateStudyAsset({ ticker: 'TEST4', assetClass: 'STOCK', name: '  Empresa Teste ' })).toEqual({ ticker: 'TEST4', assetClass: 'STOCK', name: 'Empresa Teste' });
  });

  it('refuses what is not a ticker', () => {
    for (const ticker of ['', 'TES11', 'TESTE11', 'TEST', 'TEST123', 'TEST11F', 'TE$T11']) {
      expect(() => validateStudyAsset({ ticker, assetClass: 'REAL_ESTATE_FUND' })).toThrow(/ticker/i);
    }
  });

  it('only FIIs and stocks', () => {
    expect(() => validateStudyAsset({ ticker: 'TEST11', assetClass: 'FIXED_INCOME' as never })).toThrow(/FII|stock/i);
  });

  it('a name has at most 120 characters', () => {
    expect(() => validateStudyAsset({ ticker: 'TEST11', assetClass: 'REAL_ESTATE_FUND', name: 'x'.repeat(121) })).toThrow(/120/);
  });

  it('at most 20 per person', () => {
    expect(MAX_STUDY_ASSETS).toBe(20);
  });
});
