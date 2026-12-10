/**
 * The Início of the phone (P27 L2, specs/redesign-enxuto.md): the answers to "consegui economizar?" and "tem algo para
 * olhar?". Pure: no database, no clock (`today` is an argument). Money in whole cents. The loader
 * (home-summary.loader.ts) reads the budgets, the net worth and the review and hands them here.
 *
 * The rules, so the screen and the tests say the same thing:
 * - Today is what was paid; the planned entries the budget also counts are a forecast, shown apart (decision of
 *   02/12/2026).
 * - Saved this month = what the "Investimentos" budget measures among the paid transfers into an investment account
 *   (P24); the goal is its limit. No such budget: no goal and nothing counted as saved. Money kept in a piggy bank
 *   inside a checking account is not saved (decision of 02/12/2026: it is for daily spending).
 * - Accumulated (P36): the savings goals and piggy banks plus the investments (the value of the portfolio), plus the
 *   reserves kept outside the accounts (none today), see accumulatedCents in accounts/money-definitions.ts.
 * - A category is over when what was paid passed its limit; it will pass (forecast) when what was paid is within the
 *   limit and the planned entries take it past; it is ahead when, in the current month, its paid variable spending
 *   (the paid fixed charges left out of the pace) runs AHEAD_MARGIN_POINTS above the share of the month already gone
 *   and at least AHEAD_MIN_SHARE of the limit is paid. The General and the Investimentos budgets are never flagged.
 * - From the review (P26) only what may be a mistake shows here: possible double charges and new places.
 */

import { accumulatedCents, type CardDebtSummary } from '../accounts/money-definitions.js';

/** Points (percent of the limit) the variable spending must run above the share of the month gone. */
export const AHEAD_MARGIN_POINTS = 25;
/** Share of the limit that must be paid before a category can be ahead (keeps day-1 noise out). */
export const AHEAD_MIN_SHARE = 0.5;
export const WATCH_MAX_CATEGORIES = 3;

const GENERAL = 'GENERAL';
const WATCH_KINDS = new Set(['DUPLICATE', 'NEW']);

export interface BudgetLine {
  categoryName: string;
  limitCents: number;
  /** What the budget screen compares with its limit: paid and planned, whole or own share. */
  measuredCents: number;
  /** The part of `measuredCents` already paid. */
  paidCents: number;
  /** The part of `paidCents` that came from recurring charges. */
  recurringCents: number;
}

export interface WatchItem {
  kind: string;
  key: string;
  label: string;
  cents: number;
}

export type WatchState = 'over' | 'forecast' | 'ahead';

export interface WatchCategory {
  categoryName: string;
  state: WatchState;
  /** Paid so far (today). */
  paidCents: number;
  /** Paid plus planned: where the month ends if the planned entries are paid. */
  forecastCents: number;
  limitCents: number;
  /** Ahead only: the paid variable spending over what the paid fixed charges left of the limit, whole percent. */
  pacePercent: number | null;
}

export interface HomeInput {
  /** 'YYYY-MM' */
  month: string;
  /** 'YYYY-MM-DD' */
  today: string;
  /** Category name ('CUSTOM:<id>' or a system name) of the household's "Investimentos"; null when it has none. */
  investmentsCategoryName: string | null;
  budgets: readonly BudgetLine[];
  review: readonly WatchItem[];
  investmentsCents: number;
  reservesCents: number;
  /** What the savings goals and piggy banks hold (P36 "acumulado": goals + investments); absent counts as zero. */
  goalsCents?: number;
  accumulatedEstimated: boolean;
}

export interface HomeSummary {
  month: string;
  /** Share of the month already gone, whole percent (100 for a past month): the pace an ahead category is read against. */
  elapsedPercent: number;
  savings: { savedCents: number; goalCents: number | null; accumulatedCents: number; estimated: boolean };
  watch: { items: WatchItem[]; categories: WatchCategory[] };
  /** P36: "dinheiro em conta" today (the loader adds it; the pure builder does not know it). */
  moneyInAccountsCents?: number;
  /** P36: "dívida do cartão", parcels included, with the invoice of the month apart; null when its read failed. */
  cardDebt?: CardDebtSummary | null;
}

/** Share of `month` already gone on `today`, today included: 1 for a past month, 0 for a future one. */
export function monthElapsedShare(month: string, today: string): number {
  const current = today.slice(0, 7);
  if (month < current) return 1;
  if (month > current) return 0;
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return Number(today.slice(8, 10)) / days;
}

/** The paid variable spending over what the paid fixed charges left of the limit, in percent; null when nothing is left. */
function variablePace(line: BudgetLine): number | null {
  const fixed = Math.min(Math.max(line.recurringCents, 0), line.paidCents);
  const room = line.limitCents - fixed;
  return room > 0 ? ((line.paidCents - fixed) / room) * 100 : null;
}

/** 'over', 'forecast', 'ahead' or null for a budget, `elapsed` being the share of its month already gone. */
export function categoryState(line: BudgetLine, elapsed: number): WatchState | null {
  const { limitCents, paidCents, measuredCents } = line;
  if (limitCents <= 0) return null;
  if (paidCents > limitCents) return 'over';
  if (measuredCents > limitCents) return 'forecast';
  if (elapsed >= 1 || paidCents < limitCents * AHEAD_MIN_SHARE) return null;
  const pace = variablePace(line);
  return pace !== null && pace - elapsed * 100 >= AHEAD_MARGIN_POINTS ? 'ahead' : null;
}

/**
 * The saved-against-goal block, shared by the Início and the Economias screen so both show the same numbers: the goal
 * and the saved come from the Investimentos budget, the accumulated from the net worth.
 */
export function buildSavingsBlock(input: Pick<HomeInput, 'investmentsCategoryName' | 'budgets' | 'investmentsCents' | 'reservesCents' | 'goalsCents' | 'accumulatedEstimated'>): HomeSummary['savings'] {
  const invest = input.investmentsCategoryName ? input.budgets.find((b) => b.categoryName === input.investmentsCategoryName) : undefined;
  return {
    savedCents: invest ? invest.paidCents : 0,
    goalCents: invest ? invest.limitCents : null,
    accumulatedCents: accumulatedCents({ goalsCents: input.goalsCents, investmentsCents: input.investmentsCents, reservesCents: input.reservesCents }),
    estimated: input.accumulatedEstimated,
  };
}

const ORDER: Record<WatchState, number> = { over: 0, forecast: 1, ahead: 2 };

export function buildHomeSummary(input: HomeInput): HomeSummary {
  const elapsed = monthElapsedShare(input.month, input.today);

  // Over: by how much the paid passed; will pass: by how much the forecast passes; ahead: by the share paid
  const weight = (b: BudgetLine, state: WatchState): number =>
    state === 'over' ? b.paidCents - b.limitCents : state === 'forecast' ? b.measuredCents - b.limitCents : b.paidCents / b.limitCents;
  const flagged = input.budgets
    .filter((b) => b.categoryName !== GENERAL && b.categoryName !== input.investmentsCategoryName)
    .map((b) => ({ b, state: categoryState(b, elapsed) }))
    .filter((x): x is { b: BudgetLine; state: WatchState } => x.state !== null)
    .sort((x, y) => ORDER[x.state] - ORDER[y.state] || weight(y.b, y.state) - weight(x.b, x.state));

  return {
    month: input.month,
    elapsedPercent: Math.round(elapsed * 100),
    savings: buildSavingsBlock(input),
    watch: {
      items: input.review.filter((r) => WATCH_KINDS.has(r.kind)).map((r) => ({ kind: r.kind, key: r.key, label: r.label, cents: r.cents })),
      categories: flagged.slice(0, WATCH_MAX_CATEGORIES).map(({ b, state }) => ({
        categoryName: b.categoryName,
        state,
        paidCents: b.paidCents,
        forecastCents: b.measuredCents,
        limitCents: b.limitCents,
        pacePercent: state === 'ahead' ? Math.round(variablePace(b) ?? 0) : null,
      })),
    },
  };
}
