import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../shared/config/env.js', () => ({ env: {} }));
vi.mock('../shared/db/prisma.js', () => ({ prisma: { $disconnect: vi.fn() } }));

import { monthsToMirror, runSheetMirrorJob, type SheetMirrorDeps } from './mirrorMaxfinSheet.js';

const HOUSEHOLD = '00000000-0000-4000-8000-000000000001';
const ENV = { GOOGLE_SHEETS_SA_JSON: '{"invented":true}', MAXFIN_SHEET_ID: 'sheet-invented', MAXFIN_HOUSEHOLD_ID: HOUSEHOLD };

function deps(overrides: Partial<SheetMirrorDeps> = {}): SheetMirrorDeps & { written: Array<{ tabName: string; rows: string[][] }> } {
  const written: Array<{ tabName: string; rows: string[][] }> = [];
  return {
    written,
    getToken: vi.fn(async () => 'tok-invented'),
    loadGrid: vi.fn(async ({ month }: { householdId: string; month: string }) => ({
      month,
      tabName: `${month === '2026-11' ? 'NOV' : 'DEZ'} (Prumo)`,
      rows: [['Espelho'], ['Salário', 'Renda', 'R$ 1.234,56']],
    })),
    writeTab: vi.fn(async ({ tabName, rows }: { tabName: string; rows: string[][] }) => {
      written.push({ tabName, rows });
      return { created: false, rows: rows.length };
    }),
    ...overrides,
  };
}

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('monthsToMirror', () => {
  it('mirrors the current month in local time', () => {
    expect(monthsToMirror(new Date('2026-12-15T13:00:00Z'))).toEqual(['2026-12']);
  });

  it('in the first 5 days also mirrors the previous month, which may still change', () => {
    expect(monthsToMirror(new Date('2026-12-05T13:00:00Z'))).toEqual(['2026-11', '2026-12']);
    expect(monthsToMirror(new Date('2026-12-06T13:00:00Z'))).toEqual(['2026-12']);
  });

  it('January also brings back December of the year before', () => {
    expect(monthsToMirror(new Date('2027-01-02T13:00:00Z'))).toEqual(['2026-12', '2027-01']);
  });

  it('uses the local day, not the UTC one', () => {
    // 02:00 UTC on the 1st is still the 30th in Aracaju: November only, nothing of December yet.
    expect(monthsToMirror(new Date('2026-12-01T02:00:00Z'))).toEqual(['2026-11']);
  });
});

describe('runSheetMirrorJob', () => {
  it('writes each month into its mirror tab with one token for the whole run', async () => {
    const d = deps();
    const summary = await runSheetMirrorJob({ env: ENV, now: new Date('2026-12-03T13:00:00Z'), deps: d });
    expect(d.getToken).toHaveBeenCalledTimes(1);
    expect(d.loadGrid).toHaveBeenCalledWith({ householdId: HOUSEHOLD, month: '2026-11' });
    expect(d.written.map((w) => w.tabName)).toEqual(['NOV (Prumo)', 'DEZ (Prumo)']);
    expect(d.writeTab).toHaveBeenCalledWith(expect.objectContaining({ sheetId: 'sheet-invented', token: 'tok-invented' }));
    expect(summary).toEqual([{ tabName: 'NOV (Prumo)', rows: 2, created: false }, { tabName: 'DEZ (Prumo)', rows: 2, created: false }]);
  });

  it('formats each mirror tab from the user\'s tab of the same month (DEZ (Prumo) from DEZ)', async () => {
    const d = deps();
    await runSheetMirrorJob({ env: ENV, now: new Date('2026-12-03T13:00:00Z'), deps: d });
    expect(d.writeTab).toHaveBeenCalledWith(expect.objectContaining({ tabName: 'NOV (Prumo)', templateTab: 'NOV' }));
    expect(d.writeTab).toHaveBeenCalledWith(expect.objectContaining({ tabName: 'DEZ (Prumo)', templateTab: 'DEZ' }));
  });

  it('stamps the local date and time of the run on the first line of the title cell', async () => {
    const d = deps({
      loadGrid: vi.fn(async ({ month }: { householdId: string; month: string }) => ({
        month,
        tabName: 'DEZ (Prumo)',
        rows: [['Espelho do Prumo\nMês de dezembro de 2026', ''], ['Salário', 'R$ 1,00']],
      })),
    });
    await runSheetMirrorJob({ env: ENV, now: new Date('2026-12-10T13:05:00Z'), deps: d });
    expect(d.written[0].rows).toEqual([
      ['Espelho do Prumo · atualizado em 10/12/2026 às 10:05\nMês de dezembro de 2026', ''],
      ['Salário', 'R$ 1,00'],
    ]);
  });

  const decGrid = () =>
    vi.fn(async ({ month }: { householdId: string; month: string }) => ({
      month,
      tabName: 'DEZ (Prumo)',
      rows: [['Espelho do Prumo\nMês de dezembro de 2026']],
    }));

  it('says the run came after the Open Finance import', async () => {
    const d = deps({ loadGrid: decGrid() });
    await runSheetMirrorJob({ env: { ...ENV, MIRROR_TRIGGER: 'open-finance' }, now: new Date('2026-12-10T13:05:00Z'), deps: d });
    expect(d.written[0].rows[0][0]).toBe('Espelho do Prumo · atualizado em 10/12/2026 às 10:05 · pelo Open Finance\nMês de dezembro de 2026');
  });

  it('says the run was started by hand', async () => {
    const d = deps({ loadGrid: decGrid() });
    await runSheetMirrorJob({ env: { ...ENV, MIRROR_TRIGGER: 'manual' }, now: new Date('2026-12-10T13:05:00Z'), deps: d });
    expect(d.written[0].rows[0][0]).toBe('Espelho do Prumo · atualizado em 10/12/2026 às 10:05 · à mão\nMês de dezembro de 2026');
  });

  it('an unknown trigger adds nothing', async () => {
    const d = deps({ loadGrid: decGrid() });
    await runSheetMirrorJob({ env: { ...ENV, MIRROR_TRIGGER: 'other' }, now: new Date('2026-12-10T13:05:00Z'), deps: d });
    expect(d.written[0].rows[0][0]).toBe('Espelho do Prumo · atualizado em 10/12/2026 às 10:05\nMês de dezembro de 2026');
  });

  it('the stamp uses the local day, not the UTC one', async () => {
    const d = deps({
      loadGrid: vi.fn(async ({ month }: { householdId: string; month: string }) => ({
        month,
        tabName: 'NOV (Prumo)',
        rows: [['Espelho do Prumo\nMês de novembro de 2026']],
      })),
    });
    // 02:30 UTC on the 1st is 23:30 of the 30th in Aracaju.
    await runSheetMirrorJob({ env: { ...ENV, MAXFIN_MONTH: '2026-11' }, now: new Date('2026-12-01T02:30:00Z'), deps: d });
    expect(d.written[0].rows[0][0]).toBe('Espelho do Prumo · atualizado em 30/11/2026 às 23:30\nMês de novembro de 2026');
  });

  it('the stamp follows Aracaju, which keeps UTC-3 when São Paulo had daylight saving time', async () => {
    const d = deps({
      loadGrid: vi.fn(async ({ month }: { householdId: string; month: string }) => ({
        month,
        tabName: 'DEZ (Prumo)',
        rows: [['Espelho do Prumo\nMês de dezembro de 2018']],
      })),
    });
    // December 2018: São Paulo was on UTC-2 (11:05), Aracaju on UTC-3.
    await runSheetMirrorJob({ env: { ...ENV, MAXFIN_MONTH: '2018-12' }, now: new Date('2018-12-10T13:05:00Z'), deps: d });
    expect(d.written[0].rows[0][0]).toBe('Espelho do Prumo · atualizado em 10/12/2018 às 10:05\nMês de dezembro de 2018');
  });

  it('a month asked by hand replaces the automatic ones', async () => {
    const d = deps();
    await runSheetMirrorJob({ env: { ...ENV, MAXFIN_MONTH: '2026-11' }, now: new Date('2026-12-20T13:00:00Z'), deps: d });
    expect(d.loadGrid).toHaveBeenCalledTimes(1);
    expect(d.loadGrid).toHaveBeenCalledWith({ householdId: HOUSEHOLD, month: '2026-11' });
  });

  it('refuses a month asked by hand in another format', async () => {
    await expect(runSheetMirrorJob({ env: { ...ENV, MAXFIN_MONTH: '11/2026' }, now: new Date(), deps: deps() })).rejects.toThrow(/MAXFIN_MONTH/);
  });

  it.each(['GOOGLE_SHEETS_SA_JSON', 'MAXFIN_SHEET_ID', 'MAXFIN_HOUSEHOLD_ID'] as const)('without %s it stops before any call', async (name) => {
    const d = deps();
    const env = { ...ENV, [name]: '' };
    await expect(runSheetMirrorJob({ env, now: new Date(), deps: d })).rejects.toThrow(name);
    expect(d.getToken).not.toHaveBeenCalled();
    expect(d.loadGrid).not.toHaveBeenCalled();
  });

  it('never writes a tab that is not a mirror tab, even if the grid names one', async () => {
    const d = deps({ loadGrid: vi.fn(async () => ({ month: '2026-12', tabName: 'DEZ', rows: [['x']] })) });
    await expect(runSheetMirrorJob({ env: ENV, now: new Date('2026-12-20T13:00:00Z'), deps: d })).rejects.toThrow(/\(Prumo\)/);
    expect(d.writeTab).not.toHaveBeenCalled();
  });

  it('prints tab names and row counts only: no amounts, no sheet id, no token', async () => {
    await runSheetMirrorJob({ env: ENV, now: new Date('2026-12-20T13:00:00Z'), deps: deps() });
    const printed = log.mock.calls.flat().join(' ');
    expect(printed).toMatch(/DEZ \(Prumo\): 2 rows/);
    expect(printed).not.toContain('1.234,56');
    expect(printed).not.toContain('sheet-invented');
    expect(printed).not.toContain('tok-invented');
  });
});
