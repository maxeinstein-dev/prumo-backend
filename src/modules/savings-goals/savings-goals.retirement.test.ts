import { describe, expect, it } from 'vitest';
import { changeSince, correctedIncomeCents, incomeAtPaceCents, monthsUntil, priorityBefore, retirementNumbers, retirementTargetCents } from './savings-goals.retirement.js';

/** Ticket "aporte necessário para a aposentadoria". Every value here is invented. */
describe('the contribution a retirement income needs', () => {
  it('1.000 a month at 5% real in 240 months from zero: 240.000 kept, 591,42 a month', () => {
    expect(retirementTargetCents(100_000, 5)).toBe(24_000_000);
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 5, months: 240, balanceCents: 0 })).toEqual({
      targetCents: 24_000_000,
      requiredCents: 59_142,
      status: 'contribute',
    });
  });

  it('what is already kept grows and lowers the contribution', () => {
    // 10.000,00 for 240 months at 5% real is worth 26.532,98: the contribution covers the other 213.467,02
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 5, months: 240, balanceCents: 1_000_000 }).requiredCents).toBe(52_603);
  });

  it('one month left: the contribution is the whole gap after one month of growth', () => {
    // 1.000 a month at 12% = 100.000,00; 99.000,00 grows 0,948879% in a month = 99.939,39
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 12, months: 1, balanceCents: 9_900_000 }).requiredCents).toBe(6_061);
  });

  it('never a negative contribution', () => {
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 5, months: 240, balanceCents: 24_000_000 })).toMatchObject({ status: 'reached', requiredCents: 0 });
    // 100.000,00 is worth 265.329,77 in 240 months: it gets there with no new contribution
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 5, months: 240, balanceCents: 10_000_000 })).toMatchObject({ status: 'on_track', requiredCents: 0 });
  });

  it('no month left and the goal not reached: no contribution to show', () => {
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 5, months: 0, balanceCents: 5_000_000 })).toMatchObject({ status: 'past_due', requiredCents: null });
    expect(retirementNumbers({ incomeCents: 100_000, realRatePct: 5, months: 0, balanceCents: 24_000_000 }).status).toBe('reached');
  });

  it('months until the date count calendar months, never below zero', () => {
    expect(monthsUntil('2030-01', '2030-02-28')).toBe(1);
    expect(monthsUntil('2030-01', '2050-01-01')).toBe(240);
    expect(monthsUntil('2030-01', '2030-01-31')).toBe(0);
    expect(monthsUntil('2030-01', '2029-06-01')).toBe(0);
  });
});

describe('the income in the money of today', () => {
  const ipca = [
    { month: '2030-01', pct: 9 },
    { month: '2030-02', pct: 1 },
    { month: '2030-03', pct: 2 },
  ];
  it('follows the IPCA of the months after the one it was set in, up to the month before', () => {
    expect(correctedIncomeCents(100_000, '2030-01', ipca, '2030-03')).toBe(101_000);
    expect(correctedIncomeCents(100_000, '2030-01', ipca, '2030-04')).toBe(103_020);
  });
  it('is the one typed while there is no newer IPCA', () => {
    expect(correctedIncomeCents(100_000, '2030-03', ipca, '2030-04')).toBe(100_000);
    expect(correctedIncomeCents(100_000, '2030-01', [], '2030-04')).toBe(100_000);
  });
});

describe('the income the current pace gives', () => {
  it('keeping the needed contribution gives the income wanted; keeping nothing gives none', () => {
    const at = (contributionCents: number) => incomeAtPaceCents({ balanceCents: 0, contributionCents, realRatePct: 5, months: 240 });
    expect(Math.abs(at(59_142) - 100_000)).toBeLessThanOrEqual(1);
    expect(at(0)).toBe(0);
  });
  it('a pace of more money out than in counts as zero, never negative', () => {
    expect(incomeAtPaceCents({ balanceCents: 0, contributionCents: -500, realRatePct: 5, months: 240 })).toBe(0);
  });
});

describe('why the number changed since the month before', () => {
  it('nothing kept: it went up because nothing was kept', () => {
    expect(changeSince({ nowCents: 59_600, beforeCents: 59_142, contributedCents: 0 })).toEqual({ direction: 'up', byCents: 458, reason: 'nothing_kept' });
  });
  it('money kept and the number down: the contribution explains it', () => {
    expect(changeSince({ nowCents: 58_000, beforeCents: 59_142, contributedCents: 90_000 })).toEqual({ direction: 'down', byCents: 1_142, reason: 'kept' });
  });
  it('kept less than needed: it goes up, and the amount kept says why', () => {
    expect(changeSince({ nowCents: 59_300, beforeCents: 59_142, contributedCents: 20_000 })).toMatchObject({ direction: 'up', reason: 'kept_less' });
  });
  it('against what was kept: the value of the assets moved it', () => {
    expect(changeSince({ nowCents: 60_000, beforeCents: 59_142, contributedCents: 80_000 })).toMatchObject({ direction: 'up', reason: 'assets' });
    expect(changeSince({ nowCents: 58_000, beforeCents: 59_142, contributedCents: 0 })).toMatchObject({ direction: 'down', reason: 'assets' });
  });
  it('more taken out than kept', () => {
    expect(changeSince({ nowCents: 60_000, beforeCents: 59_142, contributedCents: -10_000 })).toMatchObject({ direction: 'up', reason: 'taken_out' });
  });
  it('no change', () => {
    expect(changeSince({ nowCents: 59_142, beforeCents: 59_142, contributedCents: 59_142 })).toEqual({ direction: 'same', byCents: 0, reason: null });
  });
});

describe('the goal that comes before the retirement', () => {
  const goal = (id: string, over: Partial<{ kind: string; targetDate: string | null; reached: boolean }> = {}) => ({ id, name: id, kind: 'RESERVE', targetDate: '2031-06-01', reached: false, ...over });
  const before = (goals: ReturnType<typeof goal>[]) => priorityBefore({ id: 'ret', targetDate: '2050-01-01' }, goals)?.id ?? null;

  it('the one due sooner, and the next once it is reached', () => {
    const later = goal('later', { targetDate: '2033-01-01' });
    expect(before([later, goal('sooner')])).toBe('sooner');
    expect(before([later, goal('sooner', { reached: true })])).toBe('later');
  });
  it('the emergency reserve comes before every other one, with or without a date, while it is not complete', () => {
    const wedding = goal('wedding', { targetDate: '2030-06-01' });
    expect(before([wedding, goal('emergency', { kind: 'EMERGENCY', targetDate: null })])).toBe('emergency');
    expect(before([wedding, goal('emergency', { kind: 'EMERGENCY', targetDate: '2060-01-01' })])).toBe('emergency');
    expect(before([wedding, goal('emergency', { kind: 'EMERGENCY', targetDate: null, reached: true })])).toBe('wedding');
  });
  it('a goal without a date, due after it, a provision or the retirement itself never come first', () => {
    expect(before([goal('undated', { targetDate: null }), goal('after', { targetDate: '2051-01-01' }), goal('tax', { kind: 'PROVISION' }), goal('other', { kind: 'RETIREMENT' }), goal('ret')])).toBeNull();
  });
});
