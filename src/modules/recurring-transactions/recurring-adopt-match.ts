import { normalizeDescription } from './detect.js';

/**
 * Which unlinked transaction is the occurrence of a monthly recurrence that some other path already entered (a confirmed
 * notification capture, the card statement OFX, the sheet, or a hand-typed row), so the job links it instead of
 * creating a second charge. Pure: the service loads the candidates (same household, unlinked, dated from
 * `adoptWindowStart(due)` to the end of the due day's month) and links the first one it can.
 *
 * Every candidate must, whatever its tier:
 *  - be dated from ADOPT_DAYS_BEFORE before to ADOPT_DAYS_AFTER after the due day (a late payment is not the next month's);
 *    the own account's same name may also come from the first of the due month (`ownMonthStart`, a bill due on the 10th paid on the 1st);
 *  - not be marked for another month than the occurrence's (its competenceMonth is the due month or the reference month, or empty);
 *  - not be a pair the user undid (`rejectedIds`).
 * Two tiers:
 *  1. Same name: the normalized description equals the recurrence name or one of its aliases, with the amount between
 *     AMOUNT_BAND_MIN and AMOUNT_BAND_MAX of an expected amount (the same name with a very different value is another
 *     charge: a market of 35 is not the market of 800); a recurrence that follows the last value (a variable bill) takes
 *     VARIABLE_BAND_MIN..MAX instead, since its forecast is only an estimate. The same band serves the job, the forecasts and the manual entry,
 *     so the job never adopts what the forecast shows as still to come.
 *  2. Similar name: one compact name (no spaces) contains the other, the shorter with at least SIMILAR_MIN_LENGTH
 *     characters; the amount within AMOUNT_TOLERANCE of an expected amount. Never a row whose name is exactly the name of
 *     another active recurrence of the household (that charge is theirs).
 * A row of ANOTHER account than the recurrence's counts only when that account is one of `otherAccountIds` (the cards
 * linked to the recurrence account and the like: two people of one household have their own accounts, and a charge of
 * one must not cover the other's), with the stricter conditions of tier 2 (the name, same or similar, and the amount
 * within AMOUNT_TOLERANCE), and the caller is told (`differentAccount`). Any other account's row is left out, or, for the
 * read-only report (`includeUnlinkable`), listed with `linkable: false`. Rows of the recurrence's own account always come first.
 * Inside a tier: the closest day to the due day, then the closest amount, then the input order (oldest first).
 *
 * The pool never goes past the end of the due day's month: a row of the next month linked here would make the next
 * month's guard believe its occurrence already exists.
 */
export const ADOPT_DAYS_BEFORE = 7;
export const ADOPT_DAYS_AFTER = 3;
export const AMOUNT_TOLERANCE = 0.1;
export const SIMILAR_MIN_LENGTH = 6;
export const AMOUNT_BAND_MIN = 0.5;
export const AMOUNT_BAND_MAX = 1.5;
/** A recurrence that follows the last value (a variable bill: light, water) has no fixed amount to compare with: a wider band. */
export const VARIABLE_BAND_MIN = 0.3;
export const VARIABLE_BAND_MAX = 3;

/** The recurrence follows the last confirmed value (the last-value flag or the conservative strategy): its forecast is an estimate. */
export function followsLastAmount(row: { followLastAmount?: boolean | null; forecastStrategy?: string | null }): boolean {
  const strategy = row.forecastStrategy ?? 'LAST';
  return (!!row.followLastAmount && strategy === 'LAST') || strategy === 'CONSERVATIVE';
}

export interface AdoptCandidate {
  id: string;
  description: string | null;
  amount: number;
  /** 'YYYY-MM-DD' */
  date: string;
  /** Account of the row; absent means "the recurrence's own" (callers that already filtered by account). */
  accountId?: string | null;
  /** 'YYYY-MM' the row is marked for, when the user marked one. */
  competenceMonth?: string | null;
  /** Who paid it when it is an expense paid by another person (P44); absent/null: paid by the user. */
  paidByPersonId?: string | null;
}

export interface AdoptMatch {
  id: string;
  /** The row sits on another account than the recurrence's. */
  differentAccount: boolean;
  /** False only for a row of an account that may not stand for the recurrence's (listed by `includeUnlinkable` only). */
  linkable: boolean;
}

export interface AdoptContext {
  /** Normalized names of the recurrence (recurrenceNameKeys). */
  names: ReadonlySet<string>;
  /** The amounts the occurrence could carry (full and, when there is one, discounted). */
  expectedAmounts: readonly number[];
  /** 'YYYY-MM-DD' of the occurrence. */
  dueDay: string;
  /** Normalized names of the household's OTHER active recurrences. */
  foreignNames: ReadonlySet<string>;
  /** Account of the recurrence. Absent: every candidate is taken as being on it. */
  accountId?: string;
  /** Other accounts that may stand for the recurrence's (cards linked to it). Absent: none. */
  otherAccountIds?: ReadonlySet<string>;
  /** Ids of the rows the user undid for this recurrence. */
  rejectedIds?: ReadonlySet<string>;
  /** 'YYYY-MM' the occurrence refers to (the due month plus the recurrence's offset); the due month is always accepted. */
  referenceMonth?: string;
  /** The forecast is an estimate (followsLastAmount): the same-name band is VARIABLE_BAND_MIN..MAX instead of the fixed one. */
  followsLastAmount?: boolean;
  /**
   * The own account's same name is also taken from the first day of the due month (a bill due on the 10th, paid on the 1st),
   * not only from ADOPT_DAYS_BEFORE before. The caller sets it only when nothing earlier is still owed (no occurrence of
   * the month before waiting), else that payment may be the earlier one's.
   */
  ownMonthStart?: boolean;
  /** Also return the rows of accounts that may not stand for the recurrence's, flagged `linkable: false`. */
  includeUnlinkable?: boolean;
  /**
   * Default payer of the recurrence (P44 L4). A common recurrence (absent/null) never takes a row that has a payer; a
   * recurrence with a payer takes only a row of that same payer (never one of an account: converting is explicit).
   */
  paidByPersonId?: string | null;
}

const DAY_MS = 86_400_000;
const toUtc = (day: string) => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
const fromUtc = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const compact = (key: string) => key.replace(/\s+/g, '');

/**
 * First day the loaders read candidates from: the EARLIER of ADOPT_DAYS_BEFORE days before the due day and the first day
 * of its month. It is only where the loading starts: the rule itself keeps the day window (matchAdoptable).
 */
export function adoptWindowStart(dueDay: string): string {
  const back = fromUtc(toUtc(dueDay) - ADOPT_DAYS_BEFORE * DAY_MS);
  const monthStart = `${dueDay.slice(0, 7)}-01`;
  return back < monthStart ? back : monthStart;
}

/** A normalized description resembles one of the names (compact containment, either way). */
export function similarName(key: string, names: ReadonlySet<string>): boolean {
  const a = compact(key);
  if (a.length < SIMILAR_MIN_LENGTH) return false;
  for (const name of names) {
    const b = compact(name);
    const shorter = a.length <= b.length ? a : b;
    if (shorter.length < SIMILAR_MIN_LENGTH) continue;
    if (a.includes(b) || b.includes(a)) return true;
  }
  return false;
}

/** The candidates that are the occurrence, best first (empty: none, create the occurrence). */
export function matchAdoptable(candidates: readonly AdoptCandidate[], ctx: AdoptContext): AdoptMatch[] {
  const due = toUtc(ctx.dueDay);
  const dueMonth = ctx.dueDay.slice(0, 7);
  const ranked: Array<{ id: string; other: boolean; linkable: boolean; tier: number; days: number; gap: number; index: number }> = [];
  candidates.forEach((c, index) => {
    if (ctx.rejectedIds?.has(c.id)) return;
    if ((c.paidByPersonId ?? null) !== (ctx.paidByPersonId ?? null)) return;
    const key = normalizeDescription(c.description);
    if (!key) return;
    if (c.competenceMonth && c.competenceMonth !== dueMonth && c.competenceMonth !== ctx.referenceMonth) return;
    const other = ctx.accountId !== undefined && c.accountId != null && c.accountId !== ctx.accountId;
    const linkable = !other || (c.accountId != null && ctx.otherAccountIds?.has(c.accountId) === true);
    if (!linkable && !ctx.includeUnlinkable) return;
    const offset = Math.round((toUtc(c.date) - due) / DAY_MS);
    const strictWindow = offset >= -ADOPT_DAYS_BEFORE && offset <= ADOPT_DAYS_AFTER;
    const monthStartOffset = Math.round((toUtc(`${ctx.dueDay.slice(0, 7)}-01`) - due) / DAY_MS);
    const ownWindow = ctx.ownMonthStart ? offset >= Math.min(-ADOPT_DAYS_BEFORE, monthStartOffset) && offset <= ADOPT_DAYS_AFTER : strictWindow;
    if (!strictWindow && !ownWindow) return;
    const gap = Math.min(...ctx.expectedAmounts.map((e) => Math.abs(c.amount - e)));
    const close = ctx.expectedAmounts.some((e) => Math.abs(c.amount - e) <= Math.max(0.01, e * AMOUNT_TOLERANCE) + 1e-9);
    const [bandMin, bandMax] = ctx.followsLastAmount ? [VARIABLE_BAND_MIN, VARIABLE_BAND_MAX] : [AMOUNT_BAND_MIN, AMOUNT_BAND_MAX];
    const inBand = ctx.expectedAmounts.some((e) => e <= 0 || (c.amount >= e * bandMin - 1e-9 && c.amount <= e * bandMax + 1e-9));
    if (ctx.names.has(key)) {
      // On the recurrence's own account the name, the band and the (month start) window are enough; on another account the
      // amount must be close and the strict window must fit
      if (other ? !close || !strictWindow : !inBand || !ownWindow) return;
      ranked.push({ id: c.id, other, linkable, tier: 0, days: Math.abs(offset), gap, index });
      return;
    }
    if (!strictWindow || ctx.foreignNames.has(key) || !similarName(key, ctx.names)) return;
    if (!close) return;
    ranked.push({ id: c.id, other, linkable, tier: 1, days: Math.abs(offset), gap, index });
  });
  ranked.sort((a, b) => Number(!a.linkable) - Number(!b.linkable) || Number(a.other) - Number(b.other) || a.tier - b.tier || a.days - b.days || a.gap - b.gap || a.index - b.index);
  return ranked.map((r) => ({ id: r.id, differentAccount: r.other, linkable: r.linkable }));
}

/** Ids of the candidates that are the occurrence, best first (see matchAdoptable). */
export function rankAdoptable(candidates: readonly AdoptCandidate[], ctx: AdoptContext): string[] {
  return matchAdoptable(candidates, ctx).map((m) => m.id);
}
