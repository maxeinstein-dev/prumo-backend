import { prisma } from '../../shared/db/prisma.js';
import { loadGoalSavingsFlows } from '../open-finance/open-finance.savings.goals.js';
import { addMonth, monthsBetween } from './savings-goals.planning.js';
import { loadGoalValues, type GoalValue } from './savings-goals.values.js';
import { changeSince, correctedIncomeCents, incomeAtPaceCents, monthsUntil, priorityBefore, retirementNumbers, type RetirementChange, type RetirementNumbers } from './savings-goals.retirement.js';

/**
 * Reads what the retirement goals need and answers their numbers (the math is in savings-goals.retirement.ts). Nothing is
 * stored: the month before comes from the dated movements and quotes of the positions and the confirmed moves of the
 * savings, or from the dated contributions of a goal moved by hand.
 */

interface DecimalLike {
  toNumber(): number;
}
export interface RetirementGoalRow {
  id: string;
  name: string;
  kind: string;
  targetAmount: DecimalLike;
  currentAmount: DecimalLike;
  targetDate: Date | null;
  createdAt: Date;
  retirementIncome: DecimalLike | null;
  retirementRealRate: DecimalLike | null;
  retirementIncomeMonth: string | null;
  retirementAge: number | null;
}

/** `retirement` of GET /savings-goals. Money units. */
export interface RetirementView {
  /** The income as typed, in the money of `incomeMonth`. */
  monthlyIncome: number;
  incomeMonth: string;
  /** The same income in the money of today (IPCA). */
  incomeToday: number;
  realRatePct: number;
  targetAge: number | null;
  monthsLeft: number;
  status: RetirementNumbers['status'];
  /** A month, in the money of today; null when the date passed. */
  requiredMonthly: number | null;
  /** The number of the start of the month before, with why it changed; null on a goal created this month. */
  previous: { month: string; requiredMonthly: number; change: number; direction: RetirementChange['direction']; reason: RetirementChange['reason']; contributed: number } | null;
  /** New money a month in the last full months (up to 12), and the income it would give at the date. */
  pace: { months: number; average: number; incomeAtDate: number } | null;
  /** The goal to complete first. */
  priorityGoal: { id: string; name: string } | null;
}

const PACE_MONTHS = 12;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const cents = (d: DecimalLike): number => Math.round(d.toNumber() * 100);
const dayBefore = (day: string): string => dayOf(new Date(Date.parse(`${day}T00:00:00.000Z`) - 86_400_000));

/** One dated flow of a goal: `keptCents` is what went in (or out); `incomeCents` what the assets paid. */
interface Flow {
  goalId: string;
  date: string;
  keptCents: number;
  incomeCents: number;
}

async function flowsOf(goalIds: readonly string[], fromPositions: ReadonlySet<string>): Promise<Flow[]> {
  const byHand = goalIds.filter((id) => !fromPositions.has(id));
  const [movements, savingsMoves, contributions] = await Promise.all([
    fromPositions.size === 0
      ? []
      : prisma.investmentMovement.findMany({
          where: { type: { in: ['BUY', 'SELL', 'INCOME'] }, position: { savingsGoalId: { in: [...fromPositions] } } },
          select: { type: true, date: true, amount: true, position: { select: { savingsGoalId: true } } },
        }),
    loadGoalSavingsFlows([...fromPositions]),
    byHand.length === 0 ? [] : prisma.savingsGoalContribution.findMany({ where: { goalId: { in: byHand } }, select: { goalId: true, date: true, amount: true } }),
  ]);
  return [
    ...movements.map((m) => {
      const amount = cents(m.amount);
      return { goalId: m.position.savingsGoalId!, date: dayOf(m.date), keptCents: m.type === 'BUY' ? amount : m.type === 'SELL' ? -amount : 0, incomeCents: m.type === 'INCOME' ? amount : 0 };
    }),
    ...savingsMoves.map((m) => ({ goalId: m.goalId, date: m.date, keptCents: m.cents, incomeCents: 0 })),
    ...contributions.map((c) => ({ goalId: c.goalId, date: dayOf(c.date), keptCents: cents(c.amount), incomeCents: 0 })),
  ];
}

/** New money a month over the last full months, from the first flow on. Income paid by the assets is not new money. */
function paceOf(flows: readonly Flow[], month: string): { months: number; averageCents: number } | null {
  const oldest = addMonth(month, -PACE_MONTHS);
  const first = flows.reduce<string | null>((min, f) => (min === null || f.date < min ? f.date : min), null)?.slice(0, 7);
  if (!first || first >= month) return null;
  const from = first > oldest ? first : oldest;
  const months = monthsBetween(from, addMonth(month, -1));
  const inWindow = flows.filter((f) => f.date.slice(0, 7) >= from && f.date.slice(0, 7) < month);
  return { months, averageCents: Math.round(inWindow.reduce((s, f) => s + f.keptCents - f.incomeCents, 0) / months) };
}

/** The view and the target of each retirement goal in `goals` (all the goals of the household: one may come before it). */
export async function loadRetirementViews(goals: readonly RetirementGoalRow[], values: ReadonlyMap<string, GoalValue>, today: string): Promise<Map<string, { targetCents: number; view: RetirementView }>> {
  const out = new Map<string, { targetCents: number; view: RetirementView }>();
  const mine = goals.flatMap((g) =>
    g.kind === 'RETIREMENT' && g.retirementIncome && g.retirementRealRate && g.retirementIncomeMonth && g.targetDate
      ? [{ goal: g, incomeCents: cents(g.retirementIncome), realRatePct: g.retirementRealRate.toNumber(), incomeMonth: g.retirementIncomeMonth, targetDate: dayOf(g.targetDate) }]
      : [],
  );
  if (mine.length === 0) return out;

  const month = today.slice(0, 7);
  const before = addMonth(month, -1);
  const ids = mine.map((m) => m.goal.id);
  const fromPositions = new Set(ids.filter((id) => values.has(id)));
  const [flows, valuesBefore, ipcaRows] = await Promise.all([
    flowsOf(ids, fromPositions),
    loadGoalValues([...fromPositions], dayBefore(`${before}-01`)),
    prisma.indexRate.findMany({ where: { index: 'IPCA' }, orderBy: { date: 'asc' }, select: { date: true, value: true } }),
  ]);
  const ipca = ipcaRows.map((r) => ({ month: dayOf(r.date).slice(0, 7), pct: r.value.toNumber() }));
  const others = goals.map((g) => ({
    id: g.id,
    name: g.name,
    kind: g.kind,
    targetDate: g.targetDate ? dayOf(g.targetDate) : null,
    reached: (values.get(g.id)?.valueCents ?? cents(g.currentAmount)) >= cents(g.targetAmount),
  }));

  for (const { goal, incomeCents, realRatePct, incomeMonth, targetDate } of mine) {
    const own = flows.filter((f) => f.goalId === goal.id);
    const balanceCents = values.get(goal.id)?.valueCents ?? cents(goal.currentAmount);
    const months = monthsUntil(month, targetDate);
    const incomeTodayCents = correctedIncomeCents(incomeCents, incomeMonth, ipca, month);
    const now = retirementNumbers({ incomeCents: incomeTodayCents, realRatePct, months, balanceCents });

    const contributedCents = own.filter((f) => f.date >= `${before}-01`).reduce((s, f) => s + f.keptCents, 0);
    const balanceBefore = fromPositions.has(goal.id) ? (valuesBefore.get(goal.id)?.valueCents ?? 0) : balanceCents - contributedCents;
    const then = retirementNumbers({ incomeCents: correctedIncomeCents(incomeCents, incomeMonth, ipca, before), realRatePct, months: monthsUntil(before, targetDate), balanceCents: balanceBefore });
    const comparable = dayOf(goal.createdAt).slice(0, 7) < month && now.requiredCents !== null && then.requiredCents !== null;
    const change = comparable ? changeSince({ nowCents: now.requiredCents!, beforeCents: then.requiredCents!, contributedCents }) : null;

    const pace = months > 0 ? paceOf(own, month) : null;
    const priority = priorityBefore({ id: goal.id, targetDate }, others);
    out.set(goal.id, {
      targetCents: now.targetCents,
      view: {
        monthlyIncome: incomeCents / 100,
        incomeMonth,
        incomeToday: incomeTodayCents / 100,
        realRatePct,
        targetAge: goal.retirementAge,
        monthsLeft: months,
        status: now.status,
        requiredMonthly: now.requiredCents === null ? null : now.requiredCents / 100,
        previous: change && { month: before, requiredMonthly: then.requiredCents! / 100, change: change.byCents / 100, direction: change.direction, reason: change.reason, contributed: contributedCents / 100 },
        pace: pace && { months: pace.months, average: pace.averageCents / 100, incomeAtDate: incomeAtPaceCents({ balanceCents, contributionCents: pace.averageCents, realRatePct, months }) / 100 },
        priorityGoal: priority && { id: priority.id, name: priority.name },
      },
    });
  }
  return out;
}
