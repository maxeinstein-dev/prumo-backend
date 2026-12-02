import { loadPayrollLinks } from '../payroll/payroll.links.js';
import { monthOfDate } from '../../shared/utils/competence.js';
import type { IncomeBaseRow } from './budget-income-share.js';
import { buildIncomeBaseSet, type IncomeBaseSet, type ReceivedBenefit } from './income-base.js';

/** The database calls the readers need: the hand values of a household and the paid income of its benefit recurrences. */
export interface IncomeBaseDb {
  householdIncomeBase: {
    findMany(args: { where: { householdId: string } }): Promise<Array<{ month: Date; amount: { toNumber(): number } }>>;
  };
  transaction: {
    findMany(args: {
      where: { householdId: string; type: 'INCOME'; paid: true; recurringTransactionId: { in: string[] } };
      select: { recurringTransactionId: true; date: true; competenceMonth: true; amount: true };
    }): Promise<Array<{ recurringTransactionId: string | null; date: Date; competenceMonth: string | null; amount: { toNumber(): number } }>>;
  };
}

/** Nothing to resolve: no hand value and no salary, so every month has no base. */
const EMPTY = buildIncomeBaseSet({ manual: [], links: [], received: [] });

/**
 * The base of every month of a household (hand values + automatic), read once: the hand values, the payroll links, and
 * the paid income of the recurrences of the cash benefits (one query, only when a benefit points to a recurrence).
 * Months are calculated later, one at a time, only when a reader asks for them.
 */
export async function loadIncomeBaseSet(db: IncomeBaseDb, householdId: string): Promise<IncomeBaseSet> {
  const [rows, links] = await Promise.all([db.householdIncomeBase.findMany({ where: { householdId } }), loadPayrollLinks(householdId)]);
  const manual: IncomeBaseRow[] = rows.map((r) => ({ month: r.month, amountCents: Math.round(r.amount.toNumber() * 100) }));
  const recurrenceIds = [...new Set(links.flatMap((l) => (l.data.benefits ?? []).filter((b) => b.isAvailableCash && b.recurringTransactionId).map((b) => b.recurringTransactionId as string)))];
  const paid =
    recurrenceIds.length === 0
      ? []
      : await db.transaction.findMany({
          where: { householdId, type: 'INCOME', paid: true, recurringTransactionId: { in: recurrenceIds } },
          select: { recurringTransactionId: true, date: true, competenceMonth: true, amount: true },
        });
  const received: ReceivedBenefit[] = paid.flatMap((t) =>
    t.recurringTransactionId ? [{ recurringTransactionId: t.recurringTransactionId, paidMonth: monthOfDate(t.date), competenceMonth: t.competenceMonth, amountCents: Math.round(t.amount.toNumber() * 100) }] : [],
  );
  return buildIncomeBaseSet({ manual, links, received });
}

/**
 * The bases the readers need for these budgets: read only when one of them is a percentage (a household with fixed
 * ceilings only never pays the queries).
 */
export async function loadIncomeBasesFor(db: IncomeBaseDb, householdId: string, budgets: ReadonlyArray<{ incomeSharePercent?: unknown }>): Promise<IncomeBaseSet> {
  return budgets.some((b) => b.incomeSharePercent != null) ? loadIncomeBaseSet(db, householdId) : EMPTY;
}
