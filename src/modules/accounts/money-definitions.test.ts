import { describe, expect, it } from 'vitest';
import { accumulatedCents, buildCardDebtSummary, goalsHeldCents, moneyInAccountsByCurrency, moneyInAccountsCents } from './money-definitions.js';

// P36 L1. Invented data only.
describe('moneyInAccountsCents', () => {
  it('adds checking, savings and wallet; the investment and the card are not money in the account', () => {
    const accounts = [
      { type: 'CHECKING', balanceCents: 100000 },
      { type: 'CASH', balanceCents: 5000 },
      { type: 'SAVINGS', balanceCents: 20000 },
      { type: 'INVESTMENT', balanceCents: 500000 },
      { type: 'CREDIT', balanceCents: 135000 },
    ];
    expect(moneyInAccountsCents(accounts)).toBe(125000);
  });

  it('keeps a negative balance (an overdrawn account lowers the money)', () => {
    expect(moneyInAccountsCents([{ type: 'CHECKING', balanceCents: 10000 }, { type: 'CHECKING', balanceCents: -2550 }])).toBe(7450);
  });

  it('by currency, with the same rule', () => {
    expect(
      moneyInAccountsByCurrency([
        { type: 'CHECKING', currency: 'BRL', balanceCents: 1000 },
        { type: 'CHECKING', currency: 'USD', balanceCents: 310 },
        { type: 'CREDIT', currency: 'BRL', balanceCents: 999 },
      ]),
    ).toEqual({ BRL: 1000, USD: 310 });
  });
});

describe('buildCardDebtSummary', () => {
  it('adds the cards: total, invoice of the month apart, parcels and the last month', () => {
    const summary = buildCardDebtSummary([
      { accountId: 'a', name: 'Cartao A', debt: { cents: 135000, installmentInvoices: 3, lastMonth: '2027-02', currentInvoiceCents: 45000, currentInvoiceAmountCents: 45000, previousOpenCents: 0, currentInvoiceMonth: '2026-12', currentInvoiceDueDate: '2027-01-05', currentInvoiceState: 'closed' } },
      { accountId: 'b', name: 'Cartao B', debt: { cents: 20000, installmentInvoices: 0, lastMonth: null, currentInvoiceCents: 10000, currentInvoiceAmountCents: 12000, previousOpenCents: 10000, currentInvoiceMonth: '2027-01', currentInvoiceDueDate: '2027-01-12', currentInvoiceState: 'open' } },
    ]);
    expect(summary).toEqual({
      totalCents: 155000,
      currentInvoiceCents: 55000,
      currentInvoiceAmountCents: 57000,
      previousOpenCents: 10000,
      installmentInvoices: 3,
      lastMonth: '2027-02',
      cards: [
        { accountId: 'a', name: 'Cartao A', totalCents: 135000, currentInvoiceCents: 45000, currentInvoiceMonth: '2026-12', dueDate: '2027-01-05', state: 'closed' },
        { accountId: 'b', name: 'Cartao B', totalCents: 20000, currentInvoiceCents: 10000, currentInvoiceMonth: '2027-01', dueDate: '2027-01-12', state: 'open' },
      ],
    });
  });

  it('no card: nothing owed', () => {
    expect(buildCardDebtSummary([])).toMatchObject({ totalCents: 0, currentInvoiceCents: 0, lastMonth: null, cards: [] });
  });
});

describe('accumulated', () => {
  it('a goal worth its positions is not added: the investments already hold its value', () => {
    const goals = [{ id: 'trip', currentCents: 80000 }, { id: 'fii-goal', currentCents: 123456 }];
    expect(goalsHeldCents(goals, new Set(['fii-goal']))).toBe(80000);
  });

  it('a goal linked to an investment account is not added: that account is already in the investments', () => {
    const goals = [
      { id: 'trip', currentCents: 80000, accountId: null },
      { id: 'broker-goal', currentCents: 40000, accountId: 'broker' },
      // a goal in a checking account stays in the accumulated (and in the money in accounts too, decision 3)
      { id: 'checking-goal', currentCents: 25000, accountId: 'checking' },
    ];
    expect(goalsHeldCents(goals, new Set(), new Set(['broker']))).toBe(105000);
  });

  it('goals plus investments', () => {
    expect(accumulatedCents({ goalsCents: 80000, investmentsCents: 520000 })).toBe(600000);
    expect(accumulatedCents({ investmentsCents: 520000 })).toBe(520000);
  });
});
