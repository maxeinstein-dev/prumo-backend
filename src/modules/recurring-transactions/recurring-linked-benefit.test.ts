import { describe, expect, it } from 'vitest';
import { linkedBenefitOf } from './recurring-linked-benefit.js';

// Invented data only.
describe('linkedBenefitOf', () => {
  it('a recurrence fed by a per-business-day benefit carries its name and reference month offset', () => {
    expect(linkedBenefitOf({ employmentItem: { name: 'Vale', calcMode: 'PER_BUSINESS_DAY', referenceMonthOffset: 1 } })).toEqual({ name: 'Vale', referenceMonthOffset: 1 });
  });

  it('no benefit, or a fixed monthly item, is null', () => {
    expect(linkedBenefitOf({ employmentItem: null })).toBeNull();
    expect(linkedBenefitOf({})).toBeNull();
    expect(linkedBenefitOf({ employmentItem: { name: 'X', calcMode: 'FIXED_MONTHLY', referenceMonthOffset: 0 } })).toBeNull();
  });
});
