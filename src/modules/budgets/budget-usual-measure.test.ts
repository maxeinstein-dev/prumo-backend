import { describe, expect, it } from 'vitest';
import { usualMeasure } from './budget-usual-measure.js';

// P39 L1: a ceiling created without saying how it is measured takes the measure the other budgets already have.
// Every value is invented.
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
const b = (categoryName: string, measure: string, month: string, over: Record<string, unknown> = {}) => ({ categoryName, type: 'EXPENSE', measure, month: utc(`${month}-01`), endMonth: null as Date | null, ...over });

describe('usualMeasure', () => {
  it('uses the measure of the budgets in force in the month; the most common one when they differ', () => {
    const rows = [b('FOOD', 'OWN_SHARE', '2026-10'), b('TRANSPORT', 'OWN_SHARE', '2026-10'), b('LEISURE', 'WHOLE', '2026-10')];
    expect(usualMeasure(rows, '2026-12')).toBe('OWN_SHARE');
  });

  it('the General budget decides when there are several measures', () => {
    const rows = [b('FOOD', 'OWN_SHARE', '2026-10'), b('TRANSPORT', 'OWN_SHARE', '2026-10'), b('GENERAL', 'WHOLE', '2026-10')];
    expect(usualMeasure(rows, '2026-12')).toBe('WHOLE');
  });

  it('with none in force in the month, uses the most recent earlier month that had budgets', () => {
    const rows = [
      b('FOOD', 'WHOLE', '2026-03', { endMonth: utc('2026-03-01') }),
      b('LEISURE', 'OWN_SHARE', '2026-08', { endMonth: utc('2026-08-01') }),
      b('TRANSPORT', 'OWN_SHARE', '2026-08', { endMonth: utc('2026-08-01') }),
    ];
    expect(usualMeasure(rows, '2026-12')).toBe('OWN_SHARE');
  });

  it('a budget that starts after the month does not count', () => {
    expect(usualMeasure([b('FOOD', 'OWN_SHARE', '2027-02')], '2026-12')).toBe('WHOLE');
  });

  it('income budgets are ignored, and with no budget anywhere it is WHOLE', () => {
    expect(usualMeasure([], '2026-12')).toBe('WHOLE');
    expect(usualMeasure([{ ...b('SALARY', 'WHOLE', '2026-10'), type: 'INCOME' }], '2026-12')).toBe('WHOLE');
  });
});
