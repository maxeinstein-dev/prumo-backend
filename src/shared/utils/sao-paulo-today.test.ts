import { describe, expect, it } from 'vitest';
import { saoPauloToday, saoPauloTodayDate } from './sao-paulo-today.js';

describe('saoPauloToday (P34 L2: "atrasado" uses the Sao Paulo day, not the UTC day)', () => {
  it('at 22:30 in Sao Paulo the day is still the same day (UTC is already the next one)', () => {
    expect(saoPauloToday(new Date('2026-12-09T01:30:00.000Z'))).toBe('2026-12-08');
  });

  it('the day changes at midnight in Sao Paulo (03:00 UTC)', () => {
    expect(saoPauloToday(new Date('2026-12-09T02:59:59.000Z'))).toBe('2026-12-08');
    expect(saoPauloToday(new Date('2026-12-09T03:00:00.000Z'))).toBe('2026-12-09');
  });

  it('mid-day is the same day in both zones', () => {
    expect(saoPauloToday(new Date('2026-12-08T15:00:00.000Z'))).toBe('2026-12-08');
  });
});

describe('saoPauloTodayDate (the same day as a UTC-midnight date value, comparable with @db.Date columns)', () => {
  it('at 22:30 in Sao Paulo it is still that day, at UTC midnight', () => {
    expect(saoPauloTodayDate(new Date('2026-12-09T01:30:00.000Z')).toISOString()).toBe('2026-12-08T00:00:00.000Z');
  });

  it('changes at midnight in Sao Paulo', () => {
    expect(saoPauloTodayDate(new Date('2026-12-09T03:00:00.000Z')).toISOString()).toBe('2026-12-09T00:00:00.000Z');
  });
});
