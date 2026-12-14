import { describe, expect, it } from 'vitest';
import { yieldReadingOf } from './capture-yield.js';

/** Auto-confirmation of yields: which readings are a yield (pure). Invented values only. */
const at = new Date('2026-12-14T04:10:00.000Z');
const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('yieldReadingOf', () => {
  it('reads the daily yield draft of the Open Finance (savings) with its own account and day', () => {
    const got = yieldReadingOf({
      package: 'open-finance',
      postedAt: new Date('2026-12-10T15:00:00.000Z'),
      parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 311, accountId: ACCOUNT, source: 'open-finance', yieldDate: '2026-12-10', description: 'Rendimento dos cofrinhos em 10/12/2026' },
    });
    expect(got).toEqual({ source: 'open-finance', cents: 311, day: '2026-12-10', description: 'Rendimento dos cofrinhos em 10/12/2026', accountId: ACCOUNT, ticker: null });
  });

  it('reads a bank line of fund income or interest on a linked account', () => {
    for (const description of ['RENDIMENTOS DE CLIENTES FUNDO TESTE S/ N', 'Rendimento CDB Teste', 'Pgto Juros Teste | Titulo Teste', 'Dividendos TSTA11']) {
      const got = yieldReadingOf({
        package: 'open-finance',
        postedAt: new Date('2026-12-10T15:00:00.000Z'),
        parsed: { kind: 'PIX_IN', type: 'INCOME', amountCents: 623, accountId: ACCOUNT, source: 'open-finance', description },
      });
      expect(got, description).toMatchObject({ source: 'open-finance', cents: 623, accountId: ACCOUNT, day: '2026-12-10' });
    }
  });

  it('is not a yield: a Pix received, an own transfer (pair or warning), an expense, a draft without account', () => {
    const base = { package: 'open-finance', postedAt: at };
    const line = { kind: 'PIX_IN', type: 'INCOME', amountCents: 623, accountId: ACCOUNT, source: 'open-finance' };
    expect(yieldReadingOf({ ...base, parsed: { ...line, description: 'Pix recebido Fulana Teste' } })).toBeNull();
    expect(yieldReadingOf({ ...base, parsed: { ...line, description: 'Rendimento CDB Teste', pairKey: 'of:x' } })).toBeNull();
    expect(yieldReadingOf({ ...base, parsed: { ...line, description: 'Rendimento CDB Teste', warning: 'POSSIBLE_OWN_TRANSFER' } })).toBeNull();
    expect(yieldReadingOf({ ...base, parsed: { ...line, type: 'EXPENSE', kind: 'PIX_OUT', description: 'Rendimento CDB Teste' } })).toBeNull();
    expect(yieldReadingOf({ ...base, parsed: { ...line, accountId: undefined, description: 'Rendimento CDB Teste' } })).toBeNull();
    expect(yieldReadingOf({ ...base, parsed: { ...line, amountCents: 0, description: 'Rendimento CDB Teste' } })).toBeNull();
  });

  it('reads the XP income of a fund: ticker, value and the day of Brasilia', () => {
    const got = yieldReadingOf({
      package: 'br.com.xp.carteira',
      postedAt: new Date('2026-12-15T01:30:00.000Z'),
      parsed: { kind: 'XP_INCOME', type: null, amountCents: 289, amount: 2.89, description: 'Rendimento TSTA11', ticker: 'TSTA11' },
    });
    expect(got).toEqual({ source: 'xp', cents: 289, day: '2026-12-14', description: 'Rendimento TSTA11', accountId: null, ticker: 'TSTA11' });
  });

  it('never reads the XP reinvestment (notice or execution) nor a study text as a yield', () => {
    for (const kind of ['XP_REINVEST_NOTICE', 'XP_REINVEST_DONE', 'XP_STUDY']) {
      expect(yieldReadingOf({ package: 'br.com.xp.carteira', postedAt: at, parsed: { kind, amountCents: 289, ticker: 'TSTA11', description: 'x' } })).toBeNull();
    }
  });

  it('ignores a reading of another app or without a parsed body', () => {
    expect(yieldReadingOf({ package: 'com.nu.production', postedAt: at, parsed: { kind: 'XP_INCOME', amountCents: 1, ticker: 'TSTA11' } })).toBeNull();
    expect(yieldReadingOf({ package: 'br.com.xp.carteira', postedAt: at, parsed: null })).toBeNull();
  });
});
