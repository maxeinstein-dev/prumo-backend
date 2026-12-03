import { describe, expect, it } from 'vitest';

import { compareInstallments, dueMonthOf, invoiceMonthOf, type BankInstallment, type InstallmentDivergence, type PrumoInstallment } from './open-finance.installments.js';

// Invented values only. Card closing on day 2: the invoice labelled 2027-01 runs from 2 Dec to 1 Jan.
const CLOSING = 2;
const TODAY = '2026-12-10'; // open invoice: 2027-01

let seq = 0;
const prumo = (date: string, number: number, total: number, cents: number, description = 'Loja Inventada'): PrumoInstallment => ({
  id: `p-${++seq}`,
  description,
  date,
  amountCents: cents,
  number,
  total,
});
const bank = (billMonth: string | null, number: number, total: number, cents: number, status = 'PENDING', description = 'LOJA INVENTADA'): BankInstallment => ({
  id: `b-${++seq}`,
  description,
  amountCents: cents,
  number,
  total,
  billMonth,
  status,
});

/** A divergence without its two sides (`prumo`, `bank`), which have their own tests below. */
const core = (divergences: readonly InstallmentDivergence[]) => divergences.map(({ prumo: _p, bank: _b, ...rest }) => rest);
const run = (p: PrumoInstallment[], b: BankInstallment[]) =>
  compareInstallments({ prumo: p, bank: b, closingDay: CLOSING, dueDay: 9, today: TODAY, fromMonth: '2026-11', toMonth: '2027-12' });

describe('the two sides of each divergence (kept to look at later)', () => {
  it('a month divergence carries the Prumo row and the bank row side by side', () => {
    const p = prumo('2026-12-01', 1, 3, 5000);
    const b = { ...bank('2027-01', 1, 3, 5000, 'POSTED'), date: '2026-12-02' };
    const { divergences } = run([p], [b]);
    expect(divergences).toEqual([
      expect.objectContaining({
        kind: 'MONTH',
        prumo: { transactionId: p.id, date: '2026-12-01', month: '2026-12', amountCents: 5000 },
        bank: { id: b.id, date: '2026-12-02', month: '2027-01', amountCents: 5000, status: 'POSTED' },
      }),
    ]);
  });

  it('when the amounts differ by more than a cent, each side shows the closest installment of the other side', () => {
    // 10x of a total that does not divide: Prumo puts the cents on installment 1, the bank somewhere else
    const p = prumo('2026-11-05', 1, 10, 10009);
    const b = { ...bank('2026-12', 1, 10, 10001), date: '2026-11-05' };
    const { divergences } = run([p], [b]);
    const onlyPrumo = divergences.find((d) => d.kind === 'ONLY_PRUMO')!;
    const onlyBank = divergences.find((d) => d.kind === 'ONLY_BANK')!;
    expect(onlyPrumo.prumo).toEqual({ transactionId: p.id, date: '2026-11-05', month: '2026-12', amountCents: 10009 });
    expect(onlyPrumo.bank).toEqual({ id: b.id, date: '2026-11-05', month: '2026-12', amountCents: 10001, status: 'PENDING' });
    expect(onlyBank.prumo).toEqual(onlyPrumo.prumo);
    expect(onlyBank.bank).toEqual(onlyPrumo.bank);
  });

  it('with nothing alike on the other side, that side is null', () => {
    const p = prumo('2027-02-01', 3, 3, 5000);
    const { divergences } = run([p], []);
    expect(divergences[0]).toMatchObject({ kind: 'ONLY_PRUMO', bank: null, prumo: { transactionId: p.id, month: '2027-02' } });
  });
});

describe('invoiceMonthOf', () => {
  it('a date belongs to the invoice whose window holds it (closing day starts the next window)', () => {
    expect(invoiceMonthOf('2026-12-01', CLOSING)).toBe('2026-12');
    expect(invoiceMonthOf('2026-12-02', CLOSING)).toBe('2027-01');
    expect(invoiceMonthOf('2026-12-31', CLOSING)).toBe('2027-01');
    expect(invoiceMonthOf('2027-01-01', CLOSING)).toBe('2027-01');
  });

  it('a closing day past the end of a short month closes on its last day; without one it is the calendar month', () => {
    expect(invoiceMonthOf('2027-02-28', 30)).toBe('2027-03');
    expect(invoiceMonthOf('2027-02-27', 30)).toBe('2027-02');
    expect(invoiceMonthOf('2027-02-28', null)).toBe('2027-02');
  });
});

describe('dueMonthOf', () => {
  it('the bank names a bill by the month it is due: the invoice label when the due day comes after the closing day, the next month otherwise', () => {
    expect(dueMonthOf('2026-12', { closingDay: 2, dueDay: 9 })).toBe('2026-12');
    expect(dueMonthOf('2026-12', { closingDay: 26, dueDay: 3 })).toBe('2027-01');
    expect(dueMonthOf('2026-12', { closingDay: null, dueDay: null })).toBe('2026-12');
  });
});

describe('compareInstallments', () => {
  it('a card due before it closes (due 3, closing 26): the bank month is the due month, one after the invoice label', () => {
    const result = compareInstallments({
      prumo: [prumo('2026-12-10', 2, 4, 1000)],
      bank: [bank('2027-01', 2, 4, 1000)],
      closingDay: 26,
      dueDay: 3,
      today: '2026-12-10',
      fromMonth: '2026-11',
      toMonth: '2027-12',
    });
    expect(result).toEqual({ matched: 1, waiting: 0, divergences: [] });
  });

  it('the same installment on both sides, in the same invoice month, is a match (1 cent apart still matches)', () => {
    const result = run(
      [prumo('2026-12-01', 3, 10, 12345), prumo('2027-01-01', 4, 10, 12345)],
      [bank('2026-12', 3, 10, 12345, 'POSTED'), bank('2027-01', 4, 10, 12346)],
    );
    expect(result).toEqual({ matched: 2, waiting: 0, divergences: [] });
  });

  it('the bank moved an installment to another invoice (anticipated): different month, both months shown', () => {
    const p = prumo('2027-03-01', 6, 10, 5000);
    const result = run([p], [bank('2027-01', 6, 10, 5000)]);
    expect(result.matched).toBe(0);
    expect(core(result.divergences)).toEqual([
      { kind: 'MONTH', description: 'Loja Inventada', number: 6, total: 10, amountCents: 5000, prumoMonth: '2027-03', bankMonth: '2027-01', transactionId: p.id },
    ]);
  });

  it('a refunded plan: the bank dropped the future installments, Prumo still has them', () => {
    const p = prumo('2027-02-01', 5, 6, 2000);
    const result = run([prumo('2027-01-01', 4, 6, 2000), p], [bank('2027-01', 4, 6, 2000)]);
    expect(result.matched).toBe(1);
    expect(core(result.divergences)).toEqual([
      { kind: 'ONLY_PRUMO', description: 'Loja Inventada', number: 5, total: 6, amountCents: 2000, prumoMonth: '2027-02', bankMonth: null, transactionId: p.id },
    ]);
  });

  it('an installment only at the bank, from a purchase of a closed invoice (OFX not imported or purchase forgotten)', () => {
    const result = run([], [bank('2027-01', 2, 3, 7000, 'PENDING', 'OUTRA LOJA')]);
    expect({ ...result, divergences: core(result.divergences) }).toEqual({
      matched: 0,
      waiting: 0,
      divergences: [{ kind: 'ONLY_BANK', description: 'OUTRA LOJA', number: 2, total: 3, amountCents: 7000, prumoMonth: null, bankMonth: '2027-01', transactionId: null }],
    });
  });

  it('a new purchase whose first installment is in the open invoice waits for its OFX: counted, not a divergence', () => {
    const result = run([], [bank('2027-01', 1, 3, 7000), bank('2027-02', 2, 3, 7000), bank('2027-03', 3, 3, 7000)]);
    expect(result).toEqual({ matched: 0, waiting: 3, divergences: [] });
  });

  it('a different amount or a different plan size never matches', () => {
    const result = run([prumo('2027-01-01', 2, 5, 1000)], [bank('2027-01', 2, 5, 1002), bank('2027-01', 2, 4, 1000)]);
    expect(result.matched).toBe(0);
    expect(result.divergences.map((d) => d.kind).sort()).toEqual(['ONLY_BANK', 'ONLY_BANK', 'ONLY_PRUMO']);
  });

  it('two identical installments pair one to one, preferring the same month', () => {
    const result = run(
      [prumo('2027-01-01', 2, 3, 1500), prumo('2027-02-01', 2, 3, 1500)],
      [bank('2027-02', 2, 3, 1500), bank('2027-01', 2, 3, 1500)],
    );
    expect(result).toEqual({ matched: 2, waiting: 0, divergences: [] });
  });

  it('a same-month pair is never broken to serve the nearest month of another installment', () => {
    const jan = prumo('2027-01-01', 2, 3, 1500);
    const result = run([jan, prumo('2027-02-01', 2, 3, 1500)], [bank('2027-02', 2, 3, 1500), bank('2027-03', 2, 3, 1500)]);
    expect(result.matched).toBe(1);
    expect(core(result.divergences)).toEqual([
      { kind: 'MONTH', description: 'Loja Inventada', number: 2, total: 3, amountCents: 1500, prumoMonth: '2027-01', bankMonth: '2027-03', transactionId: jan.id },
    ]);
  });

  it('only the months in range on each side; a bank line without bill month and a 1x purchase stay out', () => {
    const result = run(
      [prumo('2026-10-01', 1, 10, 900), prumo('2028-06-01', 9, 10, 900)],
      [bank('2026-10', 1, 10, 900, 'POSTED'), bank(null, 3, 4, 100), bank('2027-01', 1, 1, 100)],
    );
    expect(result).toEqual({ matched: 0, waiting: 0, divergences: [] });
  });

  it('divergences come by month, then description, then installment number', () => {
    const result = run([prumo('2027-02-01', 2, 2, 100, 'B'), prumo('2026-12-01', 1, 2, 100, 'B'), prumo('2027-02-01', 1, 2, 300, 'A')], []);
    expect(result.divergences.map((d) => `${d.prumoMonth} ${d.description} ${d.number}`)).toEqual(['2026-12 B 1', '2027-02 A 1', '2027-02 B 2']);
  });
});
