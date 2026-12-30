import { prisma } from '../../shared/db/prisma.js';
import { CASH_ACCOUNT_TYPES, moneyInAccountsCents } from '../accounts/money-definitions.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { addMonthKey } from '../transactions/credit-card-commitment.js';
import { projectRecurrence, toCents, type ForecastRecurrence, type InvoiceState } from '../transactions/credit-card-invoice-forecast.js';
import { calculateCreditCardInvoice } from '../transactions/transactions.service.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';
import type { InvoiceAllocation } from '../transactions/credit-card-invoice.service.js';
import { invoicePaymentCardId, invoicePaymentOfCardWhere, isInvoicePayment } from '../transactions/invoice-payment-link.js';
import { dayString, localDate } from '../recurring-transactions/recurring-dates.js';
import { earlyDiscountQuoteOf, forecastBatch, referenceMonthOf } from '../recurring-transactions/recurring-forecast.js';
import { amountOnDay, earlyDiscountOf } from '../recurring-transactions/early-discount.js';
import { findEquivalents, loadGeneratedKeys, markCovered } from '../recurring-transactions/recurring-equivalent.js';
import { benefitEvents, benefitPaidInMonth, extraPayrollEvents, salaryPaidInMonth } from '../payroll/payroll-events.js';
import { loadPayrollLinks, type PayrollLink } from '../payroll/payroll.links.js';
import { allocatedCentsByAccount, plannedContributions } from '../savings-goals/savings-goals.planning.js';
import { planGoalOf, type GoalRow } from '../savings-goals/savings-goals.contributions.js';
import { goalIdsWithOwnValue } from '../savings-goals/savings-goals.values.js';
import { addDays, buildCashFlow, type CashFlowEventInput, type CashFlowLaunch, type CashFlowProjection, type UnassignedInvoiceInput } from './cash-flow.js';
import type { AppLocale } from '../../shared/i18n/locale.js';

/** Account types the projection is about: where the household's money sits. Cards and investments are left out. */
const CASH_TYPES = CASH_ACCOUNT_TYPES;

/** The part of `calculateCreditCardInvoice(...).data` the projection reads. */
export interface InvoiceSnapshot {
  statementTotal: number;
  outstandingFromPrevious: number;
  currentPayments: number;
  state: InvoiceState;
  dueDate: string | null;
  forecast: { applicable: boolean; total: number };
}

export interface InvoiceSettlement {
  /** 'YYYY-MM' of the invoice the payment is attributed to (the last one of an overdue group). */
  month: string;
  /** Day the payment is due; null when the card has no due day. Before today for the overdue group. */
  dueDate: string | null;
  /** Whole cents leaving the payer account; always above one cent. */
  amountCents: number;
  certainty: 'confirmed' | 'estimated';
  overdue: boolean;
}

/** What one invoice adds to the card's debt on its own: posted, plus the forecast while open, minus what was paid on it. */
export function invoiceOwnCents(data: InvoiceSnapshot): number {
  const forecastCents = data.state === 'open' && data.forecast.applicable ? toCents(data.forecast.total) : 0;
  return toCents(data.statementTotal) + forecastCents - toCents(data.currentPayments);
}

/**
 * Turns the invoices of ONE card, walked in chronological order, into the payments that leave the payer account.
 * The debt is carried from one invoice to the next, so credit and debt offset each other:
 * - the starting debt is the `outstandingFromPrevious` of the FIRST invoice, and only that one. The later invoices carry
 *   the same figure but it is clamped at zero by the invoice route (it drops a credit) and it repeats invoices the walk
 *   already adds one by one, so reading it again would count the past twice and lose the credits;
 * - invoice after invoice the carry grows by the invoice's own amount (`invoiceOwnCents`);
 * - a paid invoice (paid by its own payments only, P30) owes nothing itself and generates no payment, but the debt of an
 *   earlier open invoice stays in the carry; a payment above its amount reduces the carry (it paid earlier debt down);
 * - invoices due before today are one overdue payment each (their own month and due day; the loader moves it to today);
 *   a credit among them cancels the debt of the others, oldest first, and a credit nobody needs (or a one-cent residue) is
 *   not a payment and moves on to the next invoice, reducing its payment;
 * - any other invoice settles on its own due date when the carry is above one cent, and the carry returns to zero; a
 *   credit left at the end of the walk pays nothing (it is not income).
 */
export function settleInvoices(walk: ReadonlyArray<{ month: string; data: InvoiceSnapshot }>, today: string): InvoiceSettlement[] {
  const out: InvoiceSettlement[] = [];
  let carry = walk.length > 0 ? toCents(walk[0]!.data.outstandingFromPrevious) : 0;
  // Consecutive invoices already due: each is its own payment, but a credit among them (a refund, an overpayment) cancels
  // the debt of the others first, oldest first, so no phantom payment is left
  let group: Array<{ month: string; dueDate: string | null; cents: number }> = [];

  const flushGroup = (): void => {
    const items = group;
    group = [];
    for (let j = 0; j < items.length; j++) {
      let credit = -items[j]!.cents;
      if (credit <= 0) continue;
      items[j]!.cents = 0;
      const order = [...items.keys()].filter((i) => i < j).concat([...items.keys()].filter((i) => i > j));
      for (const i of order) {
        if (credit <= 0) break;
        const open = items[i]!.cents;
        if (open <= 0) continue;
        const take = Math.min(credit, open);
        items[i]!.cents = open - take;
        credit -= take;
      }
      carry -= credit; // what no invoice of the group needed is a credit for the next ones
    }
    for (const item of items) {
      if (item.cents > 1) out.push({ month: item.month, dueDate: item.dueDate, amountCents: item.cents, certainty: 'confirmed', overdue: true });
    }
  };

  const settle = (month: string, dueDate: string | null, certainty: 'confirmed' | 'estimated'): void => {
    if (carry > 1) {
      out.push({ month, dueDate, amountCents: carry, certainty, overdue: false });
      carry = 0;
    } else if (carry >= 0) {
      carry = 0; // a one-cent residue is not a debt; a credit (below zero) stays for the next invoice
    }
  };

  for (const { month, data } of walk) {
    if (data.state === 'paid') {
      // about zero; below zero when it was paid above its amount (that credit cancels the debt of an overdue one)
      if (group.length > 0) group.push({ month, dueDate: data.dueDate, cents: invoiceOwnCents(data) });
      else carry += invoiceOwnCents(data);
      continue;
    }
    const overdue = data.dueDate !== null && data.dueDate < today;
    if (!overdue && group.length > 0) flushGroup();
    if (overdue) {
      group.push({ month, dueDate: data.dueDate, cents: carry + invoiceOwnCents(data) });
      carry = 0;
      continue;
    }
    carry += invoiceOwnCents(data);
    settle(month, data.dueDate, data.state === 'open' ? 'estimated' : 'confirmed');
  }
  if (group.length > 0) flushGroup();
  return out;
}

export interface CashFlowParams {
  householdId: string;
  accountId?: string;
  days: number;
  today?: Date;
  /** Language of the account asking: the payroll descriptions are written in it (Portuguese when absent). */
  locale?: AppLocale;
}

export interface CollectedCashFlow {
  currency: string | null;
  /** Free balance at the start (what the accounts hold minus what the savings goals keep inside them). */
  startingBalanceCents: number;
  allocatedCents: number;
  events: CashFlowEventInput[];
  unassignedInvoices: UnassignedInvoiceInput[];
  /** Only with `include.outsideCash`: benefits that are not available cash (listed by the month forecast, never summed). */
  outsideCashEvents: CashFlowEventInput[];
  /** Only with `include.paidByOthers`: expenses another person pays (P44), apart from the events: they leave no account. */
  paidByOthersEvents: CashFlowEventInput[];
}

export interface CollectInclude {
  outsideCash?: boolean;
  paidByOthers?: boolean;
}

/**
 * P45 L2: every event of the cash flow from `today` up to `end` (both 'YYYY-MM-DD'), before the day-by-day build:
 * pending entries, recurrences (with the calculated salary), 13th, vacation and FGTS, card invoices on their due date and
 * the planned contributions of the savings goals. One account, or all the active cash accounts of the household (a
 * transfer between two of them is always paid, so it never shows as a pending entry and adds up to zero in the set).
 * Queries are per kind, never per day: accounts, pending entries, recurrences (+ the occurrences already generated),
 * the last payment of each card, and one invoice calculation per card and month of the period. It is the one source of
 * events: the cash flow and the month-by-month forecast are both built on it.
 */
export async function collectCashFlowEvents(params: { householdId: string; accountId?: string; today: string; end: string; locale?: AppLocale; include?: CollectInclude }): Promise<CollectedCashFlow> {
  const { householdId, today, end } = params;
  const endUtc = new Date(Date.UTC(Number(end.slice(0, 4)), Number(end.slice(5, 7)) - 1, Number(end.slice(8, 10))));

  const accounts = await prisma.account.findMany({ where: { householdId, isActive: true } });
  const isCash = (a: (typeof accounts)[number]) => (CASH_TYPES as readonly string[]).includes(a.type);

  let scope = accounts.filter(isCash);
  if (params.accountId) {
    const chosen = accounts.find((a) => a.id === params.accountId);
    if (!chosen) throw new NotFoundError('Account');
    if (!isCash(chosen)) throw new CodedError('CASH_FLOW_ACCOUNT_NOT_CASH', 'The projection is for cash accounts (checking, savings or cash), not cards or investments');
    scope = [chosen];
  }
  const currencies = new Set(scope.map((a) => a.currency));
  if (currencies.size > 1) {
    throw new CodedError('CASH_FLOW_CURRENCIES_DIFFER', 'The cash accounts use different currencies: ask for one account (accountId)');
  }
  const scopeIds = new Set(scope.map((a) => a.id));
  // P36: the money in these accounts, by the one definition (the accounts in scope are cash accounts)
  const totalBalanceCents = moneyInAccountsCents(scope.map((a) => ({ type: a.type, balanceCents: toCents(a.balance.toNumber()) })));

  // Savings goals kept inside these accounts: the projection runs on the FREE balance (what the account holds minus what
  // the goals keep), and each goal's planned contribution not yet made this month leaves it on its day.
  // A goal worth its investment positions (P21 L4) or the savings linked to it keeps nothing inside these accounts and takes no manual contribution:
  // it neither lowers the free balance nor plans a contribution.
  const goalRows = scope.length > 0 ? await prisma.savingsGoal.findMany({ where: { householdId, accountId: { in: [...scopeIds] } } }) : [];
  const withPositions = await goalIdsWithOwnValue(goalRows.map((g) => g.id));
  const goals = goalRows.filter((g) => !withPositions.has(g.id)).map((g) => planGoalOf(g as unknown as GoalRow));
  const allocatedCents = [...allocatedCentsByAccount(goals).values()].reduce((sum, c) => sum + c, 0);
  const startingBalanceCents = totalBalanceCents - allocatedCents;

  const events: CashFlowEventInput[] = [];
  const unassignedInvoices: UnassignedInvoiceInput[] = [];
  const outsideCashEvents: CashFlowEventInput[] = [];
  const paidByOthersEvents: CashFlowEventInput[] = [];

  if (scope.length > 0) {
    // Employments feeding a salary recurrence set the value of its occurrences and add the 13th, vacation and FGTS
    // birthday events. With none, nothing below differs from a household without payroll.
    const payroll = await loadPayrollLinks(householdId);
    events.push(...(await pendingEvents(householdId, [...scopeIds], endUtc, today)));
    events.push(...(await recurrenceEvents(householdId, [...scopeIds], today, end, payroll)));
    events.push(...(await withoutReceivedPayroll(householdId, payrollEvents(payroll, scopeIds, today, end, params.locale), today, endUtc)));
    const invoices = await invoiceEvents(householdId, accounts, scopeIds, today, end);
    events.push(...invoices.events);
    unassignedInvoices.push(...invoices.unassigned);
    events.push(...(await reserveEvents(householdId, goals, today, end)));
    if (params.include?.outsideCash) outsideCashEvents.push(...outsideCashBenefitEvents(payroll, today, end));
    if (params.include?.paidByOthers) {
      paidByOthersEvents.push(...(await recurrenceEvents(householdId, [...scopeIds], today, end, [], { paidBy: 'only' })));
      paidByOthersEvents.push(...(await pendingPaidByOthers(householdId, endUtc, today)));
    }
  }

  // The goal contributions are planned by whole months: what falls after the end is not part of the period
  return { currency: scope[0]?.currency ?? null, startingBalanceCents, allocatedCents, events: events.filter((e) => e.date <= end), unassignedInvoices, outsideCashEvents, paidByOthersEvents };
}

/**
 * Loads what the projection needs and builds it: the events of `collectCashFlowEvents` over `days` days from today,
 * placed day by day on the free balance.
 */
export async function loadCashFlow(params: CashFlowParams): Promise<CashFlowProjection & { currency: string | null }> {
  const { householdId, days } = params;
  // "Today" is the Sao Paulo day (P34 L2): a bill due today is not "atrasado" before the day ends there
  const today = params.today ? dayString(params.today) : saoPauloToday();
  const end = addDays(today, days);
  const { currency, startingBalanceCents, allocatedCents, events, unassignedInvoices } = await collectCashFlowEvents({
    householdId,
    accountId: params.accountId,
    today,
    end,
    locale: params.locale,
  });
  const projection = buildCashFlow({ startingBalanceCents, allocatedCents, today, days, events, unassignedInvoices });
  return { currency, ...projection };
}

/**
 * An event of an employment (13th, vacation, FGTS withdrawal, benefit) that the user already launched this month is not
 * forecast again. The launched entry is not linked to the employment, so it is matched the way the other forecasts match
 * what was entered by hand: an income of the account that receives the money, in the month of the event, not linked to a
 * recurrence, within a few percent of the forecast amount (the bank rarely pays exactly the estimate). Each launched entry
 * covers one event, the nearest in amount; a pending one counts too (it is already a pending event of the flow).
 */
const RECEIVED_TOLERANCE = 0.05;
const RECEIVED_MIN_TOLERANCE_CENTS = 100;

export function withoutReceived(
  events: readonly CashFlowEventInput[],
  received: ReadonlyArray<{ id: string; accountId: string | null; date: string; amountCents: number }>,
): CashFlowEventInput[] {
  const used = new Set<string>();
  const covered = new Set<CashFlowEventInput>();
  const ordered = [...events].sort((a, b) => a.date.localeCompare(b.date));
  for (const event of ordered) {
    const limit = Math.max(RECEIVED_MIN_TOLERANCE_CENTS, Math.round(Math.abs(event.amountCents) * RECEIVED_TOLERANCE));
    let best: { id: string; gap: number } | null = null;
    for (const r of received) {
      if (used.has(r.id) || r.accountId !== event.accountId || r.date.slice(0, 7) !== event.date.slice(0, 7)) continue;
      const gap = Math.abs(r.amountCents - event.amountCents);
      if (gap <= limit && (!best || gap < best.gap)) best = { id: r.id, gap };
    }
    if (best) {
      used.add(best.id);
      covered.add(event);
    }
  }
  return events.filter((e) => !covered.has(e));
}

/** An income already entered, as the employment events are matched against it (P48 08: with the event it names, if any). */
export interface ReceivedIncome {
  id: string;
  accountId: string | null;
  date: string;
  amountCents: number;
  payrollEmploymentId?: string | null;
  payrollEventKey?: string | null;
}

const coveredKey = (employmentId: string, key: string) => `${employmentId}|${key}`;

/**
 * P48 08: first, every event an entry names by its key (`payroll_event_key`) leaves, whatever the date or the amount of
 * the entry; then the approximate match (`withoutReceived`) runs with the entries that name no event only, so an entry
 * that covers the vacation never hides the 13th of the same month too.
 */
export function withoutReceivedPayrollEvents(events: readonly CashFlowEventInput[], received: readonly ReceivedIncome[]): CashFlowEventInput[] {
  const named = new Set<string>();
  for (const r of received) if (r.payrollEmploymentId && r.payrollEventKey) named.add(coveredKey(r.payrollEmploymentId, r.payrollEventKey));
  const open = events.filter((e) => !(e.launch?.kind === 'payroll' && named.has(coveredKey(e.launch.employmentId, e.launch.eventKey))));
  return withoutReceived(open, received.filter((r) => !r.payrollEventKey));
}

async function withoutReceivedPayroll(householdId: string, events: CashFlowEventInput[], today: string, endUtc: Date): Promise<CashFlowEventInput[]> {
  if (events.length === 0) return events;
  const toRow = (t: { id: string; accountId: string | null; date: Date; amount: { toNumber(): number }; payrollEmploymentId?: string | null; payrollEventKey?: string | null }): ReceivedIncome => ({
    id: t.id,
    accountId: t.accountId,
    date: dayString(t.date),
    amountCents: toCents(t.amount.toNumber()),
    payrollEmploymentId: t.payrollEmploymentId ?? null,
    payrollEventKey: t.payrollEventKey ?? null,
  });
  const select = { id: true, accountId: true, date: true, amount: true, payrollEmploymentId: true, payrollEventKey: true } as const;
  // Entries that name one of these events, whatever their date (an entry of 30/12 can cover a vacation due on 04/01)
  const keys = [...new Set(events.flatMap((e) => (e.launch?.kind === 'payroll' ? [e.launch.eventKey] : [])))];
  const employmentIds = [...new Set(events.flatMap((e) => (e.launch?.kind === 'payroll' ? [e.launch.employmentId] : [])))];
  const named = keys.length > 0
    ? await prisma.transaction.findMany({ where: { householdId, payrollEmploymentId: { in: employmentIds }, payrollEventKey: { in: keys } }, select })
    : [];
  const rows = await prisma.transaction.findMany({
    where: {
      householdId,
      type: 'INCOME',
      isRefund: false,
      isBalanceAdjustment: false, // an adjustment is not a salary that arrived
      recurringTransactionId: null,
      payrollEventKey: null, // P48 08: an entry that names an event covers that one only
      accountId: { in: [...new Set(events.map((e) => e.accountId))] },
      date: { gte: new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 1)), lte: endUtc },
    },
    select,
  });
  return withoutReceivedPayrollEvents(events, [...named.map(toRow), ...rows.map(toRow)]);
}

/**
 * The planned contribution of each savings goal in each month of the period that has none recorded yet, on the goal's
 * contribution day (before today: overdue, the builder moves it to today). The month is "done" once any contribution
 * exists for it, so a contributed month never shows again.
 */
async function reserveEvents(householdId: string, goals: ReturnType<typeof planGoalOf>[], today: string, end: string): Promise<CashFlowEventInput[]> {
  const planned = goals.filter((g) => g.accountId && g.contributionDay !== null);
  if (planned.length === 0) return [];
  const rows = await prisma.savingsGoalContribution.findMany({
    where: { householdId, goalId: { in: planned.map((g) => g.id) }, month: { gte: today.slice(0, 7), lte: end.slice(0, 7) } },
    select: { goalId: true, month: true },
  });
  const doneMonths = new Set(rows.map((r) => `${r.goalId}:${r.month}`));
  return plannedContributions(planned, { today, end, doneMonths }).map((p) => ({
    date: p.date,
    description: `Guardar: ${p.goalName}`,
    amountCents: -p.amountCents,
    source: 'reserve' as const,
    certainty: 'expected' as const,
    overdue: p.date < today,
    sourceId: p.goalId,
    accountId: p.accountId,
  }));
}

/**
 * Pending (unpaid) income and expense entries of the accounts. Dated before today they are due now (overdue, moved to
 * today by the builder). A pending invoice payment dated after today is left out: the invoice calculation ignores a
 * payment dated in the future, so the invoice event already carries that money.
 */
async function pendingEvents(householdId: string, accountIds: string[], endUtc: Date, today: string): Promise<CashFlowEventInput[]> {
  const rows = await prisma.transaction.findMany({
    where: { householdId, paid: false, accountId: { in: accountIds }, type: { in: ['INCOME', 'EXPENSE'] }, date: { lte: endUtc } },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });
  const events: CashFlowEventInput[] = [];
  for (const t of rows) {
    const date = dayString(t.date);
    if (isInvoicePayment(t) && date > today) continue;
    const cents = toCents(t.amount.toNumber());
    events.push({
      date,
      description: t.description?.trim() || t.categoryName || '',
      amountCents: t.type === 'INCOME' ? cents : -cents,
      source: 'pending',
      certainty: 'confirmed',
      overdue: date < today,
      sourceId: t.id,
      accountId: t.accountId!,
    });
  }
  return events;
}

/**
 * Occurrences the recurrences of the accounts have not generated yet, up to the end of the period. The date walk is the
 * one of the invoice forecast (`projectRecurrence`), with an open start: occurrences before today (a stale recurrence
 * the job has not caught up with) all count today, as overdue. A month that already holds a transaction of the
 * recurrence (generated, or adopted from an import) is not counted again.
 */
export async function recurrenceEvents(
  householdId: string,
  accountIds: string[],
  today: string,
  end: string,
  payroll: readonly PayrollLink[] = [],
  /**
   * `monthCoverage`: for the screens that sum a calendar month (income split, spreadsheet mirror). An occurrence that
   * another path entered counts as covered only when that entry counts for the occurrence's own month; the cash flow
   * itself leaves the option off, because the money already left whatever month the entry counts for.
   */
  options: { monthCoverage?: boolean; paidBy?: 'none' | 'only' } = {},
): Promise<CashFlowEventInput[]> {
  // P44 L4: a recurrence with a payer never takes money from its reference account (its occurrence has no account).
  // P45 L3: the month forecast lists those apart (`paidBy: 'only'`), never in the cash flow.
  const rows = await prisma.recurringTransaction.findMany({
    where: { householdId, isActive: true, accountId: { in: accountIds }, paidByPersonId: options.paidBy === 'only' ? { not: null } : null },
  });
  if (rows.length === 0) return [];
  const batch = await forecastBatch(prisma, rows);

  // Occurrences already generated, from the first month still to walk (the earliest scheduled run) to the end month. One
  // that was paid ahead counts for the month it refers to (its competence month), not for the month it is dated in.
  const firstDay = rows.map((r) => dayString(r.nextRunAt)).reduce((min, d) => (d < min ? d : min));
  const generated = await loadGeneratedKeys(prisma, {
    householdId,
    recurrences: rows.map((r) => ({ id: r.id, competenceOffsetMonths: r.competenceOffsetMonths })),
    fromMonth: firstDay.slice(0, 7),
    toMonth: end.slice(0, 7),
  });

  const fullAmountOn = (r: (typeof rows)[number], day: string): number => batch.expected(r, referenceMonthOf(localDate(day), r.competenceOffsetMonths)).amount;

  // Walk the dates of every recurrence first: an occurrence that another path already entered without the link (a bill typed
  // by hand before the job ran, P34) is covered by that row and must not be counted again (one rule: recurring-equivalent.ts)
  const walks = rows.map((r) => {
    const strategy = r.forecastStrategy ?? 'LAST';
    // Estimated: it follows the last value or reads the history; fixed and per-business-day amounts are expected
    const estimated = (r.followLastAmount && strategy === 'LAST') || strategy === 'CONSERVATIVE';
    const rec: ForecastRecurrence = {
      id: r.id,
      description: r.description,
      categoryName: r.categoryName,
      amount: r.amount.toNumber(),
      frequency: r.frequency,
      startDate: r.startDate,
      endDate: r.endDate,
      nextRunAt: r.nextRunAt,
      followLastAmount: estimated,
      // Early-payment discount: until its limit day (from `today` on) the occurrence costs the discounted amount
      amountOn: (day: string) => amountOnDay(fullAmountOn(r, day), earlyDiscountOf(r), day, today),
      sign: 1,
    };
    return { r, rec, items: projectRecurrence(rec, { windowStart: '0001-01-01', windowEnd: end }, today, generated) };
  });
  const covered = await findEquivalents(prisma, {
    householdId,
    subjects: walks
      .filter(({ r }) => r.frequency === 'MONTHLY')
      .map(({ r, items }) => ({
        row: r,
        isIncome: batch.isIncome(r),
        dueDays: items.map((item) => item.date),
        expectedAmounts: (day: string) => [r.amount.toNumber(), fullAmountOn(r, day), amountOnDay(fullAmountOn(r, day), earlyDiscountOf(r), day, today)],
      })),
  });
  const coveredKeys = new Set<string>();
  markCovered(coveredKeys, covered, { byMonth: options.monthCoverage });

  const events: CashFlowEventInput[] = [];
  for (const { r, rec, items } of walks) {
    const sign = batch.isIncome(r) ? 1 : -1;
    const link = payroll.find((l) => l.recurringTransactionId === r.id);
    // A benefit paid per business day linked to this recurrence takes the value calculated for the month it pays
    const benefitOwner = link ? undefined : payroll.find((l) => (l.data.benefits ?? []).some((b) => b.recurringTransactionId === r.id));
    const benefit = benefitOwner?.data.benefits?.find((b) => b.recurringTransactionId === r.id);
    const staleNext = dayString(r.nextRunAt) < today;
    items.forEach((item, index) => {
      if (rec.frequency === 'MONTHLY' && coveredKeys.has(`${r.id}:${item.date.slice(0, 7)}`)) return;
      // A salary recurrence fed by an employment takes the calculated net of the month it pays (raise, month after vacation)
      const calc = link ? salaryPaidInMonth(link.data, item.date.slice(0, 7)) : null;
      const benefitCalc = benefit && benefitOwner ? benefitPaidInMonth(benefitOwner.data, benefit, item.date.slice(0, 7)) : null;
      // What the screens show beside the discounted amount; a salary or benefit calculated value has no discount
      const quote = calc || benefitCalc ? null : earlyDiscountQuoteOf(r, fullAmountOn(r, item.date), item.date, today);
      const isNext = item.date === dayString(r.nextRunAt);
      const earlyDiscount = quote ? { ...quote, recurringId: r.id, occurrenceDate: item.date, canPayNow: isNext } : null;
      // P48 07: "Lançar a partir deste" opens the form with the full forecast of the next occurrence (the calculated value
      // of a salary or benefit fed by an employment, as the event shows it), never the discounted one
      const launchCents = calc ? calc.netCents : benefitCalc ? benefitCalc.amountCents : toCents(fullAmountOn(r, item.date));
      const launch: CashFlowLaunch | null = isNext
        ? {
            kind: 'recurrence',
            recurringId: r.id,
            dueDate: item.date,
            type: batch.isIncome(r) ? 'INCOME' : 'EXPENSE',
            categoryName: r.categoryName,
            accountId: r.accountId,
            description: r.description ?? item.description,
            amount: Math.abs(launchCents) / 100,
          }
        : null;
      events.push({
        date: item.date,
        description: item.description,
        amountCents: calc ? calc.netCents : benefitCalc ? benefitCalc.amountCents : sign * toCents(item.amount),
        source: 'recurrence',
        certainty: calc ? (calc.estimated ? 'estimated' : 'expected') : benefitCalc ? 'estimated' : item.followsLastAmount ? 'estimated' : 'expected',
        // Non-monthly stale recurrences are dated today by the walk, but their first run was due earlier
        overdue: item.date < today || (staleNext && index === 0),
        sourceId: r.id,
        accountId: r.accountId,
        ...(calc && { payrollKind: 'salary' as const }),
        ...(benefitCalc && { payrollKind: 'benefit' as const }),
        ...(earlyDiscount && { earlyDiscount }),
        ...(launch && { launch }),
      });
    });
  }
  return events;
}

/**
 * 13th installments, vacations and FGTS birthday withdrawals of the employments linked to an active salary recurrence,
 * from today on (what already happened is not forecast), on the account that receives them (when it is in the set);
 * plus the own events of the per-business-day benefits.
 */
export function payrollEvents(
  links: readonly PayrollLink[],
  scopeIds: ReadonlySet<string>,
  today: string,
  end: string,
  locale?: AppLocale,
): CashFlowEventInput[] {
  const events: CashFlowEventInput[] = [];
  for (const link of links) {
    const receiving = link.receivingAccountId;
    if (link.recurrenceActive && receiving && scopeIds.has(receiving)) {
      for (const e of extraPayrollEvents(link.data, { from: today, to: end, today, locale })) {
        // P48 08: "Lançar a partir deste" opens the form with the forecast of the event; saving names it by its key
        const launch: CashFlowLaunch = {
          kind: 'payroll',
          employmentId: e.employmentId,
          eventKey: e.key,
          dueDate: e.date,
          type: 'INCOME',
          categoryName: link.recurrenceCategoryName ?? 'SALARY',
          accountId: receiving,
          description: e.description,
          amount: Math.abs(e.netCents) / 100,
        };
        events.push({
          date: e.date,
          description: e.description,
          amountCents: e.netCents,
          source: 'payroll',
          certainty: e.estimated ? 'estimated' : 'expected',
          overdue: false,
          sourceId: e.employmentId,
          accountId: receiving,
          payrollKind: e.kind === 'vacation' ? 'vacation' : e.kind === 'fgts_birthday' ? 'fgts' : 'thirteenth',
          launch,
        });
      }
    }
    // Own events of the benefits paid per business day: only the ones that are available money and have no recurrence
    // (a linked one is already the recurrence's occurrence). Destination: the benefit's account, else the employment's.
    for (const b of benefitEvents(link.data, today, end, (x) => !x.recurringTransactionId && x.isAvailableCash)) {
      const accountId = b.accountId ?? link.data.accountId ?? null;
      if (!accountId || !scopeIds.has(accountId) || b.amountCents === 0) continue;
      events.push({
        date: b.paymentDate,
        description: b.name,
        amountCents: b.amountCents,
        source: 'payroll',
        certainty: 'estimated',
        overdue: false,
        sourceId: link.employmentId,
        accountId,
        payrollKind: 'benefit',
      });
    }
  }
  return events;
}

/**
 * P45 L3: the benefits paid per business day that are NOT available cash (a food card, say), with no recurrence of their
 * own. The cash flow leaves them out of the balance; the month forecast lists them apart, outside its totals.
 */
export function outsideCashBenefitEvents(links: readonly PayrollLink[], today: string, end: string): CashFlowEventInput[] {
  const events: CashFlowEventInput[] = [];
  for (const link of links) {
    for (const b of benefitEvents(link.data, today, end, (x) => !x.recurringTransactionId && !x.isAvailableCash)) {
      if (b.amountCents === 0) continue;
      events.push({
        date: b.paymentDate,
        description: b.name,
        amountCents: b.amountCents,
        source: 'payroll',
        certainty: 'estimated',
        overdue: false,
        sourceId: link.employmentId,
        accountId: b.accountId ?? link.data.accountId ?? '',
        payrollKind: 'benefit',
        outsideCash: true,
      });
    }
  }
  return events;
}

/**
 * P45 L3 + P44: pending expenses another person pays. They have no account (nothing leaves a cash account), so the cash
 * flow never sees them; the month forecast lists them apart. Dated before today they count today, as the flow does.
 */
async function pendingPaidByOthers(householdId: string, endUtc: Date, today: string): Promise<CashFlowEventInput[]> {
  const rows = await prisma.transaction.findMany({
    where: { householdId, paid: false, accountId: null, paidByPersonId: { not: null }, type: 'EXPENSE', date: { lte: endUtc } },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });
  return rows.map((t) => {
    const date = dayString(t.date);
    return {
      date,
      description: t.description?.trim() || t.categoryName || '',
      amountCents: -toCents(t.amount.toNumber()),
      source: 'pending' as const,
      certainty: 'confirmed' as const,
      overdue: date < today,
      sourceId: t.id,
      accountId: '',
    };
  });
}

/**
 * The payment of each card invoice on its due date, from the account that pays it: the card's linked account; else the
 * account the card's latest invoice payment came from; else nobody (listed apart, never in the balance). Cards paid by
 * an account outside the projection are skipped without calculating them.
 */
async function invoiceEvents(
  householdId: string,
  accounts: Array<{ id: string; name: string; type: string; linkedAccountId: string | null }>,
  scopeIds: ReadonlySet<string>,
  today: string,
  end: string,
): Promise<{ events: CashFlowEventInput[]; unassigned: UnassignedInvoiceInput[] }> {
  const cards = accounts.filter((a) => a.type === 'CREDIT');
  const events: CashFlowEventInput[] = [];
  const unassigned: UnassignedInvoiceInput[] = [];
  if (cards.length === 0) return { events, unassigned };

  const cashIds = new Set(accounts.filter((a) => (CASH_TYPES as readonly string[]).includes(a.type)).map((a) => a.id));
  const lastPayerOfCard = await lastPayers(householdId, cards.map((c) => c.id), today);
  const todayDate = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10))));
  // What each card still owes is allocated over its invoices once per request, not once per invoice
  const allocationCache = new Map<string, Promise<InvoiceAllocation>>();

  // The newest invoice is already closed in the month before today's (the walk goes further back to the oldest one open); the walk ends in the month of the period end
  const firstMonth = addMonthKey(today.slice(0, 7), -1);
  const lastMonth = end.slice(0, 7);

  for (const card of cards) {
    const payer =
      card.linkedAccountId && cashIds.has(card.linkedAccountId)
        ? card.linkedAccountId
        : (lastPayerOfCard.get(card.id) && cashIds.has(lastPayerOfCard.get(card.id)!) ? lastPayerOfCard.get(card.id)! : null);
    if (payer && !scopeIds.has(payer)) continue;

    const read = async (month: string) => ({
      month,
      data: (await calculateCreditCardInvoice(card.id, month, householdId, { limit: 1 }, { today: todayDate, allocationCache })).data as InvoiceSnapshot,
    });
    // The first invoice read says where the walk starts: the oldest invoice still open can be older than the window (what is
    // before it is paid), so an invoice overdue for more than a month is its own payment and is not folded into the first one
    const first = await read(firstMonth);
    const oldest = (first.data as { oldestOpenMonth?: string | null }).oldestOpenMonth;
    const months: string[] = [];
    for (let m = oldest && oldest < firstMonth ? oldest : firstMonth; m < firstMonth; m = addMonthKey(m, 1)) months.push(m);
    const earlierCount = months.length;
    for (let m = addMonthKey(firstMonth, 1); m <= lastMonth; m = addMonthKey(m, 1)) months.push(m);
    const others = await Promise.all(months.map(read)); // the card's allocation is shared, so these are cheap reads
    const walk: Array<{ month: string; data: InvoiceSnapshot }> = [...others.slice(0, earlierCount), first, ...others.slice(earlierCount)];
    for (const result of settleInvoices(walk, today)) {
      if (result.dueDate === null) {
        unassigned.push({ accountId: card.id, accountName: card.name, month: result.month, dueDate: null, amountCents: result.amountCents, reason: 'no_due_date' });
        continue;
      }
      if (result.dueDate > end) continue; // due after the period
      if (!payer) {
        unassigned.push({ accountId: card.id, accountName: card.name, month: result.month, dueDate: result.dueDate, amountCents: result.amountCents, reason: 'no_payer_account' });
        continue;
      }
      events.push({
        date: result.dueDate, // before today: the builder moves it to today and marks it overdue
        description: `Fatura ${card.name}`,
        amountCents: -result.amountCents,
        source: 'invoice',
        certainty: result.certainty,
        overdue: result.overdue,
        sourceId: card.id,
        accountId: payer,
        invoiceMonth: result.month,
      });
    }
  }
  return { events, unassigned };
}

/** Account each card's most recent invoice payment (dated up to today) came out of. */
async function lastPayers(householdId: string, cardIds: string[], today: string): Promise<Map<string, string>> {
  const todayDate = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10))));
  const rows = await prisma.transaction.findMany({
    where: {
      householdId,
      OR: cardIds.map((id) => invoicePaymentOfCardWhere(id)),
      accountId: { not: null },
      date: { lte: todayDate },
    },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    select: { accountId: true, attachmentUrl: true, invoicePaymentAccountId: true },
  });
  const result = new Map<string, string>();
  for (const row of rows) {
    const paidCard = invoicePaymentCardId(row);
    const cardId = cardIds.find((id) => id === paidCard);
    if (cardId && !result.has(cardId)) result.set(cardId, row.accountId!);
  }
  return result;
}
