import { describe, expect, it } from 'vitest';

import { applyIgnores, compareInstallments, dueMonthOf, invoiceMonthOf, type BankInstallment, type BankRefund, type InstallmentDivergence, type PrumoInstallment } from './open-finance.installments.js';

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
    expect(result).toEqual({ matched: 1, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] });
  });

  it('the same installment on both sides, in the same invoice month, is a match (1 cent apart still matches)', () => {
    const result = run(
      [prumo('2026-12-01', 3, 10, 12345), prumo('2027-01-01', 4, 10, 12345)],
      [bank('2026-12', 3, 10, 12345, 'POSTED'), bank('2027-01', 4, 10, 12346)],
    );
    expect(result).toEqual({ matched: 2, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] });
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
      awaitingBank: 0,
      refunded: 0,
      divergences: [{ kind: 'ONLY_BANK', description: 'OUTRA LOJA', number: 2, total: 3, amountCents: 7000, prumoMonth: null, bankMonth: '2027-01', transactionId: null }],
    });
  });

  it('a new purchase whose first installment is in the open invoice waits for its OFX: counted, not a divergence', () => {
    const result = run([], [bank('2027-01', 1, 3, 7000), bank('2027-02', 2, 3, 7000), bank('2027-03', 3, 3, 7000)]);
    expect(result).toEqual({ matched: 0, waiting: 3, awaitingBank: 0, refunded: 0, divergences: [] });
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
    expect(result).toEqual({ matched: 2, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] });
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
    expect(result).toEqual({ matched: 0, waiting: 0, awaitingBank: 0, refunded: 0, divergences: [] });
  });

  it('divergences come by month, then description, then installment number', () => {
    const result = run([prumo('2027-02-01', 2, 2, 100, 'B'), prumo('2026-12-01', 1, 2, 100, 'B'), prumo('2027-02-01', 1, 2, 300, 'A')], []);
    expect(result.divergences.map((d) => `${d.prumoMonth} ${d.description} ${d.number}`)).toEqual(['2026-12 B 1', '2027-02 A 1', '2027-02 B 2']);
  });
});

describe('refunds of the bank (a refunded purchase leaves installments at the bank that must not be charged)', () => {
  const refund = (description: string, cents: number): BankRefund => ({ id: `r-${++seq}`, description, amountCents: cents, date: '2026-10-22' });
  const runR = (p: PrumoInstallment[], b: BankInstallment[], refunds: BankRefund[]) =>
    compareInstallments({ prumo: p, bank: b, bankRefunds: refunds, closingDay: CLOSING, dueDay: 9, today: TODAY, fromMonth: '2026-11', toMonth: '2027-12' });

  it('a purchase in 2x refunded after its first installment: the 2/2 the bank still lists is not a divergence', () => {
    const result = runR([], [bank('2026-12', 2, 2, 19110, 'PENDING', 'MERCADO*LOJAEXEMPLO')], [refund('Estorno de "Mercado*LojaExemplo"', 19111)]);
    expect(result).toMatchObject({ matched: 0, divergences: [], refunded: 1 });
  });

  it('a purchase charged twice with one charge refunded: the bank lists two series, Prumo has one, nothing diverges', () => {
    const p = [prumo('2026-11-23', 1, 18, 31713, 'Loja Dupla'), prumo('2026-12-23', 2, 18, 31713, 'Loja Dupla'), prumo('2027-01-23', 3, 18, 31712, 'Loja Dupla')];
    const real = [bank('2026-12', 1, 18, 31713, 'POSTED', 'LOJA DUPLA'), bank('2027-01', 2, 18, 31713, 'PENDING', 'LOJA DUPLA'), bank('2027-02', 3, 18, 31712, 'PENDING', 'LOJA DUPLA')];
    const ghost = [bank('2026-12', 1, 18, 31713, 'POSTED', 'LOJA DUPLA'), bank('2027-01', 2, 18, 31713, 'PENDING', 'LOJA DUPLA'), bank('2027-02', 3, 18, 31712, 'PENDING', 'LOJA DUPLA')];
    const result = runR(p, [...real, ...ghost], [refund('Estorno de Loja Dupla - NuPay', 31713)]);
    expect(result).toMatchObject({ matched: 3, divergences: [], refunded: 3 });
  });

  it('control: without the refund the same two series are a divergence (the extra series is only at the bank)', () => {
    const p = [prumo('2026-11-23', 1, 18, 31713, 'Loja Dupla')];
    const b = [bank('2026-12', 1, 18, 31713, 'POSTED', 'LOJA DUPLA'), bank('2026-12', 1, 18, 31713, 'POSTED', 'LOJA DUPLA')];
    const result = runR(p, b, []);
    expect(result.refunded).toBe(0);
    expect(core(result.divergences).map((d) => d.kind)).toEqual(['ONLY_BANK']);
  });

  it('control: one refund takes off one series only; a second extra series stays a divergence', () => {
    const series = () => [bank('2026-12', 1, 3, 5000, 'POSTED', 'LOJA TRIPLA'), bank('2027-01', 2, 3, 5000, 'PENDING', 'LOJA TRIPLA'), bank('2027-02', 3, 3, 5000, 'PENDING', 'LOJA TRIPLA')];
    const result = runR([], [...series(), ...series()], [refund('Estorno de Loja Tripla', 5000)]);
    expect(result.refunded).toBe(3);
    expect(core(result.divergences).map((d) => `${d.kind}${d.number}`)).toEqual(['ONLY_BANK1', 'ONLY_BANK2', 'ONLY_BANK3']);
  });

  it('control: a refund of another amount or another shop does not hide the installments', () => {
    const b = () => [bank('2027-01', 2, 3, 5000, 'PENDING', 'LOJA TRIPLA')];
    for (const r of [refund('Estorno de Loja Tripla', 4400), refund('Estorno de Outra Loja', 5000)]) {
      const result = runR([], b(), [r]);
      expect(result.refunded).toBe(0);
      expect(core(result.divergences).map((d) => d.kind)).toEqual(['ONLY_BANK']);
    }
  });

  it('control: a refund never hides a divergence on the Prumo side', () => {
    const p = prumo('2027-02-01', 3, 3, 5000, 'Loja Tripla');
    const result = runR([p], [], [refund('Estorno de Loja Tripla', 5000)]);
    expect(core(result.divergences).map((d) => d.kind)).toEqual(['ONLY_PRUMO']);
  });
});

describe('installment dated the eve of the closing day', () => {
  // Closing on day 2: the bank dates a future installment on day 1 (bill of that month) but charges it on the closing
  // day, which already opens the next bill. Prumo has it on day 2.
  it('a PENDING installment dated the eve of the closing, one month before Prumo, is the same installment', () => {
    const p = prumo('2026-12-02', 5, 10, 33377, 'Loja Exemplo');
    const b = { ...bank('2026-12', 5, 10, 33377, 'PENDING', 'LOJA EXEMPLO'), date: '2026-12-01' };
    expect(run([p], [b])).toMatchObject({ matched: 1, divergences: [] });
  });

  it('control: POSTED on the eve keeps being a month divergence', () => {
    const p = prumo('2026-12-02', 5, 10, 33377);
    const b = { ...bank('2026-12', 5, 10, 33377, 'POSTED'), date: '2026-12-01' };
    expect(core(run([p], [b]).divergences).map((d) => d.kind)).toEqual(['MONTH']);
  });

  it('control: PENDING on another day keeps being a month divergence', () => {
    const p = prumo('2026-12-02', 5, 10, 33377);
    const b = { ...bank('2026-12', 5, 10, 33377, 'PENDING'), date: '2026-12-15' };
    expect(core(run([p], [b]).divergences).map((d) => d.kind)).toEqual(['MONTH']);
  });

  it('control: PENDING on the eve but two months away (or the bank a month after Prumo) is still a month divergence', () => {
    const eve = (month: string) => ({ ...bank(month, 5, 10, 33377, 'PENDING'), date: '2026-12-01' });
    expect(core(run([prumo('2027-02-02', 5, 10, 33377)], [eve('2026-12')]).divergences).map((d) => d.kind)).toEqual(['MONTH']);
    expect(core(run([prumo('2026-11-05', 5, 10, 33377)], [eve('2027-01')]).divergences).map((d) => d.kind)).toEqual(['MONTH']);
  });

  it('a bank row without date or a card without closing day gets no such tolerance', () => {
    const p = prumo('2026-12-02', 5, 10, 33377);
    expect(core(run([p], [bank('2026-12', 5, 10, 33377, 'PENDING')]).divergences).map((d) => d.kind)).toEqual(['MONTH']);
    const b = { ...bank('2026-12', 5, 10, 33377, 'PENDING'), date: '2026-12-01' };
    const noClosing = compareInstallments({ prumo: [prumo('2026-12-02', 5, 10, 33377)], bank: [b], closingDay: null, dueDay: null, today: TODAY, fromMonth: '2026-11', toMonth: '2027-12' });
    expect(noClosing.matched).toBe(1); // same calendar month without a closing day: equal on its own
  });
});

describe('recent purchase from a notification the bank does not have yet', () => {
  const notif = (date: string, number: number, total: number, cents: number, createdAt: string, sourceRef = 'notif:abc123'): PrumoInstallment => ({
    ...prumo(date, number, total, cents, 'Loja Recente'),
    sourceRef,
    createdAt,
  });
  const runT = (p: PrumoInstallment[], b: BankInstallment[] = []) => compareInstallments({ prumo: p, bank: b, closingDay: CLOSING, dueDay: 9, today: '2026-12-14', fromMonth: '2026-11', toMonth: '2027-12' });

  it('all the installments (this one and the future ones) wait for the bank: counted apart, not a divergence', () => {
    const created = '2026-12-14T12:55:00.000Z';
    const result = runT([notif('2026-12-13', 1, 3, 4400, created), notif('2027-01-12', 2, 3, 4400, created), notif('2027-02-12', 3, 3, 4400, created)]);
    expect(result).toMatchObject({ matched: 0, waiting: 0, awaitingBank: 3, divergences: [] });
  });

  it('control: three days or more without the bank is a divergence again', () => {
    const result = runT([notif('2026-12-10', 1, 3, 4400, '2026-12-11T09:00:00.000Z')]);
    expect(result.awaitingBank).toBe(0);
    expect(core(result.divergences).map((d) => d.kind)).toEqual(['ONLY_PRUMO']);
    expect(runT([notif('2026-12-12', 1, 3, 4400, '2026-12-12T09:00:00.000Z')]).awaitingBank).toBe(1); // two days: still waits
  });

  it('control: a recent row that does not come from a notification (sheet, OFX) is a divergence', () => {
    const result = runT([notif('2026-12-13', 1, 3, 4400, '2026-12-14T12:55:00.000Z', 'maxfin:2026-12:credit:3')]);
    expect(result.awaitingBank).toBe(0);
    expect(core(result.divergences).map((d) => d.kind)).toEqual(['ONLY_PRUMO']);
  });

  it('control: a recent notification row the bank already has in another month is still a month divergence', () => {
    const p = notif('2026-12-13', 1, 3, 4400, '2026-12-14T12:55:00.000Z');
    const result = runT([p], [bank('2027-02', 1, 3, 4400)]);
    expect(result.awaitingBank).toBe(0);
    expect(core(result.divergences).map((d) => d.kind)).toEqual(['MONTH']);
  });

  it('a row without creation date is never waiting', () => {
    const p = { ...prumo('2026-12-13', 1, 3, 4400), sourceRef: 'notif:abc' };
    expect(runT([p]).awaitingBank).toBe(0);
  });
});


describe('refunds Prumo already has (isRefund on the card) and looser shop names (14/12/2026)', () => {
  const refund = (description: string, cents: number, date = '2026-11-24'): BankRefund => ({ id: `r-${++seq}`, description, amountCents: cents, date });
  const runP = (b: BankInstallment[], bankRefunds: BankRefund[], prumoRefunds: BankRefund[]) =>
    compareInstallments({ prumo: [], bank: b, bankRefunds, prumoRefunds, closingDay: CLOSING, dueDay: 9, today: TODAY, fromMonth: '2026-11', toMonth: '2027-12' });
  const ghost = () => [bank('2026-12', 1, 3, 38475, 'POSTED', 'LOJA TESTE - SHOP.COM'), bank('2027-01', 2, 3, 38475, 'PENDING', 'LOJA TESTE - SHOP.COM'), bank('2027-02', 3, 3, 38475, 'PENDING', 'LOJA TESTE - SHOP.COM')];

  it('a refund only Prumo has (isRefund, same amount and shop) also cancels the series left at the bank', () => {
    const result = runP(ghost(), [], [refund('Loja Teste - Shop.com', 38475)]);
    expect(result).toMatchObject({ divergences: [], refunded: 3 });
  });

  it('the same refund seen by the bank and by Prumo counts once: a second leftover series stays a divergence', () => {
    const result = runP([...ghost(), ...ghost()], [refund('Estorno de Loja Teste - Shop.com', 38475, '2026-11-24')], [refund('Loja Teste - Shop.com', 38475, '2026-11-24')]);
    expect(result.refunded).toBe(3);
    expect(core(result.divergences).map((d) => d.kind)).toEqual(['ONLY_BANK', 'ONLY_BANK', 'ONLY_BANK']);
  });

  it('the shop name may come in another order or punctuation in the refund line', () => {
    const result = runP(ghost(), [refund('Estorno Shop.com Loja Teste', 38475)], []);
    expect(result).toMatchObject({ divergences: [], refunded: 3 });
  });

  it('control: a refund of another shop or another amount cancels nothing', () => {
    expect(runP(ghost(), [refund('Estorno de Outra Loja', 38475)], []).refunded).toBe(0);
    expect(runP(ghost(), [], [refund('Loja Teste - Shop.com', 9999)]).refunded).toBe(0);
    expect(core(runP(ghost(), [], []).divergences).map((d) => d.kind)).toEqual(['ONLY_BANK', 'ONLY_BANK', 'ONLY_BANK']);
  });
});

describe('applyIgnores: "Ignorar esta diferença" per series (14/12/2026)', () => {
  const div = (description: string, total: number, amountCents: number, number = 1): InstallmentDivergence => ({
    kind: 'ONLY_BANK', description, number, total, amountCents, prumoMonth: null, bankMonth: '2026-12', transactionId: null, prumo: null, bank: null,
  });
  const check = (divergences: InstallmentDivergence[]) => ({ matched: 2, waiting: 0, awaitingBank: 0, refunded: 0, divergences });
  const ignore = { description: 'loja teste shop com', total: 18, amountCents: 38475 };

  it('the ignored series leaves the divergences, every installment of it, whatever the case or accents of the name', () => {
    const result = applyIgnores(check([div('LOJA TESTE - Shop.com', 18, 38475, 1), div('Loja Teste - Shop.com', 18, 38475, 2), div('Outra Loja', 3, 1000)]), [ignore]);
    expect(result.divergences.map((d) => d.description)).toEqual(['Outra Loja']);
    expect(result.matched).toBe(2);
  });

  it('it comes back when the amount or the number of installments at the bank changes', () => {
    expect(applyIgnores(check([div('Loja Teste - Shop.com', 18, 30000)]), [ignore]).divergences).toHaveLength(1);
    expect(applyIgnores(check([div('Loja Teste - Shop.com', 12, 38475)]), [ignore]).divergences).toHaveLength(1);
  });

  it('control: with nothing ignored the check is the same', () => {
    const c = check([div('Loja Teste - Shop.com', 18, 38475)]);
    expect(applyIgnores(c, [])).toEqual(c);
  });
});

describe('compareInstallments: a series confirmed from a bank capture (P50 03)', () => {
  it('the series the capture confirm creates (the one rule, by invoice) matches every installment the bank lists', async () => {
    const { installmentDates, installmentAmountsCents } = await import('../transactions/installment-rule.js');
    // 100,00 in 3x bought on 08/12/2026 on a card closing on the 2nd and due on the 9th.
    const dates = installmentDates(new Date(2026, 11, 8), 3, CLOSING).map(
      (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    );
    const cents = installmentAmountsCents(10000, 3);
    const series = dates.map((date, i) => ({ ...prumo(date, i + 1, 3, cents[i]!), sourceRef: i === 0 ? 'notif:of:linha-1' : `notif:of:linha-1:f${i}` }));
    // The bank charges 33,33 in each (1 cent less than Prumo's first): still the same installment.
    const listed = ['2027-01', '2027-02', '2027-03'].map((month, i) => bank(month, i + 1, 3, 3333, i === 0 ? 'POSTED' : 'PENDING'));

    const check = compareInstallments({ prumo: series, bank: listed, closingDay: CLOSING, dueDay: 9, today: '2027-03-10', fromMonth: '2027-01', toMonth: '2027-03' });

    expect(check).toMatchObject({ matched: 3, divergences: [] });
  });
});
