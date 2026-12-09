const SAO_PAULO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * 'YYYY-MM-DD' of the calendar day in Sao Paulo at the given instant. Between 21:00 and 24:00 in Sao Paulo the UTC day is
 * already the next one, so "today" for due dates and "atrasado" must come from this, not from the UTC day.
 */
export function saoPauloToday(now: Date = new Date()): string {
  return SAO_PAULO_DAY.format(now);
}
