import { describe, expect, it } from 'vitest';
import { STUDY_RETENTION_DAYS, investmentSourceRef, isInvestmentDraftKind, isXpKind, reinvestQuantity, saoPauloDay, studyCutoff, suggestedQuantity } from './capture-xp.js';

describe('suggestedQuantity (decision 4: executed amount / quote of the day, nearest integer, at least 1)', () => {
  it.each([
    [777, 8.26, 1], // 0.94 -> 1
    [2400, 8, 3],
    [1234, 10, 1], // 1.234 -> 1
    [1500, 10, 2], // 1.5 -> 2 (half rounds up)
    [1499, 10, 1],
    [40, 10, 1], // 0.04 -> never 0
    [10000, 12.5, 8],
  ])('%d cents at %d is %d', (cents, price, expected) => {
    expect(suggestedQuantity(cents, price)).toBe(expected);
  });

  it('gives no suggestion without a usable quote', () => {
    expect(suggestedQuantity(777, null)).toBeNull();
    expect(suggestedQuantity(777, 0)).toBeNull();
    expect(suggestedQuantity(777, -1)).toBeNull();
    expect(suggestedQuantity(777, Number.NaN)).toBeNull();
  });
});

describe('reinvestQuantity (automatic reinvestment, 14/12/2026): the quantity the capture brings, or a safe derivation from the quote', () => {
  it('uses the quantity the capture brings, whatever the quote says', () => {
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: 3, price: null })).toBe(3);
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: 3, price: 10 })).toBe(3);
  });

  it('derives it from the quote only when amount / price is a whole number of quotas within 3%', () => {
    expect(reinvestQuantity({ amountCents: 30150, capturedQuantity: undefined, price: 100.5 })).toBe(3);
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: undefined, price: 98.5 })).toBe(3); // 295.5 vs 300: 1.5%
    expect(reinvestQuantity({ amountCents: 1000, capturedQuantity: undefined, price: 10 })).toBe(1);
  });

  it('refuses to guess: a small amount of a dear quota, a fraction, a quote too far, no quote, a bad quantity', () => {
    expect(reinvestQuantity({ amountCents: 360, capturedQuantity: undefined, price: 100 })).toBeNull(); // 0.036 quota is not 1
    expect(reinvestQuantity({ amountCents: 15000, capturedQuantity: undefined, price: 100 })).toBeNull(); // 1.5 quota
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: undefined, price: 90 })).toBeNull(); // 3 quotas = 270, 10% off
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: undefined, price: null })).toBeNull();
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: undefined, price: 0 })).toBeNull();
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: 0, price: null })).toBeNull();
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: -2, price: null })).toBeNull();
    expect(reinvestQuantity({ amountCents: 30000, capturedQuantity: 'tres', price: null })).toBeNull();
  });
});

describe('kinds', () => {
  it('knows the XP kinds and which of them make a draft', () => {
    expect(isXpKind('XP_INCOME')).toBe(true);
    expect(isXpKind('XP_STUDY')).toBe(true);
    expect(isXpKind('CARD_PURCHASE')).toBe(false);
    expect(isXpKind(null)).toBe(false);
    expect(isInvestmentDraftKind('XP_INCOME')).toBe('INCOME');
    expect(isInvestmentDraftKind('XP_REINVEST_DONE')).toBe('BUY');
    expect(isInvestmentDraftKind('XP_REINVEST_NOTICE')).toBeNull();
    expect(isInvestmentDraftKind('XP_STUDY')).toBeNull();
  });

  it('the movement reference is the capture reference of a transaction (one per household)', () => {
    expect(investmentSourceRef('abc')).toBe('notif:abc');
  });
});

describe('dates', () => {
  it('uses the Brasilia day of the notification (21:09 there is already the next UTC day)', () => {
    expect(saoPauloDay(new Date('2026-11-25T00:09:00.000Z'))).toBe('2026-11-24');
    expect(saoPauloDay(new Date('2026-11-24T15:00:00.000Z'))).toBe('2026-11-24');
  });

  it('keeps the study captures for 60 days', () => {
    expect(STUDY_RETENTION_DAYS).toBe(60);
    expect(studyCutoff(new Date('2026-11-25T12:00:00.000Z')).toISOString()).toBe('2026-09-26T12:00:00.000Z');
  });
});
