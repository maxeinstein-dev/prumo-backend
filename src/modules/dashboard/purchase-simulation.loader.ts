import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { addMonths, effectiveMonth, effectiveMonthRangeWhere, monthDistance } from '../../shared/utils/competence.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { INVESTMENT_CONTRIBUTION_WHERE, NOT_INVOICE_PAYMENT } from '../budgets/budget-spending.js';
import { deductionCents, loadTheirShares } from '../people/own-share.js';
import { defaultSplitParts } from '../recurring-transactions/default-split.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { pickEffectiveBudgets, monthStartOf } from '../budgets/budget-effective.js';
import { effectiveLimitCents } from '../budgets/budget-income-share.js';
import { loadIncomeBasesFor } from '../budgets/income-base.loader.js';
import { expectedIncomeByMonth } from '../transactions/credit-card-commitment.js';
import { NOT_PAID_SETTLEMENT_WHERE } from '../transactions/settlement-income.js';
import { saoPauloTodayDate } from '../../shared/utils/sao-paulo-today.js';
import { recurrenceEvents } from './cash-flow.loader.js';
import { AVERAGE_MONTHS, buildPurchaseSimulation, splitInstallmentCents, type PurchaseSimulation } from './purchase-simulation.js';
import { NOT_BALANCE_ADJUSTMENT_WHERE } from '../transactions/balance-adjustment.js';

/** How far ahead (months from today) the first installment may be. */
const MAX_FIRST_MONTH_AHEAD = 24;
const cents = (amount: { toNumber(): number }): number => Math.round(Math.abs(amount.toNumber()) * 100);

export interface PurchaseSimulationParams {
  householdId: string;
  /** In reais, at most 2 decimals. */
  totalAmount: number;
  installments: number;
  /** 'YYYY-MM'; by default the month the closing day of the chosen card puts the first installment in. */
  firstMonth?: string;
  accountId?: string;
  categoryName?: string;
  /** My part of the purchase when it will be split (percent); see buildPurchaseSimulation. */
  ownSharePercent?: number;
  today?: Date;
}

/** Last day of a 'YYYY-MM' month, 'YYYY-MM-DD'. */
function lastDayOf(month: string): string {
  return dayString(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)));
}

function add(map: Map<string, Map<string, number>>, month: string, category: string, value: number): void {
  const inner = map.get(month) ?? new Map<string, number>();
  inner.set(category, (inner.get(category) ?? 0) + value);
  map.set(month, inner);
}

/**
 * POST /dashboard/purchase-simulation: how the coming months look if a purchase were made in N installments. Reads only,
 * nothing is saved. The month rule is the one of the dashboard and the budgets: the planning month (`effectiveMonth`),
 * with the payment of a card invoice left out (NOT_INVOICE_PAYMENT), so the figures match the dashboard in the months
 * they share. Committed = what is already posted in the month (installments, bills, purchases) + what the recurrences
 * have not generated yet (the cash-flow walk, which skips a month the recurrence already holds a row in, so it is never
 * counted twice). Income = the expected income of the month, the same estimate the income split uses; it is an estimate.
 */
export async function loadPurchaseSimulation(params: PurchaseSimulationParams): Promise<PurchaseSimulation> {
  const { householdId, totalAmount, installments } = params;
  const today = dayString(params.today ?? saoPauloTodayDate());
  const currentMonth = today.slice(0, 7);
  const parts = splitInstallmentCents(Math.round(totalAmount * 100), installments);

  let accountClosing: number | null = null;
  if (params.accountId) {
    const account = await prisma.account.findFirst({ where: { id: params.accountId, householdId } });
    if (!account) throw new NotFoundError('Account');
    if (account.type === 'CREDIT') accountClosing = effectiveClosingDay(account);
  }
  // A card purchase on or after the closing day goes to the next invoice (like the installment screen does)
  const defaultFirst = accountClosing !== null && Number(today.slice(8, 10)) >= accountClosing ? addMonths(currentMonth, 1) : currentMonth;
  const firstMonth = params.firstMonth ?? defaultFirst;
  if (firstMonth < currentMonth) throw new CodedError('PURCHASE_SIM_FIRST_MONTH_PAST', 'The first installment cannot be in a past month');
  if (monthDistance(currentMonth, firstMonth) > MAX_FIRST_MONTH_AHEAD) throw new CodedError('PURCHASE_SIM_FIRST_MONTH_TOO_FAR', `The first installment is too far ahead (at most ${MAX_FIRST_MONTH_AHEAD} months)`, { max: MAX_FIRST_MONTH_AHEAD });

  const lastMonth = addMonths(firstMonth, installments - 1);
  const months = Array.from({ length: monthDistance(currentMonth, lastMonth) + 1 }, (_, i) => addMonths(currentMonth, i));
  const averageFrom = addMonths(currentMonth, -AVERAGE_MONTHS);
  const averageTo = addMonths(currentMonth, -1);

  const [rows, accounts, income, budgets] = await Promise.all([
    prisma.transaction.findMany({
      // The expenses and, like the budgets, the aportes (P24); the average of the past months stays expenses only
      where: { householdId, OR: [{ type: 'EXPENSE' }, INVESTMENT_CONTRIBUTION_WHERE], AND: [effectiveMonthRangeWhere(averageFrom, lastMonth), NOT_INVOICE_PAYMENT, NOT_PAID_SETTLEMENT_WHERE, NOT_BALANCE_ADJUSTMENT_WHERE] },
      select: { id: true, type: true, amount: true, categoryName: true, date: true, competenceMonth: true },
    }),
    prisma.account.findMany({ where: { householdId, isActive: true }, select: { id: true } }),
    expectedIncomeByMonth(householdId, months),
    prisma.budget.findMany({ where: { householdId, type: 'EXPENSE' } }),
  ]);
  // What other people owe on the expenses of the months shown (an own-share budget leaves it out)
  const theirShares = await loadTheirShares(prisma, householdId, { AND: [effectiveMonthRangeWhere(currentMonth, lastMonth), NOT_INVOICE_PAYMENT] });

  const postedByMonth = new Map<string, Map<string, number>>();
  const theirPostedByMonth = new Map<string, Map<string, number>>();
  let averageTotalCents = 0;
  for (const row of rows) {
    const month = effectiveMonth(row);
    const value = cents(row.amount);
    if (month >= averageFrom && month <= averageTo && row.type === 'EXPENSE') averageTotalCents += value;
    if (months.includes(month)) {
      add(postedByMonth, month, row.categoryName ?? '', value);
      const share = theirShares.get(row.id);
      if (share) add(theirPostedByMonth, month, row.categoryName ?? '', deductionCents(share));
    }
  }

  // What the recurrences have not generated yet, from today to the last month shown
  const forecastByMonth = new Map<string, Map<string, number>>();
  const theirForecastByMonth = new Map<string, Map<string, number>>();
  if (accounts.length > 0) {
    const events = (await recurrenceEvents(householdId, accounts.map((a) => a.id), today, lastDayOf(lastMonth))).filter((e) => e.amountCents < 0 && months.includes(e.date.slice(0, 7)));
    if (events.length > 0) {
      const recurrences = await prisma.recurringTransaction.findMany({ where: { householdId, id: { in: [...new Set(events.map((e) => e.sourceId))] } }, select: { id: true, categoryName: true } });
      const categoryOf = new Map(recurrences.map((r) => [r.id, r.categoryName]));
      // The default split each occurrence will be born with (P19); a person no longer active leaves the part with me
      const rules = await prisma.recurringTransactionShare.findMany({ where: { householdId, recurringTransactionId: { in: [...categoryOf.keys()] } } });
      const people = rules.length
        ? await prisma.person.findMany({ where: { householdId, id: { in: [...new Set(rules.map((r) => r.personId))] }, isActive: true }, select: { id: true } })
        : [];
      const active = new Set(people.map((p) => p.id));
      const num = (v: { toNumber(): number } | null): number | null => (v === null ? null : v.toNumber());
      for (const e of events) {
        if (!categoryOf.has(e.sourceId)) continue;
        const month = e.date.slice(0, 7);
        const category = categoryOf.get(e.sourceId) ?? '';
        add(forecastByMonth, month, category, -e.amountCents);
        const mine = rules.filter((r) => r.recurringTransactionId === e.sourceId).map((r) => ({ personId: r.personId, percent: num(r.percent), amount: num(r.amount) }));
        const theirs = mine.length ? defaultSplitParts(-e.amountCents, mine, active).reduce((sum, part) => sum + part.amountCents, 0) : 0;
        if (theirs > 0) add(theirForecastByMonth, month, category, theirs);
      }
    }
  }

  // The ceiling of each month shown (P27 L6): a percentage follows the income base of THAT month, so each month gets its
  // own copy of the budget in force, valid for that month only. One without a calculable ceiling is left out.
  const incomeBases = await loadIncomeBasesFor(prisma, householdId, budgets);
  const simulationBudgets = months.flatMap((m) =>
    pickEffectiveBudgets(budgets, m).flatMap((b) => {
      const limitCents = effectiveLimitCents(b, incomeBases, m);
      return limitCents === null ? [] : [{ categoryName: b.categoryName, type: b.type, month: monthStartOf(m), endMonth: monthStartOf(m), limitCents, measure: b.measure }];
    }),
  );

  return buildPurchaseSimulation({
    months,
    firstMonth,
    installmentCents: parts,
    postedByMonth,
    forecastByMonth,
    incomeByMonth: income,
    budgets: simulationBudgets,
    categoryName: params.categoryName,
    averageTotalCents,
    theirPostedByMonth,
    theirForecastByMonth,
    ...(params.ownSharePercent !== undefined && { ownSharePercent: params.ownSharePercent }),
  });
}
