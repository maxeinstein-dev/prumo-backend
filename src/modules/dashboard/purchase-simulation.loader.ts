import { prisma } from '../../shared/db/prisma.js';
import { AppError, CodedError, NotFoundError } from '../../shared/errors/index.js';
import { addMonths, effectiveMonth, effectiveMonthRangeWhere, monthDistance } from '../../shared/utils/competence.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { isCashAccountType } from '../accounts/money-definitions.js';
import { INVESTMENT_CONTRIBUTION_WHERE, NOT_INVOICE_PAYMENT } from '../budgets/budget-spending.js';
import { deductionCents, loadTheirShares, type TheirShare } from '../people/own-share.js';
import { defaultSplitParts } from '../recurring-transactions/default-split.js';
import { dayString } from '../recurring-transactions/recurring-dates.js';
import { pickEffectiveBudgets, monthStartOf } from '../budgets/budget-effective.js';
import { effectiveLimitCents } from '../budgets/budget-income-share.js';
import { loadIncomeBasesFor } from '../budgets/income-base.loader.js';
import { expectedIncomeByMonth } from '../transactions/credit-card-commitment.js';
import { NOT_PAID_SETTLEMENT_WHERE } from '../transactions/settlement-income.js';
import { saoPauloTodayDate } from '../../shared/utils/sao-paulo-today.js';
import { compareOffers } from '../investments/fixed-income-rates.js';
import { readMarketLevels, readTaxRates } from '../investments/portfolio.loader.js';
import { collectCashFlowEvents, recurrenceEvents } from './cash-flow.loader.js';
import { checkEnd, comparePurchase, installmentDueDates, type ComparisonInput } from './purchase-comparison.js';
import { AVERAGE_MONTHS, buildPurchaseSimulation, splitInstallmentCents, type PurchaseSimulation, type PurchaseYield } from './purchase-simulation.js';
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
  /** The price at once, in reais: compares it with the installments (`totalAmount` is what the installments add up to). */
  cashPrice?: number;
  /** Paid today besides the installments, in reais. */
  downPayment?: number;
  /** Percent of the installments given back. */
  cashbackPercent?: number;
  /** What the money kept yields, in percent of the CDI (100 when not given). */
  yieldCdiPercent?: number;
  today?: Date;
}

/** A large amount, so the net yield read from it is not rounded to the cent of a small one. */
const YIELD_BASE_CENTS = 100_000_000;

/** What 1 real is worth after `days` at a % of today's CDI, net of IOF and IR (the rule of the fixed-income comparison). */
async function loadYield(cdiPercent: number, today: string, lastDays: number): Promise<{ netFactor: ComparisonInput['netFactor']; info: PurchaseYield }> {
  const [levels, taxRates] = await Promise.all([readMarketLevels(today), readTaxRates()]);
  if (levels.cdiDailyPct === null) return { netFactor: null, info: { cdiPercent, monthlyPct: null, cdiDate: null } };
  const netFactor = (days: number): number => {
    const result = compareOffers([{ product: 'CDB', indexer: 'CDI', rate: cdiPercent, days, amountCents: YIELD_BASE_CENTS }], levels, taxRates, today);
    return result!.offers[0]!.netCents / YIELD_BASE_CENTS;
  };
  const days = Math.max(1, lastDays);
  const monthlyPct = Math.round((netFactor(days) ** (365 / 12 / days) - 1) * 10_000) / 100;
  return { netFactor, info: { cdiPercent, monthlyPct, cdiDate: levels.cdiDate } };
}

/** The free balance and the known events of the cash accounts; null when there is none, or they cannot be added up. */
async function loadAccount(householdId: string, today: string, end: string): Promise<ComparisonInput['account']> {
  try {
    const flow = await collectCashFlowEvents({ householdId, today, end });
    return flow.currency === null ? null : flow;
  } catch (error) {
    if (error instanceof AppError && error.code === 'CASH_FLOW_CURRENCIES_DIFFER') return null;
    throw error;
  }
}

interface PastRow {
  id: string;
  type: string;
  amount: { toNumber(): number };
  date: Date;
  competenceMonth: string | null;
  recurringTransactionId: string | null;
  installmentId: string | null;
  totalInstallments: number | null;
  refundOfTransactionId: string | null;
  account: { type: string } | null;
}

/**
 * The usual spending of a month that the cash flow does not know: my part of the past purchases on a cash account or a
 * card, refunds taken off. Out: what a recurrence or an installment series brings (the cash flow already has its next
 * ones) and the refunds of those. The average starts at the first past month with an expense, so a new household is not
 * divided by months it did not use the app.
 */
function everydaySpending(past: readonly PastRow[], theirShares: ReadonlyMap<string, TheirShare>, lastMonth: string): { monthlyCents: number; months: number } {
  const expenses = past.filter((r) => r.type === 'EXPENSE');
  if (expenses.length === 0) return { monthlyCents: 0, months: 0 };
  const known = (r: PastRow): boolean => Boolean(r.recurringTransactionId || r.installmentId || r.totalInstallments);
  const knownIds = new Set(expenses.filter(known).map((r) => r.id));
  let total = 0;
  for (const row of past) {
    if (row.type !== 'EXPENSE' && row.type !== 'INCOME') continue; // an aporte is not everyday spending
    if (!row.account || !(isCashAccountType(row.account.type) || row.account.type === 'CREDIT')) continue;
    if (known(row) || (row.refundOfTransactionId && knownIds.has(row.refundOfTransactionId))) continue;
    const share = theirShares.get(row.id);
    const mine = cents(row.amount) - (share ? deductionCents(share) : 0);
    total += row.type === 'INCOME' ? -mine : mine;
  }
  const firstMonth = expenses.map((r) => effectiveMonth(r)).reduce((a, b) => (a < b ? a : b));
  const months = monthDistance(firstMonth, lastMonth) + 1;
  return { monthlyCents: Math.max(0, Math.round(total / months)), months };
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
 * With a price at once (`cashPrice`) the answer also compares the two ways of paying (purchase-comparison.ts).
 */
export async function loadPurchaseSimulation(params: PurchaseSimulationParams): Promise<PurchaseSimulation> {
  const { householdId, totalAmount, installments } = params;
  const today = dayString(params.today ?? saoPauloTodayDate());
  const currentMonth = today.slice(0, 7);
  const parts = splitInstallmentCents(Math.round(totalAmount * 100), installments);

  const cashCents = params.cashPrice === undefined ? undefined : Math.round(params.cashPrice * 100);
  const downPaymentCents = Math.round((params.downPayment ?? 0) * 100);

  let accountClosing: number | null = null;
  let card: { closingDay: number | null; dueDay: number | null } | null = null;
  if (params.accountId) {
    const account = await prisma.account.findFirst({ where: { id: params.accountId, householdId } });
    if (!account) throw new NotFoundError('Account');
    if (account.type === 'CREDIT') {
      accountClosing = effectiveClosingDay(account);
      card = { closingDay: accountClosing, dueDay: account.dueDay };
    }
  }
  // A card purchase on or after the closing day goes to the next invoice (like the installment screen does)
  const nextInvoice = accountClosing !== null && Number(today.slice(8, 10)) >= accountClosing;
  // Compared with a price at once and off a card, the first installment is a month from today
  const monthFromToday = cashCents !== undefined && card === null;
  const defaultFirst = nextInvoice || monthFromToday ? addMonths(currentMonth, 1) : currentMonth;
  const firstMonth = params.firstMonth ?? defaultFirst;
  if (firstMonth < currentMonth) throw new CodedError('PURCHASE_SIM_FIRST_MONTH_PAST', 'The first installment cannot be in a past month');
  if (monthDistance(currentMonth, firstMonth) > MAX_FIRST_MONTH_AHEAD) throw new CodedError('PURCHASE_SIM_FIRST_MONTH_TOO_FAR', `The first installment is too far ahead (at most ${MAX_FIRST_MONTH_AHEAD} months)`, { max: MAX_FIRST_MONTH_AHEAD });

  const lastMonth = addMonths(firstMonth, installments - 1);
  const months = Array.from({ length: monthDistance(currentMonth, lastMonth) + 1 }, (_, i) => addMonths(currentMonth, i));
  const averageFrom = addMonths(currentMonth, -AVERAGE_MONTHS);
  const averageTo = addMonths(currentMonth, -1);

  const [rows, accounts, income, budgets] = await Promise.all([
    prisma.transaction.findMany({
      // The expenses, less the refunds, and the aportes (P24), like the budgets; the average of the past months stays expenses only
      where: { householdId, OR: [{ type: 'EXPENSE' }, { type: 'INCOME', isRefund: true }, INVESTMENT_CONTRIBUTION_WHERE], AND: [effectiveMonthRangeWhere(averageFrom, lastMonth), NOT_INVOICE_PAYMENT, NOT_PAID_SETTLEMENT_WHERE, NOT_BALANCE_ADJUSTMENT_WHERE] },
      select: { id: true, type: true, amount: true, categoryName: true, date: true, competenceMonth: true, recurringTransactionId: true, installmentId: true, totalInstallments: true, refundOfTransactionId: true, account: { select: { type: true } } },
    }),
    prisma.account.findMany({ where: { householdId, isActive: true }, select: { id: true } }),
    expectedIncomeByMonth(householdId, months),
    prisma.budget.findMany({ where: { householdId, type: 'EXPENSE' } }),
  ]);
  // What other people owe on the expenses, past months included (an own-share budget and the everyday average leave it out)
  const theirShares = await loadTheirShares(prisma, householdId, { AND: [effectiveMonthRangeWhere(averageFrom, lastMonth), NOT_INVOICE_PAYMENT] });

  const postedByMonth = new Map<string, Map<string, number>>();
  const theirPostedByMonth = new Map<string, Map<string, number>>();
  let averageTotalCents = 0;
  for (const row of rows) {
    const month = effectiveMonth(row);
    const value = cents(row.amount);
    if (month >= averageFrom && month <= averageTo && row.type === 'EXPENSE') averageTotalCents += value;
    if (months.includes(month)) {
      const sign = row.type === 'INCOME' ? -1 : 1; // the only income read is a refund
      add(postedByMonth, month, row.categoryName ?? '', sign * value);
      const share = theirShares.get(row.id);
      if (share) add(theirPostedByMonth, month, row.categoryName ?? '', sign * deductionCents(share));
    }
  }

  const everyday = everydaySpending(rows.filter((row) => effectiveMonth(row) <= averageTo), theirShares, averageTo);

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

  const simulation = buildPurchaseSimulation({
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
    downPaymentCents,
    ...(cashCents !== undefined && { cashCents }),
  });
  if (cashCents === undefined) return { ...simulation, comparison: null };

  const dates = installmentDueDates({ firstMonth, count: installments, today, card });
  const lastDate = dates.at(-1)!;
  const lastDays = Math.round((Date.parse(lastDate) - Date.parse(today)) / 86_400_000);
  const [yielded, account] = await Promise.all([loadYield(params.yieldCdiPercent ?? 100, today, lastDays), loadAccount(householdId, today, checkEnd(today, lastDate))]);
  const comparison = comparePurchase({
    today,
    cashCents,
    downPaymentCents,
    installments: dates.map((date, i) => ({ date, cents: parts[i]! })),
    cashbackPercent: params.cashbackPercent ?? 0,
    ownSharePercent: params.ownSharePercent ?? 100,
    netFactor: yielded.netFactor,
    account,
    everydayMonthlyCents: everyday.monthlyCents,
  });
  return { ...simulation, comparison: { ...comparison, yield: yielded.info, everyday: { monthly: everyday.monthlyCents / 100, months: everyday.months } } };
}
