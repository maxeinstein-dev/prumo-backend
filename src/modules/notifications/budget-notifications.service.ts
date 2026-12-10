import { prisma } from '../../shared/db/prisma.js';
import { NotificationType } from './notifications.schema.js';
import { createNotification } from './notifications.service.js';
import { monthOfDate, monthOrRangeWhere } from '../../shared/utils/competence.js';
import { budgetSpendingWhere, measureOf, measuredAmount, ownSpentOf, sumSpending } from '../budgets/budget-spending.js';
import { pickEffectiveBudgets } from '../budgets/budget-effective.js';
import { loadTheirShares } from '../people/own-share.js';
import { Prisma } from '../../generated/prisma/client.js';
import { GENERAL_BUDGET_CATEGORY } from '../../shared/enums/index.js';
import { categoryLabel, resolveLocale, type AppLocale } from '../../shared/i18n/locale.js';
import { isCustomCategoryName, toCustomCategoryId } from '../../shared/utils/categoryHelpers.js';
import { alertKindLevel, budgetAlertCopy, budgetAlertKind, budgetAlertLevel } from '../budgets/budget-status.js';
import { effectiveLimitCents } from '../budgets/budget-income-share.js';
import { loadIncomeBasesFor } from '../budgets/income-base.loader.js';

type BudgetRow = { id: string; categoryName: string; type: string; measure?: string | null; monthlyLimit: Prisma.Decimal; incomeSharePercent?: Prisma.Decimal | null };

/**
 * Display name of a budget category in a language: "Geral"/"General" for the General budget, the custom name (the same
 * in every language), or the system name.
 */
async function categoryDisplayNameOf(categoryName: string, locale: AppLocale): Promise<string> {
  if (isCustomCategoryName(categoryName)) {
    const customId = toCustomCategoryId(categoryName);
    if (!customId) return categoryName;
    const customCategory = await prisma.category.findUnique({ where: { id: customId }, select: { name: true } });
    return customCategory?.name || categoryName;
  }
  return categoryLabel(categoryName, locale);
}

/** The local-time instants that bound a month of notifications: `createdAt` is an instant, not a @db.Date. */
function notificationMonthBounds(month: string): { start: Date; end: Date } {
  return {
    start: new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1),
    end: new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0, 23, 59, 59, 999),
  };
}

/** A budget touched by a category in a month, with its limit and what it measures now. */
interface MeasuredBudget {
  budget: BudgetRow;
  limit: number;
  spending: number;
  fullSpending: number;
  measure: ReturnType<typeof measureOf>;
}

/**
 * The budgets a category touches in a month (its own and the General one) that have a valid limit, each with the amount
 * its mode measures now: the same amount the budget summary shows.
 */
async function measureTouchedBudgets(householdId: string, categoryName: string, budgetMonth: string): Promise<MeasuredBudget[]> {
  // A budget month is stored as the first day, a UTC-midnight date like every @db.Date value
  const budgetMonthStart = new Date(Date.UTC(Number(budgetMonth.slice(0, 4)), Number(budgetMonth.slice(5, 7)) - 1, 1));

  // The budget in force in the month (it repeats from its own month on): the newest one not after the month, unless it
  // ended before it. Same rule as the summary (see budget-effective.ts).
  const findBudget = async (name: string) => {
    const newest = await prisma.budget.findFirst({
      where: { householdId, categoryName: name, type: 'EXPENSE', month: { lte: budgetMonthStart } },
      orderBy: { month: 'desc' },
    });
    return newest ? (pickEffectiveBudgets([newest], budgetMonth)[0] ?? null) : null;
  };
  const categoryBudget = await findBudget(categoryName);
  const generalBudget = categoryName === GENERAL_BUDGET_CATEGORY ? null : await findBudget(GENERAL_BUDGET_CATEGORY);
  const budgets = [categoryBudget, generalBudget].filter((b): b is NonNullable<typeof b> => b !== null) as BudgetRow[];
  if (budgets.length === 0) return [];

  const periodWhere = monthOrRangeWhere({ month: budgetMonth });

  // What other people owe on the expenses of the month: only loaded when a budget is measured by the own share
  const theirShares = budgets.some((b) => measureOf(b) === 'OWN_SHARE')
    ? [...(await loadTheirShares(prisma, householdId, periodWhere as Prisma.TransactionWhereInput)).values()]
    : [];

  // The ceiling of the budget month (P27 L6), from the one function every reader uses
  const incomeBases = await loadIncomeBasesFor(prisma, householdId, budgets);

  const measured: MeasuredBudget[] = [];
  for (const budget of budgets) {
    const limitCents = effectiveLimitCents(budget, incomeBases, budgetMonth);
    if (limitCents === null || limitCents <= 0) {
      continue; // Invalid limit, or a percentage with no income base in force: nothing to compare with
    }
    // The spending of the budget in its month: the same definition the budget summary shows (see budget-spending.ts)
    const transactions = await prisma.transaction.findMany({
      where: budgetSpendingWhere({ householdId, categoryName: budget.categoryName, type: 'EXPENSE' }, periodWhere),
      select: { amount: true, isRefund: true },
    });
    const fullSpending = sumSpending(transactions);
    // What the limit is compared with: the own share for a budget measured separately, the full spending otherwise
    const spending = measuredAmount(budget, fullSpending, ownSpentOf(budget, fullSpending, theirShares));
    measured.push({ budget, limit: limitCents / 100, spending, fullSpending, measure: measureOf(budget) });
  }
  return measured;
}

/**
 * Check budget status and create notifications for 75% and 100% thresholds
 * Called after creating or updating a transaction
 *
 * Two budgets of the month can be touched by one expense: the budget of its category and the General budget (every
 * category). Each is checked on its own, with the amount its mode measures (the full spending, or the own share for a
 * budget measured separately): the same amount the budget summary shows.
 */
export async function checkBudgetThresholds(
  householdId: string,
  categoryName: string,
  transactionDate: Date,
  transactionAmount: number,
  transactionType: 'INCOME' | 'EXPENSE',
  competenceMonth?: string | null
) {
  // Only check expenses (budgets are for expenses)
  if (transactionType !== 'EXPENSE') {
    return;
  }

  // The budget month is the planning month: the reference month when set, else the month of the date.
  const budgetMonth = competenceMonth ?? monthOfDate(transactionDate);
  const measured = await measureTouchedBudgets(householdId, categoryName, budgetMonth);
  if (measured.length === 0) {
    return; // No budget touched by this expense
  }

  // Get household members to notify (all members should receive budget alerts)
  const members = await prisma.householdMember.findMany({
    where: { householdId },
    include: { user: { select: { id: true, locale: true } } },
  });

  // Check if we've already sent notifications for this threshold
  // We only want to send once per threshold per month
  // Query all BUDGET_ALERT notifications for this household in this month. `createdAt` is an instant (not a
  // @db.Date), so the month of the transaction date is bounded by local-time instants. The month comes from
  // monthOfDate, which reads a date from a @db.Date column (UTC midnight) as its own day: a local getter read the
  // day before when the transaction is the first of a month.
  const dateMonth = monthOfDate(transactionDate);
  const { start: notificationsStart, end: notificationsEnd } = notificationMonthBounds(dateMonth);
  const existingNotifications = await prisma.notification.findMany({
    where: {
      type: NotificationType.BUDGET_ALERT,
      userId: {
        in: members.map((m) => m.userId),
      },
      createdAt: {
        gte: notificationsStart,
        lte: notificationsEnd,
      },
    },
  });

  const notifications = [];

  for (const { budget, limit, spending, fullSpending, measure } of measured) {
    // Alerts already sent for this specific budget this month: each kind (75%, reached, exceeded) goes out once
    const sentAlerts = existingNotifications
      .filter((n) => {
        const metadata = n.metadata as any;
        // An alert resolved because the spending went back down no longer counts as sent: crossing the line again sends it
        return metadata && typeof metadata === 'object' && metadata.budgetId === budget.id && metadata.resolved !== true;
      })
      .map((n) => ({ status: (n.metadata as any)?.status, percentage: (n.metadata as any)?.percentage }));

    const kind = budgetAlertKind(spending, limit, sentAlerts);
    if (kind === null) {
      continue;
    }
    const roundedPercentage = Math.round((spending / limit) * 10000) / 100;

    const deepLink = `/app/budgets?budgetId=${budget.id}`;
    // A budget measured separately says so: the amounts in the message are the own share, not the full spending
    const ownShare = measure === 'OWN_SHARE';
    // Each member reads the alert in the language of their own account
    const copies = new Map<AppLocale, { title: string; message: string }>();
    const copyFor = async (locale: AppLocale) => {
      let copy = copies.get(locale);
      if (!copy) {
        copy = budgetAlertCopy(kind, { name: await categoryDisplayNameOf(budget.categoryName, locale), spending, limit, ownShare }, locale);
        copies.set(locale, copy);
      }
      return copy;
    };

    for (const member of members) {
      if (member.user) {
        try {
          const { title, message } = await copyFor(resolveLocale(member.user.locale));
          const notification = await createNotification({
            userId: member.user.id,
            type: NotificationType.BUDGET_ALERT,
            title,
            message,
            metadata: {
              budgetId: budget.id,
              householdId,
              categoryName: budget.categoryName,
              percentage: roundedPercentage,
              status: kind,
              spending,
              fullSpending,
              measure,
              limit,
              ...(kind === 'exceeded' ? { overBudget: spending - limit } : {}),
              month: notificationsStart.toISOString(),
            },
            deepLink,
          });
          notifications.push(notification);
        } catch (error) {
          console.error(`[checkBudgetThresholds] Error creating ${kind} notification for user ${member.user.id}:`, error);
        }
      }
    }
  }

  return notifications;
}

/**
 * Brings the budget alerts of a category and month in line with the spending as it is now. Called after a purchase is
 * deleted, edited or moved to another category (with the category, date and reference month it had BEFORE the change,
 * and again with the ones it has after): an alert whose level the budget no longer reaches is archived as resolved, an
 * alert still at its level is rewritten when the amounts changed. A rise to a higher level is not handled here: the
 * threshold check (checkBudgetThresholds) sends it.
 */
export async function refreshBudgetAlerts(householdId: string, categoryName: string, transactionDate: Date, competenceMonth?: string | null) {
  const budgetMonth = competenceMonth ?? monthOfDate(transactionDate);
  const measured = await measureTouchedBudgets(householdId, categoryName, budgetMonth);
  if (measured.length === 0) return;

  const members = await prisma.householdMember.findMany({
    where: { householdId },
    include: { user: { select: { id: true, locale: true } } },
  });
  const localeOf = new Map(members.flatMap((m) => (m.user ? [[m.user.id, resolveLocale(m.user.locale)] as const] : [])));
  const dateMonth = monthOfDate(transactionDate);
  const { start: monthStart, end: monthEnd } = notificationMonthBounds(dateMonth);
  const existing = await prisma.notification.findMany({
    where: {
      type: NotificationType.BUDGET_ALERT,
      userId: { in: members.map((m) => m.userId) },
      status: { not: 'ARCHIVED' },
      createdAt: { gte: monthStart, lte: monthEnd },
    },
  });

  for (const { budget, limit, spending, fullSpending, measure } of measured) {
    const level = budgetAlertLevel(spending, limit);
    const percentage = Math.round((spending / limit) * 10000) / 100;
    for (const notification of existing) {
      const metadata = (notification.metadata ?? {}) as Record<string, unknown>;
      if (metadata.budgetId !== budget.id || metadata.resolved === true || notification.status === 'ARCHIVED') continue;
      const kindLevel = alertKindLevel(metadata.status);
      if (kindLevel === 0) continue;
      try {
        if (level < kindLevel) {
          await prisma.notification.update({
            where: { id: notification.id },
            data: { status: 'ARCHIVED', archivedAt: new Date(), metadata: { ...metadata, resolved: true, spending, fullSpending, percentage } as Prisma.InputJsonValue },
          });
          continue;
        }
        if (level > kindLevel) continue;
        const locale = localeOf.get(notification.userId) ?? resolveLocale(null);
        const name = await categoryDisplayNameOf(budget.categoryName, locale);
        const copy = budgetAlertCopy(metadata.status as 'warning' | 'reached' | 'exceeded', { name, spending, limit, ownShare: measure === 'OWN_SHARE' }, locale);
        if (copy.message === notification.message && copy.title === notification.title) continue;
        await prisma.notification.update({
          where: { id: notification.id },
          data: {
            title: copy.title,
            message: copy.message,
            metadata: {
              ...metadata,
              percentage,
              spending,
              fullSpending,
              limit,
              ...(metadata.status === 'exceeded' ? { overBudget: spending - limit } : {}),
            } as Prisma.InputJsonValue,
          },
        });
      } catch (error) {
        console.error(`[refreshBudgetAlerts] Error updating notification ${notification.id}:`, error);
      }
    }
  }
}
