import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import type { CalcMovement } from './investments.calc.js';
import { updatePositionSchema } from './investments.schema.js';
import { buildPortfolio, type PortfolioPositionInput } from './portfolio.js';

// Carteira L17 (specs/investimentos-carteira-fase2.md, section 8): the sector of an asset and "Onde está por setor".
// Invented data only.

const pos = (id: string, over: Partial<PortfolioPositionInput>, valueCents: number): PortfolioPositionInput => ({
  id,
  accountId: 'acc-1',
  accountName: 'Corretora Exemplo',
  kind: 'STOCK_EXCHANGE',
  assetClass: 'REAL_ESTATE_FUND',
  ticker: 'TEST11',
  name: 'Fundo Exemplo',
  indexer: null,
  rate: null,
  maturityDate: null,
  closedAt: null,
  quantity: 10,
  avgPrice: 100,
  sector: null,
  movements: [{ id: `m-${id}`, type: 'OPENING', date: '2026-01-10', createdAt: new Date(0), quantity: 10, amountCents: valueCents } as CalcMovement],
  valuation: { valueCents, costCents: valueCents, valueMark: 'MARKET', valueDate: '2026-12-04', estimated: false, noQuote: false, lastQuote: null },
  ...over,
});

const ASOF = '2026-12-07';

describe('buildPortfolio: by sector (L17)', () => {
  const positions = [
    pos('rf1', { kind: 'FIXED_INCOME', assetClass: 'FIXED_INCOME', ticker: null, name: 'CDB Exemplo', sector: 'Bancos' }, 600000),
    pos('td1', { kind: 'FIXED_INCOME', assetClass: 'TREASURY', ticker: null, name: 'Tesouro Exemplo' }, 200000),
    pos('f1', { sector: 'Logística' }, 100000),
    pos('f2', { ticker: 'TEST12', sector: ' logística ' }, 50000),
    pos('f3', { ticker: 'TEST13', sector: 'Shoppings' }, 30000),
    pos('f4', { ticker: 'TEST14' }, 20000),
    pos('old', { ticker: 'TEST15', sector: 'Lajes', closedAt: '2026-06-01' }, 0),
  ];
  const p = buildPortfolio({ asOf: ASOF, cashCents: 0, positions });

  it('fixed income and treasury are one sector, whatever sector they carry; ordered by value', () => {
    expect(p.bySector.map((s) => [s.sector, s.fixedIncome, s.valueCents, s.positionsCount])).toEqual([
      ['Renda fixa', true, 800000, 2],
      ['Logística', false, 150000, 2],
      ['Shoppings', false, 30000, 1],
      [null, false, 20000, 1],
    ]);
  });

  it('the shares add up to exactly 100,0', () => {
    expect(p.bySector.reduce((s, x) => s + x.sharePct, 0)).toBeCloseTo(100, 9);
    expect(p.bySector.map((s) => s.sharePct)).toEqual([80, 15, 3, 2]);
  });

  it('closed positions are out of it; each listed position carries its own sector', () => {
    expect(p.bySector.some((s) => s.sector === 'Lajes')).toBe(false);
    const listed = p.groups.flatMap((g) => g.classes).flatMap((c) => c.positions);
    expect(listed.find((x) => x.id === 'f1')!.sector).toBe('Logística');
    expect(listed.find((x) => x.id === 'f4')!.sector).toBeNull();
  });

  it('an empty portfolio has no sectors', () => {
    expect(buildPortfolio({ asOf: ASOF, cashCents: 0, positions: [] }).bySector).toEqual([]);
  });
});

describe('updatePositionSchema: sector', () => {
  it('takes a short text, trimmed, and null clears it', () => {
    expect(updatePositionSchema.parse({ sector: '  Logística  ' })).toEqual({ sector: 'Logística' });
    expect(updatePositionSchema.parse({ sector: null })).toEqual({ sector: null });
  });
  it('refuses empty and too long', () => {
    expect(() => updatePositionSchema.parse({ sector: '   ' })).toThrow();
    expect(() => updatePositionSchema.parse({ sector: 'x'.repeat(41) })).toThrow();
  });
});

describe('add_position_sector migration', () => {
  const dir = new URL('../../../prisma/migrations/', import.meta.url);
  const folders = readdirSync(dir).filter((d) => /^\d{14}_/.test(d)).sort();
  const folder = folders.find((d) => d.endsWith('_add_position_sector'));

  it('exists and is additive: one optional column on investment_positions', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(new URL(`${folder}/migration.sql`, dir), 'utf8');
    expect(sql).toMatch(/ALTER TABLE "investment_positions" ADD COLUMN "sector" VARCHAR\(40\);/);
    expect(sql).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME)\b/i);
  });

  it('runs after the migrations of L15 and L16 (they touch the same table or come before it)', () => {
    for (const other of ['_add_investment_tax_rates', '_add_asset_ratings']) {
      const theirs = folders.find((d) => d.endsWith(other));
      if (theirs) expect(folder! > theirs).toBe(true);
    }
  });

  it('matches the Prisma model', () => {
    const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');
    const block = /model InvestmentPosition \{([\s\S]*?)\n\}/.exec(schema)![1]!;
    expect(block).toMatch(/sector\s+String\?\s+@db\.VarChar\(40\)/);
  });
});

describe('updatePosition and the readings carry the sector', async () => {
  vi.resetModules();
  const update = vi.fn().mockResolvedValue({});
  const dec = (n: number) => ({ toNumber: () => n });
  const row = {
    id: '00000000-0000-4000-8000-000000000010',
    householdId: '00000000-0000-4000-8000-0000000000f0',
    accountId: '00000000-0000-4000-8000-000000000001',
    kind: 'STOCK_EXCHANGE',
    assetClass: 'REAL_ESTATE_FUND',
    ticker: 'TEST11',
    name: 'Fundo Exemplo',
    savingsGoalId: null,
    indexer: null,
    rate: null,
    maturityDate: null,
    anchorAmount: null,
    anchorDate: null,
    closedAt: null,
    sector: 'Logística',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    account: { id: '00000000-0000-4000-8000-000000000001', householdId: '00000000-0000-4000-8000-0000000000f0', type: 'INVESTMENT', isActive: true, balance: dec(0) },
  };
  vi.doMock('../../shared/db/prisma.js', () => ({
    prisma: {
      investmentPosition: { update, findUnique: vi.fn().mockResolvedValue(row) },
      investmentMovement: { findMany: vi.fn().mockResolvedValue([]) },
    },
  }));
  const { updatePosition } = await import('./investments.service.js');

  it('writes the sector, clears it with null, and the detail returns it', async () => {
    const detail = await updatePosition(row as never, { sector: 'Logística' });
    expect(update.mock.calls[0]![0].data).toEqual({ sector: 'Logística' });
    expect(detail.sector).toBe('Logística');
    await updatePosition(row as never, { sector: null });
    expect(update.mock.calls[1]![0].data).toEqual({ sector: null });
  });
});
