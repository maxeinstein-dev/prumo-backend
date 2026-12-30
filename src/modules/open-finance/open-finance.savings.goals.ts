import { prisma } from '../../shared/db/prisma.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * The savings of the bank that are part of a goal, as the screens and the net worth read them: the estimate of the last
 * reading, or the registered balance while no reading came. Database only: nothing here asks the bank.
 */
interface DecimalLike {
  toNumber(): number;
}
const cents = (d: DecimalLike): number => Math.round(d.toNumber() * 100);
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

const VALUE_COLUMNS = { id: true, name: true, approxBalance: true, balanceAsOf: true, estimatedBalance: true, estimatedAt: true } as const;
interface ValueRow {
  approxBalance: DecimalLike | null;
  balanceAsOf: Date | null;
  estimatedBalance: DecimalLike | null;
  estimatedAt: Date | null;
}
function valueOf(row: ValueRow): { cents: number; date: string | null } {
  if (row.estimatedBalance) return { cents: cents(row.estimatedBalance), date: row.estimatedAt ? saoPauloToday(row.estimatedAt) : null };
  return { cents: row.approxBalance ? cents(row.approxBalance) : 0, date: row.balanceAsOf ? dayOf(row.balanceAsOf) : null };
}

export interface GoalSavings {
  id: string;
  name: string;
  cents: number;
  /** 'YYYY-MM-DD': the day of the reading (or of the registered balance). */
  date: string | null;
}

/** The confirmed moves of these savings after a day: positive = money put away. */
async function movedAfter(savingsIds: readonly string[], day: string): Promise<Array<{ savingsId: string; date: string; cents: number }>> {
  const rows = await prisma.transaction.findMany({
    where: { openFinanceSavingsId: { in: [...savingsIds] }, date: { gt: new Date(`${day}T00:00:00.000Z`) } },
    select: { openFinanceSavingsId: true, date: true, amount: true, fromAccountId: true },
  });
  return rows.map((r) => ({ savingsId: r.openFinanceSavingsId!, date: dayOf(r.date), cents: r.fromAccountId ? cents(r.amount) : -cents(r.amount) }));
}

/**
 * The savings of each goal. On a past day (`asOf`) the value is walked back over the confirmed moves; what it yielded
 * meanwhile is not taken off, and one linked later counts as if it were already there, so linking never looks like growth.
 */
export async function loadGoalSavings(goalIds: readonly string[], asOf: string = saoPauloToday()): Promise<Map<string, GoalSavings[]>> {
  const out = new Map<string, GoalSavings[]>();
  if (goalIds.length === 0) return out;
  const rows = await prisma.openFinanceSavings.findMany({ where: { savingsGoalId: { in: [...goalIds] } }, orderBy: { name: 'asc' }, select: { ...VALUE_COLUMNS, savingsGoalId: true } });
  const later = rows.length > 0 && asOf < saoPauloToday() ? await movedAfter(rows.map((r) => r.id), asOf) : [];
  for (const row of rows) {
    const value = valueOf(row);
    const back = later.filter((m) => m.savingsId === row.id).reduce((sum, m) => sum + m.cents, 0);
    out.set(row.savingsGoalId!, [...(out.get(row.savingsGoalId!) ?? []), { id: row.id, name: row.name, cents: value.cents - back, date: value.date }]);
  }
  return out;
}

/** Which of these goals have a savings linked. */
export async function goalIdsWithSavings(goalIds: readonly string[], db: Pick<typeof prisma, 'openFinanceSavings'> = prisma): Promise<Set<string>> {
  if (goalIds.length === 0) return new Set();
  const rows = await db.openFinanceSavings.findMany({ where: { savingsGoalId: { in: [...goalIds] } }, select: { savingsGoalId: true } });
  return new Set(rows.flatMap((r) => (r.savingsGoalId ? [r.savingsGoalId] : [])));
}

/** The moves of the savings of these goals that were confirmed: positive = money put away. */
export async function loadGoalSavingsFlows(goalIds: readonly string[]): Promise<Array<{ goalId: string; date: string; cents: number }>> {
  if (goalIds.length === 0) return [];
  const rows = await prisma.transaction.findMany({
    where: { openFinanceSavings: { savingsGoalId: { in: [...goalIds] } } },
    select: { date: true, amount: true, fromAccountId: true, openFinanceSavings: { select: { savingsGoalId: true } } },
  });
  return rows.map((r) => ({ goalId: r.openFinanceSavings!.savingsGoalId!, date: dayOf(r.date), cents: r.fromAccountId ? cents(r.amount) : -cents(r.amount) }));
}

const lastDayOf = (month: string): string => dayOf(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)));

/**
 * What the net worth counts outside the accounts, in cents by month: the savings that are a reserve (`goalSince`; the goal
 * itself may be gone, the money is still the user's). While a draft waits in the box its money is still in the balance of
 * the account (or not yet back in it), so it is taken off here: never counted twice, never lost. A past month is walked
 * back over the confirmed moves and is zero before the savings became the reserve.
 */
export async function loadReservesByMonth(householdId: string, months: readonly string[], today: string = saoPauloToday()): Promise<Map<string, number>> {
  const rows = await prisma.openFinanceSavings.findMany({ where: { householdId, goalSince: { not: null }, inPrumo: false }, select: { ...VALUE_COLUMNS, goalSince: true } });
  const out = new Map<string, number>();
  if (rows.length === 0 || months.length === 0) return out;
  const ids = rows.map((r) => r.id);
  const [moves, waiting] = await Promise.all([
    movedAfter(ids, lastDayOf(months[0]!)),
    prisma.capturedNotification.findMany({ where: { householdId, status: 'PENDING', package: 'open-finance', parsed: { path: ['kind'], equals: 'SAVINGS_MOVE' } }, select: { parsed: true } }),
  ]);
  const waitingCents = new Map<string, number>();
  for (const { parsed } of waiting) {
    const { savingsId, amountCents, type } = (parsed ?? {}) as { savingsId?: string; amountCents?: number; type?: string };
    if (!savingsId || typeof amountCents !== 'number') continue;
    waitingCents.set(savingsId, (waitingCents.get(savingsId) ?? 0) + (type === 'EXPENSE' ? amountCents : -amountCents));
  }
  const currentMonth = today.slice(0, 7);
  for (const month of months) {
    const end = lastDayOf(month);
    let total = 0;
    for (const row of rows) {
      if (end < dayOf(row.goalSince!)) continue;
      const back = month >= currentMonth ? 0 : moves.filter((m) => m.savingsId === row.id && m.date > end).reduce((sum, m) => sum + m.cents, 0);
      total += valueOf(row).cents - (waitingCents.get(row.id) ?? 0) - back;
    }
    out.set(month, total);
  }
  return out;
}
