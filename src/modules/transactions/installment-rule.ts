/**
 * The one rule that splits a purchase in installments (P31): used by the transactions service (form) and by the capture;
 * the card OFX import will use it too. Pure: no database, no service imports.
 */

/**
 * Amounts of the installments, in integer cents. Without `eachCents` the total is divided by `count` and the cents
 * that are left go to the FIRST installment (10000 in 3 -> 3334, 3333, 3333). With `eachCents` (the user corrected the
 * installment amount) every installment has that value.
 */
export function installmentAmountsCents(totalCents: number, count: number, eachCents?: number): number[] {
  if (eachCents !== undefined) return Array.from({ length: count }, () => eachCents);
  const base = Math.floor(totalCents / count);
  const rest = totalCents - base * count;
  return Array.from({ length: count }, (_, i) => (i === 0 ? base + rest : base));
}

/**
 * Dates of the installments: the first on the purchase day, installment i on the same day i months later, a day past the
 * end of that month cut to its last day (31/01 -> 28/02 -> 31/03). Every date is computed from the purchase date, never
 * from the previous installment, so the day does not drift down.
 * The invoice of each installment is NOT decided here: it comes from the card's invoice window over the date (the same
 * window a single purchase on that day gets), so nothing moves the anchor a month ahead (P31: the form used to, and the
 * window moved it again, a month late). Dates one month apart fall one per invoice.
 */
export function installmentDates(first: Date, count: number): Date[] {
  const year = first.getFullYear();
  const month = first.getMonth();
  const day = first.getDate();
  return Array.from({ length: count }, (_, i) => {
    const lastDay = new Date(year, month + i + 1, 0).getDate();
    return new Date(year, month + i, Math.min(day, lastDay), 0, 0, 0, 0);
  });
}
