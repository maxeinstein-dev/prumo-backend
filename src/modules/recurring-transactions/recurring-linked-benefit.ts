/**
 * The per-business-day benefit of an employment that feeds a recurrence (Vale alimentação → the "Ifood" recurrence), as
 * the recurrence list shows it. The screen warns when the recurrence's reference month differs from the benefit's: the
 * benefit says which month a payment is for (offset 1 = paid the month before), and the recurrence must say the same, or
 * its occurrences count for the wrong month (P28: the January voucher paid in December showed in December).
 */
export interface LinkedBenefit {
  name: string;
  /** Same meaning as the recurrence's `competenceOffsetMonths`: reference month = payment month + offset. */
  referenceMonthOffset: number;
}

interface WithEmploymentItem {
  employmentItem?: { name: string; calcMode: string; referenceMonthOffset: number | null } | null;
}

export function linkedBenefitOf(row: WithEmploymentItem): LinkedBenefit | null {
  const item = row.employmentItem;
  if (!item || item.calcMode !== 'PER_BUSINESS_DAY') return null;
  return { name: item.name, referenceMonthOffset: item.referenceMonthOffset ?? 0 };
}

/** The recurrence offset a benefit offset maps to (0 is stored as null, "the month of the date"). */
export function recurrenceOffsetOf(referenceMonthOffset: number | null | undefined): number | null {
  return referenceMonthOffset ? referenceMonthOffset : null;
}
