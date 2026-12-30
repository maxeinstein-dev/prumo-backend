/**
 * The household's savings ("cofrinhos") register (P25 L2b1): list it as the classifier's config, and save it as a whole
 * (like the links). Names and aliases are unique in the household, ignoring accents and case. A savings that is still in
 * the list keeps its row, and with it the goal it is part of and what the last reading of the bank left.
 */
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import type { SavingsConfig } from './open-finance.savings.js';

interface SavingsRow {
  id?: string;
  name: string;
  aliases: string[];
  inPrumo: boolean;
  approxBalance: unknown;
  balanceAsOf: Date | null;
  ratePercent?: unknown;
  savingsGoalId?: string | null;
  goalSince?: Date | null;
  estimatedBalance?: unknown;
  estimatedAt?: Date | null;
  anchorBalance?: unknown;
  anchorDate?: Date | null;
}

export interface SavingsDb {
  openFinanceSavings: {
    findMany(args: unknown): Promise<SavingsRow[]>;
    deleteMany(args: unknown): Promise<unknown>;
    update(args: { where: { id: string }; data: Record<string, unknown> }): Promise<unknown>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
  savingsGoal: { count(args: unknown): Promise<number> };
  $transaction<T>(fn: (tx: SavingsDb) => Promise<T>): Promise<T>;
}

export interface SavingsInput {
  name: string;
  aliases?: string[];
  inPrumo: boolean;
  /** Reais, approximately; with balanceAsOf, or both null. */
  approxBalance?: number | null;
  /** 'YYYY-MM-DD' */
  balanceAsOf?: string | null;
  /** Percent of the CDI. Absent (an older screen): stays as it is. */
  ratePercent?: number | null;
  /** The goal it is part of; null takes it out. Absent (an older screen): stays as it is. */
  savingsGoalId?: string | null;
}

const fold = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const isBlank = (value: unknown): value is null | undefined => value === null || value === undefined;
const centsOf = (value: unknown): number | null => (isBlank(value) ? null : Math.round(Number(value) * 100));
const dayOf = (value: Date | null | undefined): string | null => (value ? value.toISOString().slice(0, 10) : null);
const dateOf = (day: string | null): Date | null => (day ? new Date(`${day}T00:00:00Z`) : null);

export async function listSavings(db: { openFinanceSavings: Pick<SavingsDb['openFinanceSavings'], 'findMany'> }, householdId: string): Promise<SavingsConfig[]> {
  const rows = await db.openFinanceSavings.findMany({ where: { householdId }, orderBy: { name: 'asc' } });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    aliases: row.aliases,
    inPrumo: row.inPrumo,
    approxCents: centsOf(row.approxBalance),
    asOf: dayOf(row.balanceAsOf),
    ratePercent: isBlank(row.ratePercent) ? null : Number(row.ratePercent),
    goalId: row.savingsGoalId ?? null,
    goalSince: dayOf(row.goalSince),
    estimatedCents: centsOf(row.estimatedBalance),
    estimatedAt: row.estimatedAt?.toISOString() ?? null,
    anchorCents: centsOf(row.anchorBalance),
    anchorOn: dayOf(row.anchorDate),
  }));
}

type CleanInput = SavingsInput & { aliases: string[]; approxBalance: number | null; balanceAsOf: string | null };

/** Which stored row each savings sent is: the same name first, else a shared name or alias (it was renamed). */
function matchRows(clean: readonly CleanInput[], rows: readonly SavingsRow[]): Map<CleanInput, SavingsRow> {
  const out = new Map<CleanInput, SavingsRow>();
  const free = new Set(rows);
  const take = (fits: (s: CleanInput, row: SavingsRow) => boolean) => {
    for (const s of clean) {
      if (out.has(s)) continue;
      const row = [...free].find((r) => fits(s, r));
      if (!row) continue;
      out.set(s, row);
      free.delete(row);
    }
  };
  take((s, row) => fold(s.name) === fold(row.name));
  take((s, row) => {
    const own = new Set([s.name, ...s.aliases].map(fold));
    return [row.name, ...row.aliases].some((name) => own.has(fold(name)));
  });
  return out;
}

/** The columns of a savings: what is sent, and what its row keeps. */
function columnsOf(s: CleanInput, row: SavingsRow | undefined): Record<string, unknown> {
  const goalId = s.savingsGoalId === undefined ? (row?.savingsGoalId ?? null) : s.savingsGoalId;
  // The day it became the reserve stays while it is one, and after its goal was deleted until the user takes it out
  const wasReserve = !!row?.goalSince;
  const isReserve = goalId !== null || (wasReserve && s.savingsGoalId === undefined);
  if (isReserve && s.inPrumo) {
    throw new CodedError('OPEN_FINANCE_SAVINGS_GOAL_IN_ACCOUNT', `The savings "${s.name}" is part of the account balance, so it cannot be part of a goal too`, { name: s.name });
  }
  if (isReserve && (s.approxBalance === null || !s.balanceAsOf)) {
    throw new CodedError('OPEN_FINANCE_SAVINGS_GOAL_NEEDS_BALANCE', `The savings "${s.name}" needs its balance and the day of it to be part of a goal`, { name: s.name });
  }
  const sameBalance = !!row && centsOf(row.approxBalance) === centsOf(s.approxBalance) && dayOf(row.balanceAsOf) === s.balanceAsOf;
  return {
    name: s.name,
    aliases: s.aliases,
    inPrumo: s.inPrumo,
    approxBalance: s.approxBalance,
    balanceAsOf: dateOf(s.balanceAsOf),
    ...(s.ratePercent !== undefined && { ratePercent: s.ratePercent }),
    savingsGoalId: goalId,
    goalSince: !isReserve ? null : wasReserve ? row!.goalSince : dateOf(s.balanceAsOf),
    // A new registered balance is the truth: the estimates start from it again
    ...(!sameBalance && { estimatedBalance: null, estimatedAt: null, anchorBalance: null, anchorDate: null }),
  };
}

export async function replaceSavings(db: SavingsDb, householdId: string, input: readonly SavingsInput[]): Promise<void> {
  const clean: CleanInput[] = input.map((s) => ({
    ...s,
    name: s.name.trim(),
    aliases: [...new Set((s.aliases ?? []).map((a) => a.trim()).filter(Boolean))],
    approxBalance: s.approxBalance ?? null,
    balanceAsOf: s.balanceAsOf ?? null,
  }));

  const seen = new Set<string>();
  for (const s of clean) {
    for (const name of [s.name, ...s.aliases]) {
      const key = fold(name);
      if (seen.has(key)) throw new CodedError('OPEN_FINANCE_SAVINGS_NAME_REPEATED', `The savings name "${name}" appears twice`, { name });
      seen.add(key);
    }
  }

  await db.$transaction(async (tx) => {
    const goalIds = [...new Set(clean.flatMap((s) => (s.savingsGoalId ? [s.savingsGoalId] : [])))];
    if (goalIds.length > 0 && (await tx.savingsGoal.count({ where: { householdId, id: { in: goalIds } } })) !== goalIds.length) throw new NotFoundError('Savings goal');

    const rows = await tx.openFinanceSavings.findMany({ where: { householdId } });
    const kept = matchRows(clean, rows);
    const writes = clean.map((s) => ({ row: kept.get(s), data: columnsOf(s, kept.get(s)) }));
    const keptRows = new Set(kept.values());
    const gone = rows.filter((r) => !keptRows.has(r)).map((r) => r.id!);
    if (gone.length > 0) await tx.openFinanceSavings.deleteMany({ where: { householdId, id: { in: gone } } });
    for (const { row, data } of writes) {
      if (row) await tx.openFinanceSavings.update({ where: { id: row.id! }, data });
      else await tx.openFinanceSavings.create({ data: { householdId, ...data } });
    }
  });
}
