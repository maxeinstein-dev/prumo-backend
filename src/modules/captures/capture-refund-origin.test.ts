import { describe, expect, it } from 'vitest';

import { namesTheSameStore, refundCandidates, refundOrigin, type RefundPurchase } from './capture-refund-origin.js';

/** P50 07: the purchase a refund the bank lists on the card gives back. Invented stores and values only. */
const CARD = 'card-1';
const OTHER_CARD = 'card-2';
const refund = (cents: number, description = 'Estorno de Streaming Exemplo', day = '2026-12-15') => ({ accountId: CARD, cents, day, description });
const purchase = (id: string, over: Partial<RefundPurchase> = {}): RefundPurchase => ({
  transactionId: id,
  accountId: CARD,
  description: 'Streaming Exemplo',
  date: '2026-12-05',
  totalCents: 3990,
  refundedCents: 0,
  plain: true,
  categoryName: 'SUBSCRIPTIONS',
  ...over,
});

describe('refundOrigin (P50 07)', () => {
  it('a purchase of the same store and value 10 days before: that purchase', () => {
    expect(refundOrigin(refund(3990), [purchase('p-1')])).toEqual({
      transactionId: 'p-1',
      description: 'Streaming Exemplo',
      date: '2026-12-05',
      amountCents: 3990,
      categoryName: 'SUBSCRIPTIONS',
    });
  });

  it('two equal purchases of the same store: no origin (a wrong origin is worse than none)', () => {
    expect(refundOrigin(refund(3990), [purchase('p-1'), purchase('p-2', { date: '2026-11-05' })])).toBeNull();
  });

  it('a smaller credit and one larger purchase of the store: that purchase', () => {
    expect(refundOrigin(refund(1500), [purchase('p-1')])?.transactionId).toBe('p-1');
  });

  it('a smaller credit and two larger purchases of the store: no origin', () => {
    expect(refundOrigin(refund(1500), [purchase('p-1'), purchase('p-2', { totalCents: 5000 })])).toBeNull();
  });

  it('one purchase of the same value wins over larger ones of the same store', () => {
    expect(refundOrigin(refund(3990), [purchase('p-1'), purchase('p-2', { totalCents: 9990 })])?.transactionId).toBe('p-1');
  });

  it('a purchase of another store: no origin', () => {
    expect(refundOrigin(refund(3990), [purchase('p-1', { description: 'Padaria Exemplo' })])).toBeNull();
  });

  it('not a candidate: another card, after the credit, older than 120 days, not a plain purchase, refunded in full or without room', () => {
    const out = [
      purchase('p-card', { accountId: OTHER_CARD }),
      purchase('p-after', { date: '2026-12-16' }),
      purchase('p-old', { date: '2026-08-16' }),
      purchase('p-not-plain', { plain: false }),
      purchase('p-full', { refundedCents: 3990 }),
      purchase('p-room', { totalCents: 5000, refundedCents: 4000 }),
    ];
    expect(refundCandidates(refund(3990), out)).toEqual([]);
    expect(refundOrigin(refund(3990), out)).toBeNull();
    // 120 days back is still in.
    expect(refundCandidates(refund(3990), [purchase('p-edge', { date: '2026-08-17' })]).map((p) => p.transactionId)).toEqual(['p-edge']);
  });

  it('the store is read without the refund words, accents and case, and without " - Parcela N/M"', () => {
    expect(refundOrigin(refund(3990, 'ESTORNO DE STREAMING EXEMPLO'), [purchase('p-1', { description: 'Stréaming Exemplo - Parcela 1/3' })])?.transactionId).toBe('p-1');
    expect(refundOrigin(refund(3990, 'Estorno'), [purchase('p-1')])).toBeNull();
  });

  it('".com" is not a store (P50 19): neither two ".Com" stores nor a text with only refund words name the same one', () => {
    expect(namesTheSameStore('Estorno de compra (Lojaficticia)', 'Lojaficticia.Com')).toBe(true);
    expect(namesTheSameStore('Estorno Lojaficticia.Com', 'Lojaficticia')).toBe(true);
    expect(namesTheSameStore('Estorno Outraloja.Com', 'Lojaficticia.Com')).toBe(false);
    expect(namesTheSameStore('Estorno de compra .com', 'Lojaficticia.Com')).toBe(false);
    expect(namesTheSameStore('Estorno Lojaficticia.Com', 'Compra .Com')).toBe(false);
  });

  it('the candidates come closest first, for the user to pick another one', () => {
    const list = refundCandidates(refund(1500), [purchase('p-far', { date: '2026-10-01' }), purchase('p-near', { date: '2026-12-10' })]);
    expect(list.map((p) => p.transactionId)).toEqual(['p-near', 'p-far']);
  });
});
