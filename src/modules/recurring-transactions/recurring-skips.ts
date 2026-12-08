import type { Prisma } from '../../generated/prisma/client.js';
import { dayString } from './recurring-dates.js';

/** How many skipped dates a recurrence carries on its list and single read (newest first). */
export const SKIPPED_DATES_SHOWN = 6;

/**
 * P34 L3: the history of "Pular este mês", for the recurrences of one household: 'YYYY-MM-DD' due dates, newest first.
 * One query for the whole list.
 */
export async function loadSkippedDates(
  db: Pick<Prisma.TransactionClient, 'recurringSkip'>,
  householdId: string,
  recurringIds: readonly string[],
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (recurringIds.length === 0) return map;
  const rows = await db.recurringSkip.findMany({
    where: { householdId, recurringTransactionId: { in: [...recurringIds] } },
    select: { recurringTransactionId: true, dueDate: true },
    orderBy: [{ dueDate: 'desc' }],
  });
  for (const row of rows) {
    const list = map.get(row.recurringTransactionId) ?? [];
    if (list.length < SKIPPED_DATES_SHOWN) list.push(dayString(row.dueDate));
    map.set(row.recurringTransactionId, list);
  }
  return map;
}
