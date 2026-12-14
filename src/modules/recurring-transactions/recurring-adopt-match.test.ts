import { describe, expect, it } from 'vitest';

import { ADOPT_DAYS_AFTER, ADOPT_DAYS_BEFORE, adoptWindowStart, matchAdoptable, rankAdoptable, similarName } from './recurring-adopt-match.js';
import { recurrenceNameKeys } from './recurring-aliases.js';

// Invented data only.
const names = recurrenceNameKeys('Seguro Alfa', ['Pg *Alfa Seguros Digital']);
const base = { names, expectedAmounts: [90], dueDay: '2026-10-24', foreignNames: new Set<string>() };
const row = (id: string, description: string, amount: number, date: string) => ({ id, description, amount, date });

describe('similarName', () => {
  it('matches when one compact name contains the other (6+ letters)', () => {
    expect(similarName('alfa seguros digital', names)).toBe(true); // capture without the "Pg *" prefix
    expect(similarName('pg alfa seguros digital sp', names)).toBe(true);
    expect(similarName('seguroalfa', names)).toBe(true); // spaces do not matter
  });

  it('does not match short or unrelated names', () => {
    expect(similarName('seguro beta', names)).toBe(false);
    expect(similarName('alfa', names)).toBe(false); // too short to stand for the name
    expect(similarName('', names)).toBe(false);
  });
});

describe('adoptWindowStart', () => {
  it('is the earlier of 7 days before the due day and the first of its month (the rule then keeps the day window)', () => {
    expect(adoptWindowStart('2026-11-03')).toBe('2026-10-27');
    expect(adoptWindowStart('2026-11-24')).toBe('2026-11-01');
    expect(ADOPT_DAYS_BEFORE).toBe(7);
    expect(ADOPT_DAYS_AFTER).toBe(3);
  });
});

describe('rankAdoptable', () => {
  it('takes the same name or alias when the amount is between half and one and a half of the expected one', () => {
    expect(rankAdoptable([row('a', 'Pg *Alfa Seguros Digital', 118.47, '2026-10-23')], base)).toEqual(['a']);
    expect(rankAdoptable([row('a', 'SEGURO ALFA', 45, '2026-10-21')], base)).toEqual(['a']); // exactly 50%
    expect(rankAdoptable([row('a', 'SEGURO ALFA', 135, '2026-10-21')], base)).toEqual(['a']); // exactly 150%
  });

  it('does not take the same name when the amount is outside that band (a market of 35 is not the market of 800)', () => {
    expect(rankAdoptable([row('a', 'SEGURO ALFA', 10, '2026-10-21')], base)).toEqual([]);
    expect(rankAdoptable([row('a', 'SEGURO ALFA', 44.1, '2026-10-21')], base)).toEqual([]);
    expect(rankAdoptable([row('a', 'SEGURO ALFA', 135.7, '2026-10-21')], base)).toEqual([]);
  });

  it('keeps the day window (7 before to 3 after) for the same name on the own account too: a late payment is not the next month', () => {
    const own = (date: string) => ({ ...row('a', 'Seguro Alfa', 90, date), accountId: 'acc' });
    const ctx = { ...base, accountId: 'acc' };
    expect(rankAdoptable([own('2026-10-17')], ctx)).toEqual(['a']);
    expect(rankAdoptable([own('2026-10-27')], ctx)).toEqual(['a']);
    expect(rankAdoptable([own('2026-10-16')], ctx)).toEqual([]);
    expect(rankAdoptable([own('2026-10-28')], ctx)).toEqual([]);
  });

  it('the band is taken against any expected value (full or discounted)', () => {
    expect(rankAdoptable([row('a', 'Seguro Alfa', 39, '2026-10-24')], { ...base, expectedAmounts: [90, 80] })).toEqual([]);
    expect(rankAdoptable([row('a', 'Seguro Alfa', 39, '2026-10-24')], { ...base, expectedAmounts: [90, 80, 60] })).toEqual(['a']);
  });

  it('takes a similar name only with a close amount and near the due day', () => {
    const near = row('near', 'Alfa Seguros Digital', 92, '2026-10-23');
    expect(rankAdoptable([near], base)).toEqual(['near']);
    expect(rankAdoptable([{ ...near, amount: 120 }], base)).toEqual([]); // amount too far (> 10%)
    expect(rankAdoptable([{ ...near, date: '2026-10-10' }], base)).toEqual([]); // 14 days before the due day
    expect(rankAdoptable([{ ...near, date: '2026-10-28' }], base)).toEqual([]); // 4 days after
    expect(rankAdoptable([{ ...near, date: '2026-10-17' }], base)).toEqual(['near']); // 7 days before
    expect(rankAdoptable([{ ...near, date: '2026-10-27' }], base)).toEqual(['near']); // 3 days after
  });

  it('accepts the amount of any expected value (full or discounted)', () => {
    expect(rankAdoptable([row('a', 'Alfa Seguros Digital', 80, '2026-10-24')], { ...base, expectedAmounts: [90, 80] })).toEqual(['a']);
  });

  it('never takes a similar name that is exactly the name of another recurrence', () => {
    const foreignNames = recurrenceNameKeys('Alfa Seguros Digital', []);
    expect(rankAdoptable([row('a', 'Alfa Seguros Digital', 90, '2026-10-24')], base)).toEqual(['a']); // similar to the alias…
    expect(rankAdoptable([row('a', 'Alfa Seguros Digital', 90, '2026-10-24')], { ...base, foreignNames })).toEqual([]); // …but exactly another recurrence's name
  });

  it('prefers the same name, then the closest day, then the closest amount', () => {
    const ranked = rankAdoptable(
      [
        row('similar', 'Alfa Seguros Digital', 90, '2026-10-24'),
        row('far', 'Seguro Alfa', 50, '2026-10-18'),
        row('close', 'Seguro Alfa', 50, '2026-10-21'),
        row('similar-off', 'Alfa Seguros Digital', 95, '2026-10-24'),
      ],
      base,
    );
    expect(ranked).toEqual(['close', 'far', 'similar', 'similar-off']);
  });
});

describe('matchAdoptable (P34 L1: one rule for the job, the forecast and the manual entry)', () => {
  const rent = { names: recurrenceNameKeys('Aluguel', []), expectedAmounts: [1500], dueDay: '2026-12-08', foreignNames: new Set<string>(), accountId: 'checking', otherAccountIds: new Set(['card']) };
  const entry = (id: string, description: string, amount: number, date: string, accountId: string) => ({ id, description, amount, date, accountId });

  it('matches the rent typed by hand on 08/12 with the recurrence of 08/12', () => {
    expect(matchAdoptable([entry('manual', 'Aluguel', 1500, '2026-12-08', 'checking')], rent)).toEqual([{ id: 'manual', differentAccount: false, linkable: true }]);
  });

  it('does not match a row of another account with another name', () => {
    expect(matchAdoptable([entry('gym', 'Mensalidade Academia', 1500, '2026-12-08', 'card')], rent)).toEqual([]);
  });

  it('matches the same service charged on another account and says the account differs', () => {
    expect(matchAdoptable([entry('card-row', 'Aluguel', 1500, '2026-12-09', 'card')], rent)).toEqual([{ id: 'card-row', differentAccount: true, linkable: true }]);
    expect(matchAdoptable([entry('card-row', 'Pg *Aluguel Digital', 1480, '2026-12-05', 'card')], rent)).toEqual([{ id: 'card-row', differentAccount: true, linkable: true }]);
  });

  it('on another account the amount and the window must both fit (the same name alone is not enough)', () => {
    expect(matchAdoptable([entry('far-amount', 'Aluguel', 400, '2026-12-08', 'card')], rent)).toEqual([]);
    expect(matchAdoptable([entry('far-day', 'Aluguel', 1500, '2026-12-20', 'card')], rent)).toEqual([]);
    expect(matchAdoptable([entry('early', 'Aluguel', 1500, '2026-12-01', 'card')], rent)).toEqual([{ id: 'early', differentAccount: true, linkable: true }]);
  });

  it('prefers the row of the recurrence account over the same name on another account', () => {
    const rows = [entry('other', 'Aluguel', 1500, '2026-12-08', 'card'), entry('own', 'Aluguel', 1500, '2026-12-08', 'checking')];
    expect(matchAdoptable(rows, rent).map((m) => m.id)).toEqual(['own', 'other']);
  });

  it('keeps the old contract: rankAdoptable without account data matches as before', () => {
    expect(rankAdoptable([{ id: 'a', description: 'Aluguel', amount: 1400, date: '2026-12-02' }], { ...rent, accountId: undefined })).toEqual(['a']);
  });
});

describe('matchAdoptable: which other accounts may stand for the recurrence (two people, two accounts)', () => {
  const sub = { names: recurrenceNameKeys('Assinatura Alfa', []), expectedAmounts: [40], dueDay: '2026-12-08', foreignNames: new Set<string>(), accountId: 'mine' };
  const entry = (id: string, accountId: string) => ({ id, description: 'Assinatura Alfa', amount: 40, date: '2026-12-08', accountId });

  it('a row on a card linked to the recurrence account covers it, flagged as another account', () => {
    expect(matchAdoptable([entry('card', 'my-card')], { ...sub, otherAccountIds: new Set(['my-card']) })).toEqual([{ id: 'card', differentAccount: true, linkable: true }]);
  });

  it('a row on the account of someone else in the household never covers it', () => {
    expect(matchAdoptable([entry('hers', 'her-card')], { ...sub, otherAccountIds: new Set(['my-card']) })).toEqual([]);
    expect(matchAdoptable([entry('hers', 'her-card')], sub)).toEqual([]);
  });

  it('an unlinkable row can still be listed (the read-only report) but is flagged', () => {
    expect(matchAdoptable([entry('hers', 'her-card')], { ...sub, includeUnlinkable: true })).toEqual([{ id: 'hers', differentAccount: true, linkable: false }]);
  });

  it('a linkable row comes before an unlinkable one', () => {
    const rows = [entry('hers', 'her-card'), entry('card', 'my-card')];
    expect(matchAdoptable(rows, { ...sub, otherAccountIds: new Set(['my-card']), includeUnlinkable: true }).map((m) => m.id)).toEqual(['card', 'hers']);
  });
});

describe('matchAdoptable: pairs the user undid and the month the row is marked for', () => {
  const rent = { names: recurrenceNameKeys('Aluguel', []), expectedAmounts: [1500], dueDay: '2026-12-08', foreignNames: new Set<string>(), accountId: 'checking' };
  const entry = (extra: Record<string, unknown> = {}) => ({ id: 'row', description: 'Aluguel', amount: 1500, date: '2026-12-08', accountId: 'checking', ...extra });

  it('never takes a row the user undid for this recurrence', () => {
    expect(matchAdoptable([entry()], { ...rent, rejectedIds: new Set(['row']) })).toEqual([]);
    expect(matchAdoptable([entry()], { ...rent, rejectedIds: new Set(['other']) })).toHaveLength(1);
  });

  it('a row marked for November does not cover December', () => {
    expect(matchAdoptable([entry({ date: '2026-12-03', competenceMonth: '2026-11' })], rent)).toEqual([]);
  });

  it('a row marked for the occurrence month (or left unmarked) does cover it', () => {
    expect(matchAdoptable([entry({ competenceMonth: '2026-12' })], rent)).toHaveLength(1);
    expect(matchAdoptable([entry({ competenceMonth: null })], rent)).toHaveLength(1);
  });

  it('a row paid at the end of the month before and marked for the next month covers the next month', () => {
    expect(matchAdoptable([entry({ date: '2026-12-30', competenceMonth: '2027-01' })], { ...rent, dueDay: '2027-01-05' })).toHaveLength(1);
    expect(matchAdoptable([entry({ date: '2026-12-30', competenceMonth: '2026-12' })], { ...rent, dueDay: '2027-01-05' })).toEqual([]);
  });

  it('with a reference month (a voucher that refers to the next month) the due month and the reference month are both accepted', () => {
    const voucher = { ...rent, referenceMonth: '2027-01' };
    expect(matchAdoptable([entry({ competenceMonth: '2027-01' })], voucher)).toHaveLength(1);
    expect(matchAdoptable([entry({ competenceMonth: '2026-12' })], voucher)).toHaveLength(1);
    expect(matchAdoptable([entry({ competenceMonth: '2026-11' })], voucher)).toEqual([]);
  });
});

describe('matchAdoptable: a recurrence that follows the last value, and a payment early in the month', () => {
  const light = { names: recurrenceNameKeys('Conta de Luz', []), expectedAmounts: [180], dueDay: '2026-12-15', foreignNames: new Set<string>(), accountId: 'checking' };
  const entry = (amount: number, date = '2026-12-14') => ({ id: 'row', description: 'Conta de Luz', amount, date, accountId: 'checking' });

  it('a fixed amount keeps the band of 50% to 150%', () => {
    expect(matchAdoptable([entry(290)], light)).toEqual([]); // 161%
  });

  it('a recurrence that follows the last value takes the same name from 30% to 300% of the forecast (a bill of 290 against 180)', () => {
    const variable = { ...light, followsLastAmount: true };
    expect(matchAdoptable([entry(290)], variable)).toHaveLength(1);
    expect(matchAdoptable([entry(54)], variable)).toHaveLength(1); // exactly 30%
    expect(matchAdoptable([entry(540)], variable)).toHaveLength(1); // exactly 300%
    expect(matchAdoptable([entry(53)], variable)).toEqual([]);
    expect(matchAdoptable([entry(541)], variable)).toEqual([]);
  });

  it('with the month start allowed, the own account takes the same name from the first of the due month (paid on the 1st, due on the 10th)', () => {
    const condo = { names: recurrenceNameKeys('Condominio', []), expectedAmounts: [600], dueDay: '2026-12-10', foreignNames: new Set<string>(), accountId: 'checking' };
    const early = { id: 'row', description: 'Condominio', amount: 600, date: '2026-12-01', accountId: 'checking' };
    expect(matchAdoptable([early], condo)).toEqual([]); // strict window: 9 days before
    expect(matchAdoptable([early], { ...condo, ownMonthStart: true })).toHaveLength(1);
    expect(matchAdoptable([{ ...early, date: '2026-11-30' }], { ...condo, ownMonthStart: true })).toEqual([]); // the month before, more than 7 days away
  });

  it('the month start never reaches before the month nor past the day window after, and never helps another account or a similar name', () => {
    const condo = { names: recurrenceNameKeys('Condominio', []), expectedAmounts: [600], dueDay: '2026-12-10', foreignNames: new Set<string>(), accountId: 'checking', ownMonthStart: true, otherAccountIds: new Set(['card']) };
    expect(matchAdoptable([{ id: 'a', description: 'Condominio', amount: 600, date: '2026-11-20', accountId: 'checking' }], condo)).toEqual([]);
    expect(matchAdoptable([{ id: 'b', description: 'Condominio', amount: 600, date: '2026-12-14', accountId: 'checking' }], condo)).toEqual([]);
    expect(matchAdoptable([{ id: 'c', description: 'Condominio', amount: 600, date: '2026-12-01', accountId: 'card' }], condo)).toEqual([]);
  });
});

// P44 L4: a row paid by a person (no account) is only the occurrence of a recurrence with that same payer
describe('matchAdoptable with a payer (P44 L4)', () => {
  const ctx = { ...base, accountId: 'acc' };
  const plain = (id: string, paidByPersonId: string | null) => ({ ...row(id, 'Seguro Alfa', 90, '2026-10-24'), accountId: null as string | null, paidByPersonId });

  it('a common recurrence never adopts a row that has a payer, even with no account and the same name and amount', () => {
    expect(rankAdoptable([plain('a', 'pessoa-1')], ctx)).toEqual([]);
    // the same row without a payer (and no account) is still adoptable, as before
    expect(rankAdoptable([plain('a', null)], ctx)).toEqual(['a']);
  });

  it('a recurrence with a payer adopts a row of the SAME payer only', () => {
    const withPayer = { ...ctx, paidByPersonId: 'pessoa-1' };
    expect(rankAdoptable([plain('a', 'pessoa-1')], withPayer)).toEqual(['a']);
    expect(rankAdoptable([plain('a', 'pessoa-2')], withPayer)).toEqual([]);
  });

  it('a recurrence with a payer never adopts a row of an account or a row with no payer', () => {
    const withPayer = { ...ctx, paidByPersonId: 'pessoa-1' };
    expect(rankAdoptable([{ ...row('a', 'Seguro Alfa', 90, '2026-10-24'), accountId: 'acc', paidByPersonId: null }], withPayer)).toEqual([]);
    expect(rankAdoptable([plain('a', null)], withPayer)).toEqual([]);
  });
});
