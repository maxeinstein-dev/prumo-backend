import { describe, expect, it } from 'vitest';

import { DEFAULT_PAYROLL_METHOD } from './payroll-calc.js';
import { buildPayrollEvents, type EmploymentData } from './payroll-events.js';
import { monthIncomeLines } from './payroll-month-income.js';
import { linesWithReceived, receivedOfEvents, referenceMonthOf, type CoveredEntry } from './payroll-received.js';

/**
 * P48 09: an event of the employment covered by an entry ("Lançar a partir deste" or "Já recebi"). The calculation of
 * the employment never changes; the expected income of the month takes the received amount in the reference month of
 * the entry (or the month of its date), and the events carry `received`. Invented data only.
 */
const base = (over: Partial<EmploymentData> = {}): EmploymentData => ({
  employmentId: 'emp-1',
  admissionDate: '2025-02-10',
  dependents: 0,
  payDay: 5,
  method: DEFAULT_PAYROLL_METHOD,
  thirteenth: { first: { month: 6, day: 30 }, second: { month: 12, day: 20 } },
  salaries: [{ startDate: '2025-02-10', amountCents: 400000 }],
  items: [],
  vacations: [{ id: 'vac-1', start: '2027-01-06', sellDays: 0, items: [] }],
  fgts: { balance: null, withdrawals: [] },
  ...over,
});

const entry = (over: Partial<CoveredEntry> = {}): CoveredEntry => ({
  transactionId: 'tx-1',
  employmentId: 'emp-1',
  key: 'vacation:vac-1',
  date: '2026-12-30',
  amountCents: 275000,
  competenceMonth: '2027-01',
  ...over,
});

const sum = (lines: ReadonlyArray<{ cents: number }>) => lines.reduce((s, l) => s + l.cents, 0);

describe('P48 09: the lines of the month carry the key of the event', () => {
  it('13th, vacation and FGTS birthday withdrawal carry their key; salary and benefits do not', () => {
    const jan = monthIncomeLines(base(), '2027-01', { today: '2026-12-18' });
    expect(jan.find((l) => l.kind === 'vacation')?.key).toBe('vacation:vac-1');
    expect(jan.find((l) => l.kind === 'salary')?.key).toBeUndefined();
    const dec = monthIncomeLines(base(), '2026-12', { today: '2026-12-18' });
    expect(dec.find((l) => l.kind === 'thirteenth_second')?.key).toBe('thirteenth:2026:2');
  });
});

describe('P48 09: referenceMonthOf', () => {
  it('the reference month of the entry, or the month of its date without one', () => {
    expect(referenceMonthOf(entry())).toBe('2027-01');
    expect(referenceMonthOf(entry({ competenceMonth: null }))).toBe('2026-12');
  });
});

describe('P48 09: linesWithReceived (the expected income of the month)', () => {
  const jan = () => monthIncomeLines(base(), '2027-01', { today: '2026-12-18' });
  const dec = () => monthIncomeLines(base(), '2026-12', { today: '2026-12-18' });
  const forecast = () => jan().find((l) => l.kind === 'vacation')!.cents;

  it('vacation due in January, received on 30/12 with reference January: January counts the received, December nothing more', () => {
    expect(forecast()).not.toBe(275000);
    const janLines = linesWithReceived(jan(), '2027-01', [entry()]);
    expect(janLines.filter((l) => l.kind === 'vacation').map((l) => l.cents)).toEqual([275000]);
    expect(sum(janLines)).toBe(sum(jan()) - forecast() + 275000);
    expect(sum(linesWithReceived(dec(), '2026-12', [entry()]))).toBe(sum(dec()));
  });

  it('without a reference month the received counts in December and the forecast leaves January', () => {
    const covered = [entry({ competenceMonth: null })];
    expect(sum(linesWithReceived(dec(), '2026-12', covered))).toBe(sum(dec()) + 275000);
    const janLines = linesWithReceived(jan(), '2027-01', covered);
    expect(janLines.some((l) => l.kind === 'vacation')).toBe(false);
    expect(sum(janLines)).toBe(sum(jan()) - forecast());
  });

  it('the received line is counted like the event it covers (same kind, available cash, not estimated)', () => {
    const line = linesWithReceived(jan(), '2027-01', [entry()]).find((l) => l.kind === 'vacation')!;
    expect(line).toMatchObject({ kind: 'vacation', date: '2026-12-30', cents: 275000, estimated: false, availableCash: true, itemId: null, key: 'vacation:vac-1' });
  });

  it('an entry covering a 13th installment replaces only that installment', () => {
    const covered = [entry({ key: 'thirteenth:2026:2', date: '2026-12-19', amountCents: 123400, competenceMonth: null })];
    const lines = linesWithReceived(dec(), '2026-12', covered);
    expect(lines.filter((l) => l.kind === 'thirteenth_second').map((l) => l.cents)).toEqual([123400]);
    expect(lines.filter((l) => l.kind === 'salary')).toEqual(dec().filter((l) => l.kind === 'salary'));
  });

  it('nothing covered: the lines are the same', () => {
    expect(linesWithReceived(jan(), '2027-01', [])).toEqual(jan());
  });
});

describe('P48 09: receivedOfEvents (the events of the employment carry what was received)', () => {
  it('the covered vacation carries { transactionId, date, amount }; the others carry null; the calculation is the same', () => {
    const ev = buildPayrollEvents(base(), { from: '2026-12-01', to: '2027-02-28', today: '2026-12-18' });
    const before = JSON.stringify(ev);
    const out = receivedOfEvents(ev, [entry()]);
    expect(out.vacations[0]!.received).toEqual({ transactionId: 'tx-1', date: '2026-12-30', amount: 2750 });
    expect(out.vacations[0]!.netCents).toBe(ev.vacations[0]!.netCents);
    expect(out.thirteenth.map((t) => t.received)).toEqual(ev.thirteenth.map(() => null));
    expect(JSON.stringify(ev)).toBe(before);
  });
});
