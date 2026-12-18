import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError, type ErrorCode } from '../../shared/errors/index.js';
import { CUSTOM_CATEGORY_PREFIX } from '../../shared/utils/categoryHelpers.js';
import { createMovementInTx } from '../investments/investments.service.js';
import { createTransaction } from '../transactions/transactions.service.js';
import type { CreateTransactionInput } from '../transactions/transactions.schema.js';
import { XP_PACKAGE, saoPauloDay } from './capture-xp.js';
import { autoConfirmReinvestment } from './captures.xp.js';
import { OPEN_FINANCE_PACKAGE } from './open-finance-package.js';

/**
 * Yields confirm themselves (decision of 14/12/2026). What counts as a yield:
 * - the daily yield of the savings that the Open Finance import drafts (`yieldDate`), and a bank line of an account linked
 *   to the Open Finance that the bank itself calls yield, fund income or interest ("Rendimentos...", "Dividendos...",
 *   "Pgto Juros..."), never a Pix, an own transfer (pairKey / warning) or an expense;
 * - the notification of the XP that says a fund paid income (XP_INCOME). The reinvestment (notice or execution) is NOT a
 *   yield: it is a purchase of the asset with the balance, needs a quantity and stays pending for the screen.
 *
 * A yield becomes an INCOME in the category "Rendimentos" of the household, in the account the money came into, paid, with
 * `sourceRef = notif:<dedupKey>` (the same reference as a manual confirm, so the unique index keeps it from being written
 * twice). The capture is claimed in the SAME database transaction as the lançamento and carries `autoConfirmed` in its
 * reading, for audit. On the XP the money is in the balance of the account (it grows the cash at the broker), so when the
 * portfolio has the position the income is also written as an income movement of it with `outsideCash`: the position shows
 * what it paid and the cash at the broker is not counted a second time.
 */

export const YIELDS_CATEGORY_NAME = 'Rendimentos';
/** Same reference as captureSourceRef (captures.service.ts), not imported to keep the service free to call this module. */
const sourceRefOf = (dedupKey: string): string => `notif:${dedupKey}`;
const XP_INCOME_KIND = 'XP_INCOME';
const TICKER = /\b([A-Z]{4}\d{1,2})\b/;
const YIELD_TEXT = /^(rendimentos?|dividendos?|juros sobre capital|jcp|pgto juros)\b/i;

export interface YieldReading {
  source: 'open-finance' | 'xp';
  cents: number;
  /** YYYY-MM-DD */
  day: string;
  description: string;
  /** Open Finance: the account of the link (the reading carries it). XP: null, resolved from the portfolio. */
  accountId: string | null;
  ticker: string | null;
}

const fold = (text: string): string => text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const field = (parsed: unknown, key: string): unknown => (parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[key] : undefined);

/** Pure: the yield a stored capture reads as, or null when it is anything else. */
export function yieldReadingOf(capture: { package: string; postedAt: Date; parsed: unknown }): YieldReading | null {
  const cents = field(capture.parsed, 'amountCents');
  if (typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents <= 0) return null;
  const description = field(capture.parsed, 'description');
  const text = typeof description === 'string' && description.trim() ? description.trim() : null;

  if (capture.package === XP_PACKAGE) {
    const ticker = field(capture.parsed, 'ticker');
    if (field(capture.parsed, 'kind') !== XP_INCOME_KIND || typeof ticker !== 'string' || !TICKER.test(ticker)) return null;
    return { source: 'xp', cents, day: saoPauloDay(capture.postedAt), description: text ?? `Rendimento ${ticker}`, accountId: null, ticker };
  }

  if (capture.package === OPEN_FINANCE_PACKAGE) {
    const accountId = field(capture.parsed, 'accountId');
    if (typeof accountId !== 'string' || !accountId) return null;
    if (field(capture.parsed, 'type') !== 'INCOME' || field(capture.parsed, 'pairKey') || field(capture.parsed, 'warning')) return null;
    const yieldDate = field(capture.parsed, 'yieldDate');
    const isDaily = typeof yieldDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(yieldDate);
    if (!isDaily && !(text && YIELD_TEXT.test(fold(text)))) return null;
    const ticker = text ? (TICKER.exec(text.toUpperCase())?.[1] ?? null) : null;
    return { source: 'open-finance', cents, day: isDaily ? (yieldDate as string) : saoPauloDay(capture.postedAt), description: text ?? 'Rendimento', accountId, ticker };
  }
  return null;
}

/** The category "Rendimentos" (income) of the household: the one it has, or one created once (safe against a race). */
export async function ensureYieldsCategory(householdId: string): Promise<string> {
  const where = { householdId, name: YIELDS_CATEGORY_NAME, type: 'INCOME' as const };
  const found = await prisma.category.findFirst({ where, select: { id: true }, orderBy: { createdAt: 'asc' } });
  if (found) return found.id;
  try {
    return (await prisma.category.create({ data: where, select: { id: true } })).id;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'P2002') throw error;
    return (await prisma.category.findFirstOrThrow({ where, select: { id: true } })).id;
  }
}

/** The account an XP income came into: the account of the position of the ticker, a rule of the household, or the only investment account. */
async function xpAccountFor(householdId: string, ticker: string): Promise<string | null> {
  const position = await prisma.investmentPosition.findFirst({
    where: { householdId, kind: 'STOCK_EXCHANGE', ticker, closedAt: null, study: false },
    orderBy: { createdAt: 'asc' },
    select: { accountId: true },
  });
  if (position) return position.accountId;
  const rule = await prisma.captureAccountRule.findFirst({ where: { householdId, package: XP_PACKAGE, kind: XP_INCOME_KIND }, select: { accountId: true } });
  if (rule) return rule.accountId;
  const accounts = await prisma.account.findMany({ where: { householdId, type: 'INVESTMENT', isActive: true }, select: { id: true }, take: 2 });
  return accounts.length === 1 ? accounts[0]!.id : null;
}

/**
 * A confirm that lost the race: the unique sourceRef (P2002) or the capture claimed by someone else first. It is not a
 * skipped yield (the capture is confirmed, only not by this run). By the code: `instanceof ConflictError` was never true,
 * because AppError resets the prototype (P49 ticket 06).
 */
const LOST_RACE_CODES: ReadonlySet<unknown> = new Set<ErrorCode | 'P2002'>(['P2002', 'CAPTURE_CHANGED_ELSEWHERE', 'CAPTURE_NOT_PENDING']);
const lostRace = (error: unknown): boolean => LOST_RACE_CODES.has((error as { code?: unknown } | null)?.code);

const localMidnight = (day: string): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!, 0, 0, 0, 0);
};

export interface AutoConfirmResult {
  confirmed: number;
  /** Eligible captures left pending (no account to put them in, or a failed write): the screen still offers them. */
  skipped: number;
}

/**
 * Confirms by themselves the pending yields of a household (all of them, or only the captures with these dedup keys).
 * Does nothing when the household turned `autoConfirmYields` off. Idempotent: a confirmed capture is no longer pending
 * and the lançamento carries the unique `sourceRef` of the capture.
 */
export async function autoConfirmYields(householdId: string, options: { dedupKeys?: readonly string[] } = {}): Promise<AutoConfirmResult> {
  const result: AutoConfirmResult = { confirmed: 0, skipped: 0 };
  const household = await prisma.household.findUnique({ where: { id: householdId }, select: { autoConfirmYields: true } });
  if (!household?.autoConfirmYields) return result;
  if (options.dedupKeys && options.dedupKeys.length === 0) return result;

  const pending = await prisma.capturedNotification.findMany({
    where: {
      householdId,
      status: 'PENDING',
      package: { in: [XP_PACKAGE, OPEN_FINANCE_PACKAGE] },
      ...(options.dedupKeys ? { dedupKey: { in: [...options.dedupKeys] } } : {}),
    },
    select: { id: true, userId: true, package: true, postedAt: true, parsed: true, dedupKey: true },
    orderBy: [{ postedAt: 'asc' }, { id: 'asc' }],
  });

  let categoryId: string | null = null;
  for (const capture of pending) {
    if (capture.package === XP_PACKAGE && field(capture.parsed, 'kind') === 'XP_REINVEST_DONE') {
      try {
        const outcome = await autoConfirmReinvestment({ householdId, userId: capture.userId }, capture);
        if (outcome === 'confirmed') result.confirmed++;
        else if (outcome === 'skipped') result.skipped++;
      } catch (error) {
        if (!lostRace(error)) result.skipped++;
      }
      continue;
    }
    const reading = yieldReadingOf(capture);
    if (!reading) continue;
    try {
      const accountId = reading.accountId ?? (await xpAccountFor(householdId, reading.ticker!));
      const account = accountId ? await prisma.account.findFirst({ where: { id: accountId, householdId, isActive: true }, select: { id: true, type: true } }) : null;
      if (!account || account.type === 'CREDIT') {
        result.skipped++;
        continue;
      }
      categoryId ??= await ensureYieldsCategory(householdId);
      if (await confirmYield({ householdId, categoryId, capture, reading, accountId: account.id, isInvestment: account.type === 'INVESTMENT' })) result.confirmed++;
    } catch (error) {
      // One capture that fails (a lost race, a rule of the ledger) never stops the others: it stays pending.
      if (!lostRace(error)) result.skipped++;
    }
  }
  return result;
}

async function confirmYield(input: {
  householdId: string;
  categoryId: string;
  capture: { id: string; userId: string; dedupKey: string; parsed: unknown };
  reading: YieldReading;
  accountId: string;
  isInvestment: boolean;
}): Promise<boolean> {
  const { householdId, capture, reading } = input;
  const sourceRef = sourceRefOf(capture.dedupKey);
  const position =
    input.isInvestment && reading.ticker
      ? await prisma.investmentPosition.findFirst({
          where: { householdId, accountId: input.accountId, kind: 'STOCK_EXCHANGE', ticker: reading.ticker, closedAt: null, study: false },
          include: { account: true },
        })
      : null;
  const mark: Record<string, unknown> = { rule: 'yield', at: new Date().toISOString(), ...(position ? { positionId: position.id } : {}), ...(!position && reading.ticker && input.isInvestment ? { unlinkedTicker: reading.ticker } : {}) };

  await createTransaction(
    {
      type: 'INCOME',
      accountId: input.accountId,
      categoryName: `${CUSTOM_CATEGORY_PREFIX}${input.categoryId}`,
      amount: reading.cents / 100,
      description: reading.description.slice(0, 255),
      date: localMidnight(reading.day),
      paid: true,
      householdId,
      sourceRef,
      isSplit: false,
    } as CreateTransactionInput,
    capture.userId,
    {
      inTransaction: async (tx, created) => {
        const claimed = await tx.capturedNotification.updateMany({
          where: { id: capture.id, householdId, status: 'PENDING' },
          data: {
            status: 'CONFIRMED',
            transactionId: created.id,
            parsed: { ...((capture.parsed ?? {}) as Prisma.InputJsonObject), autoConfirmed: mark as Prisma.InputJsonObject },
          },
        });
        if (claimed.count !== 1) throw new CodedError('CAPTURE_CHANGED_ELSEWHERE', 'The capture is no longer pending');
        if (position) {
          await createMovementInTx(tx, position as never, { type: 'INCOME', date: reading.day, amount: reading.cents / 100, outsideCash: true, sourceRef } as never);
        }
      },
    },
  );
  return true;
}

/** After an Open Finance import: the drafts just made are confirmed; a failure never fails the import (they stay pending). */
export async function autoConfirmYieldsQuietly(householdId: string): Promise<AutoConfirmResult | null> {
  try {
    return await autoConfirmYields(householdId);
  } catch {
    return null;
  }
}
