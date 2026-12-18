import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError } from '../../shared/errors/index.js';
import type { AssetClass } from './investments.asset-class.js';

/**
 * The allocation plan of a person (carteira L4, specs/investimentos-carteira.md 4.7): the share of the portfolio
 * wanted in each asset class, adding up to 100. Shown grouped in fixed and variable income; the planned share of a group
 * is the sum of its classes. "Other" is never planned. It is a plan the user follows, not a recommendation.
 */

export const PLANNABLE_CLASSES = ['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK'] as const;
export type PlannableClass = (typeof PLANNABLE_CLASSES)[number];

/**
 * The classes the plan by type lists (P43 L1): the four above plus ETF, BDR and crypto. The new ones start at 0, and 0 is
 * a choice, not "no plan". A class left out of a plan that exists counts as 0. "Quanto comprar", the notes, the questions
 * and "Registrar compras" keep the four of PLANNABLE_CLASSES (P43 decision 4).
 */
export const PLAN_CLASSES = [...PLANNABLE_CLASSES, 'ETF', 'BDR', 'CRYPTO'] as const;
export type PlanClass = (typeof PLAN_CLASSES)[number];

export interface PlanTarget {
  assetClass: PlanClass;
  percent: number;
}

/** Tolerance of "on the plan", in percentage points (decided by the user on 07/12/2026). */
export const PLAN_TOLERANCE_POINTS = 1;

const hundredths = (n: number): number => Math.round(n * 100);

export function validatePlan(targets: readonly PlanTarget[]): void {
  if (targets.length === 0) return;
  const seen = new Set<string>();
  let total = 0;
  for (const t of targets) {
    if (!(PLAN_CLASSES as readonly string[]).includes(t.assetClass)) throw new CodedError('ALLOCATION_TYPE_NOT_PLANNABLE', `The class ${t.assetClass} cannot be planned (other is never planned)`, { assetClass: t.assetClass });
    if (seen.has(t.assetClass)) throw new CodedError('ALLOCATION_TYPE_REPEATED', `The class ${t.assetClass} is in the plan twice`, { assetClass: t.assetClass });
    seen.add(t.assetClass);
    if (!Number.isFinite(t.percent) || t.percent < 0 || t.percent > 100) throw new CodedError('ALLOCATION_SHARE_OUT_OF_RANGE', 'A planned share goes from 0 to 100');
    if (Math.abs(hundredths(t.percent) - t.percent * 100) > 1e-6) throw new CodedError('ALLOCATION_SHARE_TOO_MANY_DECIMALS', 'A planned share has at most two decimal places');
    total += hundredths(t.percent);
  }
  if (total !== 10000) throw new CodedError('ALLOCATION_SUM_NOT_100', 'The plan must add up to 100');
}

export type PlanStatus = 'BELOW' | 'ON' | 'ABOVE';

/** How much a class holds over its planned share, in cents (0 when not over). With a plan of 0 it is the whole value. */
export function aboveCents(valueCents: number, totalCents: number, plannedPct: number): number {
  if (totalCents <= 0) return 0;
  return Math.max(0, valueCents - Math.round((totalCents * plannedPct) / 100));
}

/** Where a class stands against its planned share. Below shows what is missing to reach it, in cents. */
export function planStatus(valueCents: number, totalCents: number, plannedPct: number): { status: PlanStatus | null; missingCents: number } {
  if (totalCents <= 0) return { status: null, missingCents: 0 };
  const current = (valueCents / totalCents) * 100;
  if (current < plannedPct - PLAN_TOLERANCE_POINTS) return { status: 'BELOW', missingCents: Math.round((totalCents * plannedPct) / 100) - valueCents };
  if (current > plannedPct + PLAN_TOLERANCE_POINTS) return { status: 'ABOVE', missingCents: 0 };
  return { status: 'ON', missingCents: 0 };
}

interface Row {
  assetClass: AssetClass;
  percent: { toNumber(): number };
}

export async function getAllocation(householdId: string, ownerUserId: string) {
  const rows = (await prisma.allocationTarget.findMany({ where: { householdId, ownerUserId } })) as unknown as Row[];
  // Rows written together share their creation time: the order is the one of the classes on the screen.
  const order = (c: AssetClass): number => (PLAN_CLASSES as readonly string[]).indexOf(c);
  const targets = [...rows].sort((a, b) => order(a.assetClass) - order(b.assetClass));
  return { ownerUserId, targets: targets.map((r) => ({ assetClass: r.assetClass as PlanClass, percent: r.percent.toNumber() })) };
}

/** The plan as the portfolio reads it: class -> planned share; null when the person has no plan. */
export async function planOf(householdId: string, ownerUserId: string): Promise<Partial<Record<AssetClass, number>> | null> {
  const { targets } = await getAllocation(householdId, ownerUserId);
  return targets.length === 0 ? null : Object.fromEntries(targets.map((t) => [t.assetClass, t.percent]));
}

/** Replaces the whole plan of a person (an empty list clears it). */
export async function replaceAllocation(householdId: string, ownerUserId: string, targets: readonly PlanTarget[]) {
  validatePlan(targets);
  const member = await prisma.householdMember.findFirst({ where: { householdId, userId: ownerUserId }, select: { id: true } });
  if (!member) throw new CodedError('PORTFOLIO_OWNER_NOT_MEMBER', 'The plan must belong to a member of the household');
  // The order of the plan is the order of the classes on the screen.
  const ordered = [...targets].sort((a, b) => PLAN_CLASSES.indexOf(a.assetClass) - PLAN_CLASSES.indexOf(b.assetClass));
  await prisma.$transaction(async (tx) => {
    await tx.allocationTarget.deleteMany({ where: { householdId, ownerUserId } });
    if (ordered.length > 0) {
      await tx.allocationTarget.createMany({
        data: ordered.map((t) => ({ householdId, ownerUserId, assetClass: t.assetClass, percent: new Prisma.Decimal(t.percent) })),
      });
    }
  });
  return { ownerUserId, targets: ordered };
}
