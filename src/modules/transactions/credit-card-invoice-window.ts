/**
 * Invoice window of a card month (month = 1..12) as UTC date-only bounds, to compare with @db.Date columns (stored as
 * UTC midnight). With a closing day the invoice runs from the closing day of the previous month to the day before the
 * closing day of this one, both ends inclusive (7 Jan to 6 Feb for closing day 7 and month 2024-02); without one it is
 * the calendar month (callers pass the effective closing day: the explicit one or due day - 7). Local-time bounds made Prisma truncate both ends to the UTC day in time zones behind UTC, which
 * counted the closing day in two invoices.
 */
export function creditCardInvoiceWindow(year: number, month: number, closingDay: number | null | undefined) {
  if (closingDay) {
    // A closing day past the end of a short month closes on that month's last day (30 in February is the 28th), so
    // every window starts where the previous one ended and the closing date never spills into the next month.
    const closeOn = (zeroBasedMonth: number) => Math.min(closingDay, new Date(Date.UTC(year, zeroBasedMonth + 1, 0)).getUTCDate());
    return {
      start: new Date(Date.UTC(year, month - 2, closeOn(month - 2))),
      end: new Date(Date.UTC(year, month - 1, closeOn(month - 1) - 1)),
      previousStart: new Date(Date.UTC(year, month - 3, closeOn(month - 3))),
    };
  }
  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 0)),
    previousStart: new Date(Date.UTC(year, month - 2, 1)),
  };
}
