import { describe, expect, it } from 'vitest';
import type { CashFlowEventInput } from './cash-flow.js';
import { comparePurchase, installmentDueDates, type ComparisonInput } from './purchase-comparison.js';

// Invented numbers, worked out by hand. `netFactor(days)` is what 1 real kept today is worth, net of tax, after `days`.
const TODAY = '2026-11-15';
const noYield = () => 1;
const tenOf100 = installmentDueDates({ firstMonth: '2026-12', count: 10, today: TODAY, card: null }).map((date) => ({ date, cents: 10000 }));
const input = (over: Partial<ComparisonInput> = {}): ComparisonInput => ({
  today: TODAY,
  cashCents: 90000,
  downPaymentCents: 0,
  installments: tenOf100,
  cashbackPercent: 0,
  ownSharePercent: 100,
  netFactor: noYield,
  account: null,
  everydayMonthlyCents: 0,
  ...over,
});
const account = (startingBalanceCents: number, events: CashFlowEventInput[] = []) => ({ startingBalanceCents, events });
const event = (date: string, amountCents: number): CashFlowEventInput => ({ date, amountCents, description: 'x', source: 'recurrence', certainty: 'expected', sourceId: date, accountId: 'bank' });

describe('installmentDueDates', () => {
  it('without a card: the same day of each month, the last day when the month is shorter', () => {
    expect(installmentDueDates({ firstMonth: '2027-01', count: 3, today: '2026-12-31', card: null })).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
  });

  it('a first installment in the current month is paid today', () => {
    expect(installmentDueDates({ firstMonth: '2026-11', count: 2, today: TODAY, card: null })).toEqual(['2026-11-15', '2026-12-15']);
  });

  it('on a card: the due day of the invoice, in the next month when the card is due before it closes', () => {
    expect(installmentDueDates({ firstMonth: '2026-12', count: 2, today: TODAY, card: { closingDay: 10, dueDay: 17 } })).toEqual(['2026-12-17', '2027-01-17']);
    expect(installmentDueDates({ firstMonth: '2026-12', count: 2, today: TODAY, card: { closingDay: 26, dueDay: 3 } })).toEqual(['2027-01-03', '2027-02-03']);
  });

  it('never before today', () => {
    expect(installmentDueDates({ firstMonth: '2026-11', count: 1, today: '2026-11-20', card: { closingDay: 10, dueDay: 17 } })).toEqual(['2026-11-20']);
  });
});

describe('comparePurchase: the cost', () => {
  it('10x of 100 against 900 at once, with no yield: at once saves 100, and the hidden interest is about 2% a month', () => {
    const r = comparePurchase(input());
    expect(r).toMatchObject({ cheaper: 'CASH', recommended: 'CASH', reason: 'COST', savings: 100 });
    expect(r.installments).toMatchObject({ total: 1000, todayValue: 1000, firstDueDate: '2026-12-15' });
    expect(r.installments.monthlyInterestPct).toBeCloseTo(1.96, 1);
  });

  it('the yield of the money kept is taken off the price in installments', () => {
    // 1 installment of 1.000 in a month; what is kept grows 25%: 800 today pay for it
    const one = [{ date: '2026-12-15', cents: 100000 }];
    const r = comparePurchase(input({ installments: one, netFactor: () => 1.25 }));
    expect(r.installments.todayValue).toBe(800);
    expect(r).toMatchObject({ cheaper: 'INSTALLMENTS', savings: 100 });
  });

  it('the same price in 10x: any yield makes the installments better, and there is no hidden interest', () => {
    const r = comparePurchase(input({ cashCents: 100000, netFactor: (days) => 1 + days * 0.0003 }));
    expect(r.cheaper).toBe('INSTALLMENTS');
    expect(r.installments.monthlyInterestPct).toBeNull();
  });

  it('a difference of up to 0.5% of the price at once is a tie; one cent more is not', () => {
    const one = (cents: number) => [{ date: '2026-12-15', cents }];
    expect(comparePurchase(input({ cashCents: 100000, installments: one(100500) }))).toMatchObject({ cheaper: 'TIE', recommended: 'EITHER', reason: 'TIE' });
    expect(comparePurchase(input({ cashCents: 100000, installments: one(100501) })).cheaper).toBe('CASH');
    expect(comparePurchase(input({ cashCents: 1000, installments: one(1100) })).cheaper).toBe('TIE'); // at least R$ 1
  });

  it('the down payment is paid today at its full value', () => {
    const r = comparePurchase(input({ downPaymentCents: 20000, installments: [{ date: '2026-12-15', cents: 100000 }], netFactor: () => 1.25 }));
    expect(r.installments).toMatchObject({ total: 1200, todayValue: 1000, downPayment: 200 });
    expect(r).toMatchObject({ cheaper: 'CASH', savings: 100 });
  });

  it('the cashback is a percentage of the installments, received with the first one', () => {
    const r = comparePurchase(input({ installments: [{ date: '2026-12-15', cents: 100000 }], cashbackPercent: 5, netFactor: () => 1.25 }));
    expect(r.installments).toMatchObject({ cashback: 50, todayValue: 760, extraCost: 50, yieldGain: 190 }); // 800 - 50/1.25; 1000 - 50 - 900 = 50 more, less 190 of yield = 140 cheaper
    expect(r.savings).toBe(140);
  });

  it('a purchase split with someone: the saving is of the whole purchase, and my part of it is told apart', () => {
    expect(comparePurchase(input({ ownSharePercent: 50 }))).toMatchObject({ savings: 100, ownSavings: 50 });
  });

  it('without a yield to use, the installments are worth what they add up to', () => {
    const r = comparePurchase(input({ netFactor: null }));
    expect(r.installments.todayValue).toBe(1000);
  });
});

describe('comparePurchase: what the account can pay', () => {
  it('at once is cheaper but the money is not there: installments, saying how much is missing', () => {
    // 500 now, a bill of 100 on the 20th, 3.000 of salary on December 5
    const flow = account(50000, [event('2026-11-20', -10000), event('2026-12-05', 300000)]);
    const r = comparePurchase(input({ account: flow }));
    expect(r).toMatchObject({ cheaper: 'CASH', recommended: 'INSTALLMENTS', reason: 'MONEY', savings: 100 });
    expect(r.cash).toMatchObject({ fits: false, shortfall: 500, negativeOn: '2026-11-15' }); // 500 - 900 - the bill of 100
    expect(r.installments).toMatchObject({ fits: true, shortfall: 0 });
  });

  it('none fits: neither is recommended', () => {
    const r = comparePurchase(input({ account: account(5000) }));
    expect(r).toMatchObject({ recommended: 'NONE', reason: 'MONEY' });
    expect(r.installments).toMatchObject({ fits: false, shortfall: 950, negativeOn: '2026-12-15' }); // 50 - 10 x 100, below zero from the first one
  });

  it('an account already below zero without the purchase says since when', () => {
    const r = comparePurchase(input({ account: account(100000, [event('2027-02-01', -150000)]) }));
    expect(r.negativeWithoutPurchaseOn).toBe('2027-02-01');
    expect(r.recommended).toBe('NONE');
  });

  it('both fit: the cost decides; exactly zero left still fits', () => {
    expect(comparePurchase(input({ account: account(100000) }))).toMatchObject({ recommended: 'CASH', reason: 'COST' });
    expect(comparePurchase(input({ account: account(90000, [event('2026-12-01', 500000)]) })).cash.fits).toBe(true);
  });

  it('a tie where only one fits recommends the one that fits', () => {
    const r = comparePurchase(input({ cashCents: 100000, account: account(50000, [event('2026-12-01', 500000)]) }));
    expect(r).toMatchObject({ cheaper: 'TIE', recommended: 'INSTALLMENTS', reason: 'MONEY' });
  });

  it('with no account to look at, it says it does not know and the cost decides', () => {
    const r = comparePurchase(input({ account: null }));
    expect(r.cash.fits).toBeNull();
    expect(r.installments.fits).toBeNull();
    expect(r.recommended).toBe('CASH');
  });

  it('the down payment has to be in the account today too', () => {
    const flow = account(5000, [event('2026-12-01', 500000)]);
    expect(comparePurchase(input({ account: flow })).installments.fits).toBe(true);
    expect(comparePurchase(input({ account: flow, downPaymentCents: 20000 })).installments).toMatchObject({ fits: false, shortfall: 150, negativeOn: '2026-11-15' });
  });

  it('takes the everyday spending of each day off the account, from tomorrow on', () => {
    // 365 a month = 12 a day; 30 days to the only installment = 360
    const one = { installments: [{ date: '2026-12-15', cents: 50000 }], cashCents: 45000 };
    const without = comparePurchase(input({ ...one, account: account(80000) }));
    expect(without).toMatchObject({ recommended: 'CASH', cash: { fits: true } });
    const daily = comparePurchase(input({ ...one, account: account(80000), everydayMonthlyCents: 36500 }));
    expect(daily.cash).toMatchObject({ fits: false, shortfall: 10 }); // 800 - 450 - 360
    expect(daily.installments).toMatchObject({ fits: false, shortfall: 60, negativeOn: '2026-12-15' }); // 800 - 348 - 12 - 500
    expect(comparePurchase(input({ ...one, account: account(81000), everydayMonthlyCents: 36500 })).cash.fits).toBe(true); // to the cent
  });

  it('looks at most 12 months ahead', () => {
    const far = installmentDueDates({ firstMonth: '2026-12', count: 24, today: TODAY, card: null }).map((date) => ({ date, cents: 10000 }));
    const r = comparePurchase(input({ installments: far, account: account(125000) }));
    expect(r.checkedUntil).toBe('2027-11-15');
    expect(r.installments.fits).toBe(true); // 12 installments of 100 inside the period
  });
});
