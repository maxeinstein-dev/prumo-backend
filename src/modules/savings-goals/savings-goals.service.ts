import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { NotFoundError, CodedError } from '../../shared/errors/index.js';
import type {
  CreateSavingsGoalInput,
  UpdateSavingsGoalInput,
  AddToSavingsGoalInput,
  ListSavingsGoalsQuery,
} from './savings-goals.schema.js';
import { allocatedCentsByAccount, plannedCentsFor, type GoalKind } from './savings-goals.planning.js';
import { assertNoLinkedPositions, planGoalOf, toCents, type GoalRow } from './savings-goals.contributions.js';
import { retirementTargetCents } from './savings-goals.retirement.js';
import { loadRetirementViews, type RetirementGoalRow, type RetirementView } from './savings-goals.retirement.loader.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';
import { goalIdsWithOwnValue, loadGoalValues, type GoalValue } from './savings-goals.values.js';
import { coverageOf, loadUsualSpending } from './savings-goals.coverage.js';

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

/** The plan fields of a goal, as the rules below read them. */
interface PlanState {
  kind: GoalKind;
  accountId: string | null;
  monthlyContribution: number | null;
  contributionDay: number | null;
  dueMonth: string | null;
}

/** Cross-field rules of the planned contribution, checked on the resulting state (so partial updates cannot break them). */
export function assertPlanConsistent(s: PlanState): void {
  if (s.kind === 'PROVISION') {
    if (!s.dueMonth) throw new CodedError('GOAL_PROVISION_NEEDS_DUE_MONTH', 'A provision needs the month it is due (dueMonth)');
    if (!s.accountId) throw new CodedError('GOAL_NO_ACCOUNT', 'A provision needs the account the money is kept in');
    if (s.contributionDay === null) throw new CodedError('GOAL_NEEDS_CONTRIBUTION_DAY', 'A provision needs the day of the month to put money aside (contributionDay)');
  } else if (s.dueMonth) {
    throw new CodedError('GOAL_DUE_MONTH_ONLY_PROVISION', 'dueMonth is only for provisions');
  }
  if (s.monthlyContribution !== null) {
    if (!s.accountId) throw new CodedError('GOAL_NO_ACCOUNT', 'A monthly contribution needs the account the money is kept in');
    if (s.contributionDay === null) throw new CodedError('GOAL_NEEDS_CONTRIBUTION_DAY', 'A monthly contribution needs the day of the month (contributionDay)');
  }
}

/** The premises of a retirement goal, as they are stored. */
interface RetirementState {
  income: number | null;
  realRatePct: number | null;
  targetDate: Date | null;
}

/** The target of a retirement (reais), from its income and real rate; refused while one of them, or the date, is missing. */
function retirementTarget(s: RetirementState): number {
  if (s.income === null || s.realRatePct === null || !s.targetDate) {
    throw new CodedError('GOAL_RETIREMENT_INCOMPLETE', 'A retirement goal needs the monthly income, the real rate a year and the date');
  }
  return retirementTargetCents(toCents(s.income), s.realRatePct) / 100;
}

type GoalWithPlan = GoalRow & {
  householdId: string;
  targetDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** Where this month's planned contribution stands: nothing planned, pending (plan, none made) or done (one or more made). */
export interface ThisMonth {
  month: string;
  status: 'none' | 'pending' | 'done';
  /** 'YYYY-MM-DD' contribution day of the month; null when no day. */
  date: string | null;
  /** What is still planned for the month (0 when done or nothing planned). */
  plannedAmount: number;
  /** What was put in this month. */
  contributedAmount: number;
}

export function thisMonthOf(goal: GoalRow, month: string, contributedCents: number, contributions: number, fromPositions = false): ThisMonth {
  const plan = planGoalOf(goal);
  const date = plan.contributionDay === null ? null : `${month}-${String(plan.contributionDay).padStart(2, '0')}`;
  if (contributions > 0) return { month, status: 'done', date, plannedAmount: 0, contributedAmount: contributedCents / 100 };
  // A goal worth its positions takes no manual contribution: nothing is planned to put in by hand.
  const planned = !fromPositions && plan.accountId && plan.contributionDay !== null ? plannedCentsFor(plan, month, plan.targetCents - plan.currentCents) : 0;
  return { month, status: planned > 0 ? 'pending' : 'none', date, plannedAmount: planned / 100, contributedAmount: 0 };
}

/**
 * JSON shape of a goal: Decimals as numbers, plus progress.
 *
 * With `positions` (open investment positions linked, P21 L4) the current amount is their value (calculated on read, the
 * stored `current_amount` is left alone and hidden): `remaining` never goes below zero and `percentage` is NOT capped,
 * since the market can take the goal past its target (the screen clamps the bar). Without it, nothing changes.
 *
 * The savings of the bank linked to it are part of that value and come one by one in `savings`, always estimates.
 *
 * With `retirement` (savings-goals.retirement.loader.ts) the target is the one of today, corrected by the inflation.
 */
export function serializeGoal(goal: GoalWithPlan & Record<string, unknown>, positions: GoalValue | null = null, retirement: { targetCents: number; view: RetirementView } | null = null) {
  const target = retirement ? retirement.targetCents / 100 : goal.targetAmount.toNumber();
  const current = positions ? positions.valueCents / 100 : goal.currentAmount.toNumber();
  const percentage = target > 0 ? (current / target) * 100 : 0;
  // The stored premises stay inside: a screen reads them in `retirement`
  const { retirementIncome: _income, retirementRealRate: _rate, retirementIncomeMonth: _month, retirementAge: _age, ...row } = goal;
  return {
    ...(row as typeof goal),
    ...(retirement && { retirement: retirement.view }),
    targetAmount: target,
    currentAmount: current,
    monthlyContribution: goal.monthlyContribution ? goal.monthlyContribution.toNumber() : null,
    remaining: positions ? Math.max(0, toCents(target) - positions.valueCents) / 100 : target - current,
    percentage: Math.round(percentage * 100) / 100,
    isCompleted: current >= target,
    fromPositions: positions !== null,
    positionsCount: positions?.positionsCount ?? 0,
    valueDate: positions?.valueDate ?? null,
    estimated: positions?.estimated ?? false,
    noQuote: positions?.noQuote ?? false,
    savings: (positions?.savings ?? []).map((s) => ({ id: s.id, name: s.name, balance: s.cents / 100, date: s.date, estimated: true })),
  };
}

async function assertAccountOfHousehold(accountId: string, householdId: string) {
  const account = await prisma.account.findFirst({ where: { id: accountId, householdId, isActive: true } });
  if (!account) throw new NotFoundError('Account');
}

/**
 * Create a new savings goal
 */
export async function createSavingsGoal(input: CreateSavingsGoalInput, today: Date = new Date()) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new CodedError('REQUEST_INCOMPLETE', 'householdId is required');
  }
  const householdId = input.householdId;

  const { name, currentAmount, targetDate } = input;
  const isRetirement = input.kind === 'RETIREMENT';
  const targetAmount = isRetirement
    ? retirementTarget({ income: input.monthlyIncome ?? null, realRatePct: input.realRatePct ?? null, targetDate: targetDate ?? null })
    : input.targetAmount;
  if (targetAmount === undefined) throw new CodedError('REQUEST_INCOMPLETE', 'targetAmount is required');

  // Verify current amount doesn't exceed target
  if (!isRetirement && currentAmount > targetAmount) {
    throw new CodedError('GOAL_CURRENT_OVER_TARGET', 'Current amount cannot exceed target amount');
  }

  assertPlanConsistent({
    kind: input.kind ?? 'RESERVE',
    accountId: input.accountId ?? null,
    monthlyContribution: input.monthlyContribution ?? null,
    contributionDay: input.contributionDay ?? null,
    dueMonth: input.dueMonth ?? null,
  });

  // Verify account if provided
  if (input.accountId) {
    await assertAccountOfHousehold(input.accountId, householdId);
  }

  const goal = await prisma.savingsGoal.create({
    data: {
      householdId,
      accountId: input.accountId,
      name,
      targetAmount: new Prisma.Decimal(targetAmount),
      currentAmount: new Prisma.Decimal(currentAmount),
      targetDate,
      kind: input.kind ?? 'RESERVE',
      monthlyContribution: input.monthlyContribution !== undefined ? new Prisma.Decimal(input.monthlyContribution) : null,
      contributionDay: input.contributionDay ?? null,
      dueMonth: input.dueMonth ?? null,
      ...(isRetirement && {
        retirementIncome: new Prisma.Decimal(input.monthlyIncome!),
        retirementRealRate: new Prisma.Decimal(input.realRatePct!),
        retirementIncomeMonth: saoPauloToday(today).slice(0, 7),
        retirementAge: input.targetAge ?? null,
      }),
    },
  });

  return serializeGoal(goal as never);
}

/**
 * Get savings goal by ID
 */
export async function getSavingsGoal(goalId: string, opts: { valued?: boolean } = {}) {
  const goal = await prisma.savingsGoal.findUnique({
    where: { id: goalId },
  });

  if (!goal) {
    throw new NotFoundError('Savings goal');
  }

  // `valued: false` is for the routes that only need the household (permission check): no position is read
  if (opts.valued === false) return serializeGoal(goal as never);
  return serializeGoal(goal as never, (await loadGoalValues([goal.id])).get(goal.id) ?? null);
}

/**
 * List savings goals for a household. Each goal carries `thisMonth`: where its planned contribution of the current
 * month stands (nothing planned, pending, done).
 */
export async function listSavingsGoals(query: ListSavingsGoalsQuery & { today?: Date }) {
  const { householdId } = query;
  const month = dayOf(query.today ?? new Date()).slice(0, 7);

  const goals = await prisma.savingsGoal.findMany({
    where: { householdId },
    orderBy: [
      { createdAt: 'desc' },
    ],
  });
  const monthRows = goals.length === 0 ? [] : await prisma.savingsGoalContribution.findMany({
    where: { householdId, month, goalId: { in: goals.map((g) => g.id) } },
    select: { goalId: true, amount: true },
  });
  const inMonth = new Map<string, { cents: number; count: number }>();
  for (const r of monthRows) {
    const e = inMonth.get(r.goalId) ?? { cents: 0, count: 0 };
    e.cents += toCents(r.amount.toNumber());
    e.count += 1;
    inMonth.set(r.goalId, e);
  }

  const day = query.today ? dayOf(query.today) : saoPauloToday();
  const values = await loadGoalValues(goals.map((g) => g.id), day);
  const retirements = await loadRetirementViews(goals as unknown as RetirementGoalRow[], values, day);

  const spending = goals.some((g) => g.kind === 'EMERGENCY') ? await loadUsualSpending(householdId!, day.slice(0, 7)) : null;

  // The emergency reserve comes first: it has to be complete before any other goal
  const first = (g: { kind: string }): number => (g.kind === 'EMERGENCY' ? 0 : 1);
  return [...goals].sort((a, b) => first(a) - first(b)).map((goal) => {
    const e = inMonth.get(goal.id);
    const positions = values.get(goal.id) ?? null;
    const view = serializeGoal(goal as never, positions, retirements.get(goal.id) ?? null);
    return { ...view, ...(spending && goal.kind === 'EMERGENCY' && { coverage: coverageOf(view, spending) }), thisMonth: thisMonthOf(goal as unknown as GoalRow, month, e?.cents ?? 0, e?.count ?? 0, positions !== null) };
  });
}

/**
 * Per cash/investment account that holds goals: the balance (what matches the statement, never changed by a goal), what
 * the goals keep in it and the free balance (balance minus kept). The kept amount is `allocatedCentsByAccount`, the one
 * definition the cash flow also uses.
 */
export async function savingsSummary(householdId: string) {
  const goals = await prisma.savingsGoal.findMany({ where: { householdId, accountId: { not: null } } });
  // A goal worth its investment positions or savings marks no money inside an account balance: its value lives in the positions
  const withPositions = await goalIdsWithOwnValue(goals.map((g) => g.id));
  const kept = allocatedCentsByAccount(goals.filter((g) => !withPositions.has(g.id)).map((g) => planGoalOf(g as unknown as GoalRow)));
  if (kept.size === 0) return { accounts: [] as Array<Record<string, unknown>>, totalAllocated: 0 };
  const accounts = await prisma.account.findMany({ where: { householdId, id: { in: [...kept.keys()] } }, orderBy: { name: 'asc' } });
  const rows = accounts.map((a) => {
    const allocatedCents = kept.get(a.id) ?? 0;
    const balanceCents = toCents(a.balance.toNumber());
    return {
      accountId: a.id,
      name: a.name,
      type: a.type,
      balance: balanceCents / 100,
      allocated: allocatedCents / 100,
      free: (balanceCents - allocatedCents) / 100,
    };
  });
  return { accounts: rows, totalAllocated: rows.reduce((s, r) => s + toCents(r.allocated), 0) / 100 };
}

/**
 * Update savings goal
 */
export async function updateSavingsGoal(goalId: string, input: UpdateSavingsGoalInput, today: Date = new Date()) {
  const existingGoal = await prisma.savingsGoal.findUnique({
    where: { id: goalId },
  });

  if (!existingGoal) {
    throw new NotFoundError('Savings goal');
  }

  // A goal worth its positions has no current amount to edit, and the stored one (hidden) is not checked against the target
  const fromPositions = (await goalIdsWithOwnValue([goalId])).size > 0;
  if (fromPositions && input.currentAmount !== undefined) await assertNoLinkedPositions(prisma, goalId);

  // Validate current amount doesn't exceed new target if both are being updated
  const newCurrentAmount = input.currentAmount ?? existingGoal.currentAmount.toNumber();
  // The target of a retirement is never the one sent: it comes from the resulting premises
  const isRetirement = (input.kind ?? existingGoal.kind) === 'RETIREMENT';
  const income = input.monthlyIncome ?? existingGoal.retirementIncome?.toNumber() ?? null;
  const realRatePct = input.realRatePct ?? existingGoal.retirementRealRate?.toNumber() ?? null;
  const targetAmount = isRetirement
    ? retirementTarget({ income, realRatePct, targetDate: input.targetDate !== undefined ? input.targetDate : existingGoal.targetDate })
    : input.targetAmount;
  const newTargetAmount = targetAmount ?? existingGoal.targetAmount.toNumber();
  // The same income sent again keeps the month it was typed in, and the inflation since then
  const sameIncome = existingGoal.retirementIncomeMonth !== null && existingGoal.retirementIncome?.toNumber() === income;

  if (!isRetirement && !fromPositions && newCurrentAmount > newTargetAmount) {
    throw new CodedError('GOAL_CURRENT_OVER_TARGET', 'Current amount cannot exceed target amount');
  }

  // Resulting plan state: what is sent wins, the rest stays
  const next: PlanState = {
    kind: input.kind ?? existingGoal.kind,
    accountId: input.accountId !== undefined ? input.accountId : existingGoal.accountId,
    monthlyContribution: input.monthlyContribution !== undefined ? input.monthlyContribution : existingGoal.monthlyContribution?.toNumber() ?? null,
    contributionDay: input.contributionDay !== undefined ? input.contributionDay : existingGoal.contributionDay,
    dueMonth: input.dueMonth !== undefined ? input.dueMonth : existingGoal.dueMonth,
  };
  // Back to a reserve: the due month goes with the provision
  if (input.kind !== undefined && input.kind !== 'PROVISION' && input.dueMonth === undefined) next.dueMonth = null;
  assertPlanConsistent(next);

  // Verify account if provided
  if (input.accountId) {
    await assertAccountOfHousehold(input.accountId, existingGoal.householdId);
  }

  const goal = await prisma.savingsGoal.update({
    where: { id: goalId },
    data: {
      ...(input.accountId !== undefined && { accountId: input.accountId }),
      ...(input.name !== undefined && { name: input.name }),
      ...(targetAmount !== undefined && {
        targetAmount: new Prisma.Decimal(targetAmount),
      }),
      ...(input.currentAmount !== undefined && {
        currentAmount: new Prisma.Decimal(input.currentAmount),
      }),
      ...(input.targetDate !== undefined && { targetDate: input.targetDate }),
      ...(input.kind !== undefined && { kind: input.kind }),
      ...(input.monthlyContribution !== undefined && {
        monthlyContribution: input.monthlyContribution === null ? null : new Prisma.Decimal(input.monthlyContribution),
      }),
      ...(input.contributionDay !== undefined && { contributionDay: input.contributionDay }),
      dueMonth: next.dueMonth,
      ...(isRetirement
        ? {
            retirementIncome: new Prisma.Decimal(income!),
            retirementRealRate: new Prisma.Decimal(realRatePct!),
            ...(!sameIncome && { retirementIncomeMonth: saoPauloToday(today).slice(0, 7) }),
            ...(input.targetAge !== undefined && { retirementAge: input.targetAge }),
          }
        : existingGoal.kind === 'RETIREMENT' && { retirementIncome: null, retirementRealRate: null, retirementIncomeMonth: null, retirementAge: null }),
    },
  });

  return serializeGoal(goal as never, (await loadGoalValues([goalId])).get(goalId) ?? null);
}

/**
 * Add amount to savings goal
 */
export async function addToSavingsGoal(
  goalId: string,
  householdId: string,
  input: AddToSavingsGoalInput
) {
  const goal = await prisma.savingsGoal.findFirst({
    where: { id: goalId, householdId },
  });

  if (!goal) {
    throw new NotFoundError('Savings goal');
  }
  await assertNoLinkedPositions(prisma, goalId);

  const newAmount = goal.currentAmount.toNumber() + input.amount;
  const target = goal.targetAmount.toNumber();

  if (newAmount > target && goal.kind !== 'RETIREMENT') {
    // The sentence keeps the plain subtraction it always had; params.max is the same amount in exact cents
    throw new CodedError(
      'GOAL_CONTRIBUTION_EXCEEDS_TARGET',
      `Adding this amount would exceed the target. Maximum allowed: ${target - goal.currentAmount.toNumber()}`,
      { max: (toCents(target) - toCents(goal.currentAmount.toNumber())) / 100 }
    );
  }

  const updatedGoal = await prisma.savingsGoal.update({
    where: { id: goalId },
    data: {
      currentAmount: new Prisma.Decimal(newAmount),
    },
  });

  return updatedGoal;
}

/**
 * Delete savings goal
 */
export async function deleteSavingsGoal(goalId: string) {
  const goal = await prisma.savingsGoal.findUnique({
    where: { id: goalId },
  });

  if (!goal) {
    throw new NotFoundError('Savings goal');
  }

  await prisma.savingsGoal.delete({
    where: { id: goalId },
  });

  return { deleted: true };
}
