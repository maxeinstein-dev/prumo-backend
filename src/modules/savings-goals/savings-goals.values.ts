import type { prisma } from '../../shared/db/prisma.js';
import { goalIdsWithOpenPositions, loadGoalPositionValues, type GoalPositionsValue } from '../investments/investments.goals.js';
import { goalIdsWithSavings, loadGoalSavings, type GoalSavings } from '../open-finance/open-finance.savings.goals.js';

/**
 * What a goal is worth when its money is somewhere the app reads: its open investment positions plus the savings of the
 * bank linked to it. A goal with neither is not in the result and keeps its own typed amount.
 */
export interface GoalValue extends GoalPositionsValue {
  savings: GoalSavings[];
}

export async function loadGoalValues(goalIds: readonly string[], asOf?: string): Promise<Map<string, GoalValue>> {
  const [positions, savings] = await Promise.all([loadGoalPositionValues(goalIds, asOf), loadGoalSavings(goalIds, asOf)]);
  const out = new Map<string, GoalValue>();
  for (const id of new Set([...positions.keys(), ...savings.keys()])) {
    const base = positions.get(id) ?? { valueCents: 0, positionsCount: 0, valueDate: null, estimated: false, noQuote: false };
    const own = savings.get(id) ?? [];
    out.set(id, { ...base, valueCents: own.reduce((sum, s) => sum + s.cents, base.valueCents), estimated: base.estimated || own.length > 0, savings: own });
  }
  return out;
}

/** Which of these goals take their value from positions or savings: no typed amount, and no money inside the accounts. */
export async function goalIdsWithOwnValue(goalIds: readonly string[], db?: Pick<typeof prisma, 'investmentPosition' | 'openFinanceSavings'>): Promise<Set<string>> {
  const [positions, savings] = await Promise.all([goalIdsWithOpenPositions(goalIds, db), goalIdsWithSavings(goalIds, db)]);
  return new Set([...positions, ...savings]);
}
