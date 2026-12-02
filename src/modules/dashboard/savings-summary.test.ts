import { describe, expect, it } from 'vitest';

import { CONFIRMED_MAX_ITEMS, buildSavingsSummary, type SavingsInput } from './savings-summary.js';

// P27 L5: the Economias screen. Invented names and values only.
const base: SavingsInput = {
  month: '2026-12',
  investmentsCategoryName: 'CUSTOM:inv',
  budgets: [{ categoryName: 'CUSTOM:inv', limitCents: 50000, measuredCents: 40000, paidCents: 30000, recurringCents: 0 }],
  investmentsCents: 100000,
  reservesCents: 5000,
  accumulatedEstimated: false,
  goals: { cents: 25000, count: 2 },
  otherAssets: { cents: 8000, estimated: true },
  debt: { cents: 180000, installmentInvoices: 3, lastMonth: '2027-02' },
  income: { receivedCents: 700000, expectedCents: 900000 },
  confirmed: { realizedCents: 0, decisions: [] },
};
const decision = (key: string, realizedCents: number, status = 'CONFIRMED') => ({ key, label: `Item ${key}`, status, realizedCents, confirmedMonths: 2, decidedMonth: '2026-10' });

describe('buildSavingsSummary', () => {
  it('gives the saved and the goal of the Investimentos budget, as the Inicio does', () => {
    const s = buildSavingsSummary(base);
    expect(s.savings).toEqual({ savedCents: 30000, goalCents: 50000, accumulatedCents: 105000, estimated: false });
  });

  it('says there is no goal without the Investimentos budget', () => {
    const s = buildSavingsSummary({ ...base, investmentsCategoryName: null });
    expect(s.savings).toMatchObject({ savedCents: 0, goalCents: null });
  });

  it('the big number is investments plus reserves and the lines below do not add to it', () => {
    const s = buildSavingsSummary(base);
    expect(s.accumulated.totalCents).toBe(105000);
    expect(s.accumulated.totalCents).toBe(s.savings.accumulatedCents);
    expect(s.accumulated.goals).toEqual({ cents: 25000, count: 2 });
    expect(s.accumulated.investments).toEqual({ cents: 100000, estimated: false });
    expect(s.accumulated.otherAssets).toEqual({ cents: 8000, estimated: true });
  });

  it('passes the debt as a positive number with the count of invoices that still have a parcel', () => {
    const s = buildSavingsSummary(base);
    expect(s.accumulated.debt).toEqual({ cents: 180000, installmentInvoices: 3, lastMonth: '2027-02' });
  });

  it('keeps a debt that could not be read as null', () => {
    expect(buildSavingsSummary({ ...base, debt: null }).accumulated.debt).toBeNull();
  });

  it('tells the income received from the expected one', () => {
    expect(buildSavingsSummary(base).income).toEqual({ receivedCents: 700000, expectedCents: 900000 });
  });

  it('shows only the confirmed decisions, the biggest first, up to three, and counts them all', () => {
    const s = buildSavingsSummary({
      ...base,
      confirmed: {
        realizedCents: 9000,
        decisions: [decision('a', 1000), decision('b', 4000), decision('r', 7000, 'RETURNED'), decision('c', 2000), decision('d', 500), decision('p', 0, 'PENDING')],
      },
    });
    expect(CONFIRMED_MAX_ITEMS).toBe(3);
    expect(s.confirmed?.realizedCents).toBe(9000);
    expect(s.confirmed?.count).toBe(4);
    expect(s.confirmed?.items.map((i) => i.key)).toEqual(['b', 'c', 'a']);
    expect(s.confirmed?.items[0]).toEqual({ key: 'b', label: 'Item b', realizedCents: 4000, confirmedMonths: 2, decidedMonth: '2026-10' });
  });

  it('keeps the confirmed block null when the review could not be read', () => {
    expect(buildSavingsSummary({ ...base, confirmed: null }).confirmed).toBeNull();
  });
});
