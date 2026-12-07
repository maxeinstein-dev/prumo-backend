import { describe, expect, it } from 'vitest';
import { effectiveRating, pendingAnswers, planPurchases, ratingFromAnswers, validateQuestions } from './ratings.js';

// Carteira L16b (specs/investimentos-carteira-fase2.md section 7): the rating of an asset, typed or from the user's own
// yes/no questions, and the purchases a contribution registers. Invented values only.

describe('ratingFromAnswers: the share of "yes" x 10, rounded', () => {
  it('5 of 6 "yes" is 8; 3 of 6 is 5; 1 of 6 is 2; none is 0; all is 10', () => {
    expect(ratingFromAnswers(5, 6)).toBe(8);
    expect(ratingFromAnswers(3, 6)).toBe(5);
    expect(ratingFromAnswers(1, 6)).toBe(2);
    expect(ratingFromAnswers(0, 4)).toBe(0);
    expect(ratingFromAnswers(4, 4)).toBe(10);
  });
  it('with no question there is no rating', () => {
    expect(ratingFromAnswers(0, 0)).toBeNull();
  });
});

describe('effectiveRating: the answers win over the typed rating', () => {
  it('an asset with answers takes the rating of its answers, counting every question of its type (unanswered is not "yes")', () => {
    expect(effectiveRating({ typed: 3, questionsCount: 6, yesCount: 5, answered: 6 })).toBe(8);
    expect(effectiveRating({ typed: null, questionsCount: 6, yesCount: 3, answered: 4 })).toBe(5);
  });
  it('an asset with no answer keeps the typed rating, or none', () => {
    expect(effectiveRating({ typed: 7, questionsCount: 6, yesCount: 0, answered: 0 })).toBe(7);
    expect(effectiveRating({ typed: null, questionsCount: 0, yesCount: 0, answered: 0 })).toBeNull();
  });
  it('when the questions of the type are all removed, the typed rating is back', () => {
    expect(effectiveRating({ typed: 4, questionsCount: 0, yesCount: 0, answered: 0 })).toBe(4);
  });
});

describe('pendingAnswers: the questions still to answer to close the rating (they count as "no" meanwhile)', () => {
  it('an asset rated by answers misses the questions it has not answered', () => {
    expect(pendingAnswers({ typed: null, questionsCount: 10, answered: 7 })).toBe(3);
    expect(pendingAnswers({ typed: 5, questionsCount: 10, answered: 9 })).toBe(1);
    expect(pendingAnswers({ typed: null, questionsCount: 10, answered: 10 })).toBe(0);
  });
  it('an asset with no rating at all misses every question of its type; one with a typed rating and no answer misses none', () => {
    expect(pendingAnswers({ typed: null, questionsCount: 6, answered: 0 })).toBe(6);
    expect(pendingAnswers({ typed: 7, questionsCount: 6, answered: 0 })).toBe(0);
    expect(pendingAnswers({ typed: null, questionsCount: 0, answered: 0 })).toBe(0);
  });
});

describe('validateQuestions: the user writes them; the app brings none', () => {
  it('keeps the text trimmed, in order', () => {
    expect(validateQuestions([{ text: '  Tem mais de 10 imóveis? ' }, { id: 'q2', text: 'Vacância abaixo de 10%?' }])).toEqual([
      { text: 'Tem mais de 10 imóveis?' },
      { id: 'q2', text: 'Vacância abaixo de 10%?' },
    ]);
  });
  it('refuses an empty one, a repeated one (ignoring case), one too long, or more than 20', () => {
    expect(() => validateQuestions([{ text: '   ' }])).toThrow(/empty/i);
    expect(() => validateQuestions([{ text: 'Liquidez alta?' }, { text: 'liquidez ALTA?' }])).toThrow(/twice/i);
    expect(() => validateQuestions([{ text: 'x'.repeat(201) }])).toThrow(/200/);
    expect(() => validateQuestions(Array.from({ length: 21 }, (_, i) => ({ text: `Pergunta ${i}?` })))).toThrow(/20/);
  });
  it('an empty list clears the questions of the type', () => {
    expect(validateQuestions([])).toEqual([]);
  });
});

describe('planPurchases: what "Registrar compras" creates', () => {
  const buy = (positionId: string, date: string, quantity: number | null, amountCents: number) => ({ positionId, date, quantity, amountCents });

  it('creates each purchase, and skips one the capture of the broker already brought (same asset, day and quantity)', () => {
    const r = planPurchases(
      [buy('a', '2026-12-07', 3, 30_000), buy('b', '2026-12-07', 6, 18_000), buy('c', '2026-12-07', null, 20_000)],
      [
        { positionId: 'a', date: '2026-12-07', quantity: 3 },
        { positionId: 'b', date: '2026-12-06', quantity: 6 },
      ],
    );
    expect(r.create.map((p) => p.positionId)).toEqual(['b', 'c']);
    expect(r.skipped.map((p) => p.positionId)).toEqual(['a']);
  });

  it('fixed income (no quantity) is skipped only when an existing purchase of that day has the same amount', () => {
    const r = planPurchases([buy('c', '2026-12-07', null, 20_000)], [{ positionId: 'c', date: '2026-12-07', quantity: null, amountCents: 20_000 }]);
    expect(r.create).toEqual([]);
    expect(r.skipped).toHaveLength(1);
  });

  it('refuses a purchase of zero, a fraction of a quota, or the same asset twice', () => {
    expect(() => planPurchases([buy('a', '2026-12-07', 3, 0)], [])).toThrow(/above zero/i);
    expect(() => planPurchases([buy('a', '2026-12-07', 2.5, 25_000)], [])).toThrow(/whole/i);
    expect(() => planPurchases([buy('a', '2026-12-07', 1, 100), buy('a', '2026-12-07', 2, 200)], [])).toThrow(/twice/i);
  });
});
