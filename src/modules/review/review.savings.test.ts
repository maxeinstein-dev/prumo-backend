import { describe, expect, it } from 'vitest';
import { checkDecisions, type SavingsDecision, type SavingsRow } from './review.savings.js';

// Every value below is invented.
let seq = 0;
function row(date: string, cents: number, over: Partial<SavingsRow> = {}): SavingsRow {
  seq += 1;
  return {
    id: `s${seq}`,
    type: 'EXPENSE',
    description: 'Streaming Exemplo',
    amountCents: cents,
    date,
    month: date.slice(0, 7),
    paid: true,
    invoicePayment: false,
    recurringTransactionId: null,
    ...over,
  };
}

const decision = (over: Partial<SavingsDecision> = {}): SavingsDecision => ({
  kind: 'FIXED',
  key: 'streaming exemplo',
  label: 'Streaming Exemplo',
  categoryName: 'SUBSCRIPTIONS',
  decidedMonth: '2026-08',
  monthlyCents: 4000,
  recurrenceId: null,
  ...over,
});

describe('checkDecisions: did the charge really stop after "Cancelei"?', () => {
  it('no closed month after the decision yet: pending, nothing saved', () => {
    const [d] = checkDecisions([decision({ decidedMonth: '2026-11' })], [], '2026-12-05');
    expect(d).toMatchObject({ status: 'PENDING', confirmedMonths: 0, realizedCents: 0, months: [] });
  });

  it('three closed months without the charge: confirmed, 3 x the monthly cost saved', () => {
    const rows = [row('2026-08-10', 4000)];
    const [d] = checkDecisions([decision()], rows, '2026-12-05');
    expect(d).toMatchObject({ status: 'CONFIRMED', confirmedMonths: 3, realizedCents: 12000 });
    expect(d!.months).toEqual([
      { month: '2026-09', spentCents: 0, status: 'CONFIRMED' },
      { month: '2026-10', spentCents: 0, status: 'CONFIRMED' },
      { month: '2026-11', spentCents: 0, status: 'CONFIRMED' },
    ]);
  });

  it('the charge came back in October: returned; only September counts as saved', () => {
    const rows = [row('2026-10-10', 4000)];
    const [d] = checkDecisions([decision()], rows, '2026-12-05');
    expect(d).toMatchObject({ status: 'RETURNED', confirmedMonths: 1, realizedCents: 4000, returnedMonth: '2026-10' });
  });

  it('less than half of the cost in a month is not a return', () => {
    const rows = [row('2026-10-10', 1999)];
    const [d] = checkDecisions([decision()], rows, '2026-12-05');
    expect(d).toMatchObject({ status: 'CONFIRMED', confirmedMonths: 3 });
    expect(d!.months[1]).toEqual({ month: '2026-10', spentCents: 1999, status: 'CONFIRMED' });
  });

  it('the month in progress only flags a return, it never adds a saved month', () => {
    const quiet = checkDecisions([decision({ decidedMonth: '2026-11' })], [], '2026-12-20');
    expect(quiet[0]).toMatchObject({ status: 'PENDING', confirmedMonths: 0 });
    const back = checkDecisions([decision({ decidedMonth: '2026-11' })], [row('2026-12-03', 4000)], '2026-12-20');
    expect(back[0]).toMatchObject({ status: 'RETURNED', returnedMonth: '2026-12' });
  });

  it('the charge of the decided month itself (the one that led to "Cancelei") is not a return', () => {
    const [d] = checkDecisions([decision({ decidedMonth: '2026-12' })], [row('2026-12-02', 4000)], '2026-12-20');
    expect(d).toMatchObject({ status: 'PENDING', returnedMonth: null });
  });

  it('pending rows (a recurrence still generating) do not count as the charge coming back', () => {
    const rows = [row('2026-10-10', 4000, { paid: false })];
    expect(checkDecisions([decision()], rows, '2026-12-05')[0]).toMatchObject({ status: 'CONFIRMED', confirmedMonths: 3 });
  });

  it('the same place spelled with numbers still matches (normalized description)', () => {
    const rows = [row('2026-10-10', 4000, { description: 'STREAMING EXEMPLO 10/2026' })];
    expect(checkDecisions([decision()], rows, '2026-12-05')[0]).toMatchObject({ status: 'RETURNED' });
  });

  it('another place, an income, a refund or an invoice payment never counts', () => {
    const rows = [
      row('2026-10-10', 4000, { description: 'Outro Lugar' }),
      row('2026-10-11', 4000, { type: 'INCOME' }),
      row('2026-10-12', 4000, { invoicePayment: true }),
    ];
    expect(checkDecisions([decision()], rows, '2026-12-05')[0]).toMatchObject({ status: 'CONFIRMED' });
  });

  it('the planning month decides where a row counts', () => {
    const rows = [row('2026-10-30', 4000, { month: '2026-11' })];
    const [d] = checkDecisions([decision()], rows, '2026-12-05');
    expect(d).toMatchObject({ status: 'RETURNED', returnedMonth: '2026-11', confirmedMonths: 2 });
  });

  it('a key with a recurrence id suffix matches by its description part', () => {
    const rows = [row('2026-10-10', 4000)];
    expect(checkDecisions([decision({ key: 'streaming exemplo#r9' })], rows, '2026-12-05')[0]).toMatchObject({ status: 'RETURNED' });
  });

  it('a recurrence with no description (key rec:<id>) matches the rows it generated', () => {
    const rows = [row('2026-10-10', 4000, { description: null, recurringTransactionId: 'r7' })];
    const d = decision({ key: 'rec:r7', recurrenceId: 'r7' });
    expect(checkDecisions([d], rows, '2026-12-05')[0]).toMatchObject({ status: 'RETURNED' });
  });

  it('an ANT decision returns when the purchases there reach half of the old monthly total', () => {
    const d = decision({ kind: 'ANT', key: 'padaria exemplo', monthlyCents: 9000 });
    const rows = [row('2026-10-03', 2000, { description: 'Padaria Exemplo' }), row('2026-10-09', 2000, { description: 'Padaria Exemplo' })];
    expect(checkDecisions([d], rows, '2026-12-05')[0]).toMatchObject({ status: 'CONFIRMED' });
    rows.push(row('2026-10-15', 1000, { description: 'Padaria Exemplo' }));
    expect(checkDecisions([d], rows, '2026-12-05')[0]).toMatchObject({ status: 'RETURNED', returnedMonth: '2026-10' });
  });
});

describe('checkDecisions with the recurrence of the decision', () => {
  it('rows of ANOTHER recurrence with the same description do not count; unlinked ones (the bank) do', () => {
    const d = decision({ key: 'streaming exemplo#r2', recurrenceId: 'r2' });
    const other = [row('2026-10-10', 4000, { recurringTransactionId: 'r1' })];
    expect(checkDecisions([d], other, '2026-12-05')[0]).toMatchObject({ status: 'CONFIRMED', confirmedMonths: 3 });
    const bank = [row('2026-10-10', 4000, { recurringTransactionId: null })];
    expect(checkDecisions([d], bank, '2026-12-05')[0]).toMatchObject({ status: 'RETURNED' });
    const own = [row('2026-10-10', 4000, { recurringTransactionId: 'r2' })];
    expect(checkDecisions([d], own, '2026-12-05')[0]).toMatchObject({ status: 'RETURNED' });
  });

  it('an ANT habit only comes back with small purchases: one big purchase there is not the habit', () => {
    const d = decision({ kind: 'ANT', key: 'padaria exemplo', monthlyCents: 8000 });
    const rows = [row('2026-10-03', 10000, { description: 'Padaria Exemplo' })];
    expect(checkDecisions([d], rows, '2026-12-05')[0]).toMatchObject({ status: 'CONFIRMED' });
  });
});
