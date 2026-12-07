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
 *
 * With the card's closing day the rule dates by the INVOICE: installment i falls in the invoice of the purchase + i. A
 * closing day past the end of a short month closes on its last day, so the February window of a card that closes on the
 * 29th, 30th or 31st ends on the 26th, 27th or 27th (the 28th closes it) and "the same day next month" can fall in the
 * next invoice, leaving one invoice empty and two installments in another. When the date falls outside the window of its
 * invoice it moves to the nearest day inside it. Without a closing day (a sheet row, an account without a card) the
 * invoice is not known and the dates are the plain monthly ones.
 */
export function installmentDates(first: Date, count: number, closingDay?: number | null): Date[] {
  const day = first.getDate();
  const base = first.getFullYear() * 12 + first.getMonth();
  const lastDayOf = (ordinal: number) => new Date(Math.floor(ordinal / 12), (ordinal % 12) + 1, 0).getDate();
  const at = (ordinal: number, dayOfMonth: number) => new Date(Math.floor(ordinal / 12), ordinal % 12, dayOfMonth, 0, 0, 0, 0);
  const closeOn = (ordinal: number) => Math.min(closingDay!, lastDayOf(ordinal));
  // Invoice (ordinal of the month it is named after) of the purchase: it starts on the closing day of the month before.
  const firstInvoice = closingDay && day >= closeOn(base) ? base + 1 : base;
  return Array.from({ length: count }, (_, i) => {
    const natural = at(base + i, Math.min(day, lastDayOf(base + i)));
    if (!closingDay) return natural;
    const invoice = firstInvoice + i;
    const start = at(invoice - 1, closeOn(invoice - 1));
    const end = at(invoice, closeOn(invoice) - 1);
    return natural < start ? start : natural > end ? end : natural;
  });
}
