/**
 * Spending review (P26): suggestions of where to cut, each with what it would save. Pure (no prisma, no I/O); the
 * service reads the household and calls `buildReview`.
 *
 * The rules and their starting limits come from FinAssist (github.com/MarcosAAlbanoJunior/go-financial-assistant, MIT,
 * docs/regras-de-calculo.md "Revisão de gastos"), rewritten here:
 *
 * - INCREASE  a category at least INCREASE_MIN_CENTS and INCREASE_MIN_RATIO above its average of the up to 3 months
 *             with data before the reviewed one (a month with data but nothing in the category counts as zero);
 * - FIXED     an active expense recurrence with no end date (one with an end date is already ending), or a monthly charge the recurring detector found (detect.ts);
 * - ANT       at least ANT_MIN_COUNT purchases of up to ANT_MAX_CENTS in the same place in the month, together at least
 *             ANT_MIN_TOTAL_CENTS; saving = half of it;
 * - DUPLICATE the same amount (>= DUPLICATE_MIN_CENTS) in the same place within DUPLICATE_MAX_DAYS; one-off;
 * - NEW       a place seen for the first time, with at least NEW_MIN_HISTORY_MONTHS earlier months of data; one-off.
 *
 * What is spending follows budget-spending.ts (an expense, or a refund that cancels one; never an invoice payment),
 * except the aportes (P24): investing is not a cut. A category whose budget is measured by the own share (P19 shares)
 * is measured the same way here, so the numbers agree with the budget screen. The month of a row is its planning month
 * (reference month when set). "Same place" is the normalized description of detect.ts.
 *
 * Essential categories (P39 L2: housing, and the ones the household marks) are not a place to cut: no INCREASE, ANT or
 * NEW suggestion comes from them, and a FIXED charge of theirs stays in the list flagged `essential` ("renegotiate",
 * nothing to cancel) but does not add to the yearly total. A possible DUPLICATE still shows: a charge paid twice is a
 * mistake to fix, not a cut.
 */
import { normalizeDescription } from '../recurring-transactions/detect.js';
import { ownAmountCents } from '../people/own-share.js';

export const INCREASE_MIN_CENTS = 5000;
export const INCREASE_MIN_RATIO = 0.2;
export const INCREASE_BASELINE_MONTHS = 3;
export const ANT_MAX_CENTS = 4000;
export const ANT_MIN_COUNT = 4;
export const ANT_MIN_TOTAL_CENTS = 8000;
export const DUPLICATE_MIN_CENTS = 500;
export const DUPLICATE_MAX_DAYS = 3;
export const NEW_MIN_CENTS = 10000;
export const NEW_MIN_HISTORY_MONTHS = 2;

export type SuggestionKind = 'INCREASE' | 'FIXED' | 'ANT' | 'DUPLICATE' | 'NEW';
const KIND_ORDER: readonly SuggestionKind[] = ['INCREASE', 'FIXED', 'ANT', 'DUPLICATE', 'NEW'];

export type Frequency = 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' | 'YEARLY';
const PER_YEAR: Record<Frequency, number> = { DAILY: 365, WEEKLY: 52, BIWEEKLY: 26, MONTHLY: 12, YEARLY: 1 };

export interface ReviewRow {
  id: string;
  /** TransactionType: only EXPENSE and refunds (INCOME with isRefund) are spending. */
  type: string;
  isRefund: boolean;
  accountId: string | null;
  description: string | null;
  categoryName: string | null;
  /** |amount| in cents. */
  amountCents: number;
  /** YYYY-MM-DD */
  date: string;
  /** Planning month YYYY-MM (reference month when set, else the month of the date). */
  month: string;
  paid: boolean;
  installment: boolean;
  invoicePayment: boolean;
  /** The row has people attached (P19/P06 shares). */
  hasPeople: boolean;
  /** What other people owe on it (THEY_OWE_ME), for categories measured by the own share. */
  theirShare: { theirCents: number; amountCents: number } | null;
}

/** An active EXPENSE recurrence. */
export interface ReviewRecurrence {
  id: string;
  description: string | null;
  categoryName: string;
  amountCents: number;
  frequency: Frequency;
  accountName: string;
}

/** A monthly charge found by detectRecurring and not registered yet. */
export interface ReviewCandidate {
  key: string;
  description: string;
  categoryName: string;
  medianCents: number;
  accountName: string;
  monthsSeen: number;
  transactionIds: string[];
}

export interface ReviewInput {
  /** Reviewed month YYYY-MM. */
  month: string;
  /** Local day YYYY-MM-DD. */
  today: string;
  /** Spending rows of the reviewed month and of the months before it (the history window). */
  rows: readonly ReviewRow[];
  recurrences: readonly ReviewRecurrence[];
  candidates: readonly ReviewCandidate[];
  /** Categories whose budget in the reviewed month is measured by the own share. */
  ownShareCategories: ReadonlySet<string>;
  /** Categories that are not a place to cut: housing and the ones marked essential (system name or CUSTOM:<id>). */
  essentialCategories?: ReadonlySet<string>;
  /** Suggestions dismissed or decided ("Cancelei"), as `hiddenId(kind, key)`: they leave the list and the totals. */
  hidden?: ReadonlySet<string>;
}

export interface Suggestion {
  kind: SuggestionKind;
  /** Stable id of the suggestion inside its kind (dismissals and decisions point to kind + key). */
  key: string;
  label: string;
  categoryName: string | null;
  /** What could be saved per month and per year (recurring kinds); null for one-off kinds. */
  monthlyCents: number | null;
  yearlyCents: number | null;
  /** One-off amount (DUPLICATE, NEW); null for the recurring kinds. */
  oneOffCents: number | null;
  transactionIds: string[];
  detail: Record<string, unknown>;
  /** The category is essential: nothing to cancel here (a FIXED one is only worth renegotiating) and it is not in the yearly total. */
  essential: boolean;
}

export interface ReviewResult {
  month: string;
  /** The reviewed month is the current one: its numbers are still growing. */
  partial: boolean;
  suggestions: Suggestion[];
  /** How many suggestions of the month are hidden (dismissed or decided). */
  hiddenCount: number;
  totals: { yearlyCents: number; oneOffCents: number };
}

/** Id of a suggestion across kinds (dismissals and decisions are stored by kind and key). */
export function hiddenId(kind: string, key: string): string {
  return `${kind}|${key}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY_MS;

function isSpending(r: ReviewRow): boolean {
  if (r.invoicePayment) return false;
  return r.type === 'EXPENSE' || (r.type === 'INCOME' && r.isRefund);
}

/** A purchase: an expense, not a refund nor an invoice payment. */
const isPurchase = (r: ReviewRow): boolean => r.type === 'EXPENSE' && !r.invoicePayment;

/** Signed cents a row adds to its category, whole or own share. */
function spendingCents(r: ReviewRow, ownShare: boolean): number {
  const cents = ownShare && r.theirShare ? ownAmountCents(r.amountCents, r.theirShare.theirCents) : r.amountCents;
  return r.type === 'INCOME' ? -cents : cents;
}

/** Among the values, the most frequent; ties go to the first listed. */
function mostFrequent(values: readonly string[]): string {
  const counts = new Map<string, number>();
  let best = values[0] ?? '';
  let bestCount = 0;
  for (const v of values) {
    const c = (counts.get(v) ?? 0) + 1;
    counts.set(v, c);
    if (c > bestCount) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

function labelOf(rows: readonly ReviewRow[]): string {
  return mostFrequent(rows.map((r) => (r.description ?? '').trim()).filter(Boolean));
}

function categoryOf(rows: readonly ReviewRow[]): string | null {
  return mostFrequent(rows.map((r) => r.categoryName ?? '').filter(Boolean)) || null;
}

function groupByKey(rows: readonly ReviewRow[]): Map<string, ReviewRow[]> {
  const out = new Map<string, ReviewRow[]>();
  for (const r of rows) {
    const key = normalizeDescription(r.description);
    if (!key) continue;
    const list = out.get(key) ?? [];
    list.push(r);
    out.set(key, list);
  }
  return out;
}

/** The up to 3 months with spending before the reviewed one: the base of every category average. */
function baselineMonthsOf(input: ReviewInput, spending: readonly ReviewRow[]): string[] {
  const before = [...new Set(spending.filter((r) => r.month < input.month).map((r) => r.month))].sort();
  return before.slice(-INCREASE_BASELINE_MONTHS);
}

/**
 * Average spending of a category in the up to 3 months before the reviewed one (a month without it counts as zero),
 * measured like its budget: the same number the INCREASE suggestion shows (L4 starts the reduced budget from it).
 */
export function categoryBaseline(input: ReviewInput, category: string): { cents: number; months: string[] } {
  const spending = input.rows.filter(isSpending);
  const months = baselineMonthsOf(input, spending);
  if (months.length === 0) return { cents: 0, months: [] };
  const inBaseline = new Set(months);
  const ownShare = input.ownShareCategories.has(category);
  const total = spending
    .filter((r) => r.categoryName === category && inBaseline.has(r.month))
    .reduce((sum, r) => sum + spendingCents(r, ownShare), 0);
  return { cents: Math.round(total / months.length), months };
}

/** Lowest monthly limit of a reduced budget. */
export const REDUCTION_MIN_LIMIT_CENTS = 100;

/** Limit of the reduced budget: the average minus `percent`, in whole reais, never below R$ 1. */
export function reductionLimitCents(baselineCents: number, percent: number): number {
  const reais = Math.round((baselineCents * (1 - percent / 100)) / 100);
  return Math.max(REDUCTION_MIN_LIMIT_CENTS, reais * 100);
}

function increases(input: ReviewInput, spending: readonly ReviewRow[]): Suggestion[] {
  const baselineMonths = baselineMonthsOf(input, spending);
  if (baselineMonths.length === 0) return [];
  const inBaseline = new Set(baselineMonths);

  const current = new Map<string, { cents: number; ids: string[] }>();
  const baseline = new Map<string, number>();
  for (const r of spending) {
    const category = r.categoryName;
    if (!category) continue;
    const cents = spendingCents(r, input.ownShareCategories.has(category));
    if (r.month === input.month) {
      const c = current.get(category) ?? { cents: 0, ids: [] };
      c.cents += cents;
      c.ids.push(r.id);
      current.set(category, c);
    } else if (inBaseline.has(r.month)) {
      baseline.set(category, (baseline.get(category) ?? 0) + cents);
    }
  }

  const out: Suggestion[] = [];
  for (const [category, c] of current) {
    const avg = Math.round((baseline.get(category) ?? 0) / baselineMonths.length);
    const diff = c.cents - avg;
    if (diff < INCREASE_MIN_CENTS || c.cents < avg * (1 + INCREASE_MIN_RATIO)) continue;
    out.push({
      kind: 'INCREASE',
      key: `${category}@${input.month}`,
      label: category,
      categoryName: category,
      monthlyCents: diff,
      yearlyCents: diff * 12,
      oneOffCents: null,
      transactionIds: c.ids,
      essential: false,
      detail: { baselineCents: avg, currentCents: c.cents, baselineMonths },
    });
  }
  return out;
}

function fixed(input: ReviewInput): Suggestion[] {
  const out = new Map<string, Suggestion>();
  for (const r of input.recurrences) {
    // Each recurrence is its own charge: a second one with the same description (another account) gets its id in the key
    const base = normalizeDescription(r.description);
    const key = !base ? `rec:${r.id}` : out.has(base) ? `${base}#${r.id}` : base;
    const yearly = r.amountCents * PER_YEAR[r.frequency];
    out.set(key, {
      kind: 'FIXED',
      key,
      label: (r.description ?? '').trim() || r.categoryName,
      categoryName: r.categoryName,
      monthlyCents: Math.round(yearly / 12),
      yearlyCents: yearly,
      oneOffCents: null,
      transactionIds: [],
      essential: false,
      detail: { source: 'recurrence', recurrenceId: r.id, frequency: r.frequency, amountCents: r.amountCents, accountName: r.accountName },
    });
  }
  for (const c of input.candidates) {
    if (!c.key || out.has(c.key)) continue;
    out.set(c.key, {
      kind: 'FIXED',
      key: c.key,
      label: c.description,
      categoryName: c.categoryName,
      monthlyCents: c.medianCents,
      yearlyCents: c.medianCents * 12,
      oneOffCents: null,
      transactionIds: [...c.transactionIds],
      essential: false,
      detail: { source: 'detected', monthsSeen: c.monthsSeen, accountName: c.accountName },
    });
  }
  return [...out.values()];
}

function ants(byKey: ReadonlyMap<string, ReviewRow[]>): Suggestion[] {
  const out: Suggestion[] = [];
  for (const [key, rows] of byKey) {
    const small = rows.filter((r) => r.amountCents > 0 && r.amountCents <= ANT_MAX_CENTS);
    const total = small.reduce((sum, r) => sum + r.amountCents, 0);
    if (small.length < ANT_MIN_COUNT || total < ANT_MIN_TOTAL_CENTS) continue;
    const monthly = Math.round(total / 2);
    out.push({
      kind: 'ANT',
      key,
      label: labelOf(small),
      categoryName: categoryOf(small),
      monthlyCents: monthly,
      yearlyCents: monthly * 12,
      oneOffCents: null,
      transactionIds: small.map((r) => r.id),
      essential: false,
      detail: { count: small.length, totalCents: total },
    });
  }
  return out;
}

function duplicates(input: ReviewInput, purchases: readonly ReviewRow[], habits: ReadonlySet<string>): Suggestion[] {
  const out: Suggestion[] = [];
  const eligible = purchases.filter((r) => !r.installment && r.amountCents >= DUPLICATE_MIN_CENTS);
  for (const [key, rows] of groupByKey(eligible)) {
    if (habits.has(key)) continue;
    const byAmount = new Map<number, ReviewRow[]>();
    for (const r of rows) byAmount.set(r.amountCents, [...(byAmount.get(r.amountCents) ?? []), r]);
    for (const [amount, same] of byAmount) {
      if (same.length < 2) continue;
      const sorted = [...same].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
      let cluster: ReviewRow[] = [sorted[0]!];
      const flush = () => {
        const last = cluster[cluster.length - 1]!;
        if (cluster.length >= 2 && last.month === input.month) {
          const ids = cluster.map((r) => r.id);
          out.push({
            kind: 'DUPLICATE',
            key: [...ids].sort().join('+'),
            label: labelOf(cluster),
            categoryName: categoryOf(cluster),
            monthlyCents: null,
            yearlyCents: null,
            oneOffCents: amount * (cluster.length - 1),
            transactionIds: ids,
            essential: false,
            detail: { amountCents: amount, dates: cluster.map((r) => r.date) },
          });
        }
      };
      for (const r of sorted.slice(1)) {
        if (dayNumber(r.date) - dayNumber(cluster[cluster.length - 1]!.date) <= DUPLICATE_MAX_DAYS) cluster.push(r);
        else {
          flush();
          cluster = [r];
        }
      }
      flush();
    }
  }
  return out;
}

function newPlaces(input: ReviewInput, spending: readonly ReviewRow[], purchases: readonly ReviewRow[]): Suggestion[] {
  const earlier = spending.filter((r) => r.month < input.month);
  if (new Set(earlier.map((r) => r.month)).size < NEW_MIN_HISTORY_MONTHS) return [];
  const seen = new Set(earlier.map((r) => normalizeDescription(r.description)));
  const out: Suggestion[] = [];
  const thisMonth = purchases.filter((r) => r.month === input.month && !r.installment);
  for (const [key, rows] of groupByKey(thisMonth)) {
    if (seen.has(key)) continue;
    const total = rows.reduce((sum, r) => sum + r.amountCents, 0);
    if (total < NEW_MIN_CENTS) continue;
    out.push({
      kind: 'NEW',
      key,
      label: labelOf(rows),
      categoryName: categoryOf(rows),
      monthlyCents: null,
      yearlyCents: null,
      oneOffCents: total,
      transactionIds: rows.map((r) => r.id),
      essential: false,
      detail: { count: rows.length },
    });
  }
  return out;
}

function compare(a: Suggestion, b: Suggestion): number {
  return (
    KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
    (b.yearlyCents ?? 0) - (a.yearlyCents ?? 0) ||
    (b.oneOffCents ?? 0) - (a.oneOffCents ?? 0) ||
    (a.label < b.label ? -1 : a.label > b.label ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

export function buildReview(input: ReviewInput): ReviewResult {
  const spending = input.rows.filter(isSpending);
  const purchases = spending.filter(isPurchase);
  const monthPurchases = purchases.filter((r) => r.month === input.month);

  const antRows = monthPurchases.filter((r) => r.paid && !r.installment && !r.hasPeople);
  const antSuggestions = ants(groupByKey(antRows));
  const habits = new Set(antSuggestions.map((s) => s.key));

  const all = [
    ...increases(input, spending),
    ...fixed(input),
    ...antSuggestions,
    ...duplicates(input, purchases, habits),
    ...newPlaces(input, spending, purchases),
  ].sort(compare);
  const hidden = input.hidden ?? new Set<string>();
  const essentials = input.essentialCategories ?? new Set<string>();
  const shown = all
    .map((s): Suggestion => ({ ...s, essential: s.categoryName !== null && essentials.has(s.categoryName) }))
    .filter((s) => !s.essential || s.kind === 'FIXED' || s.kind === 'DUPLICATE');
  const suggestions = shown.filter((s) => !hidden.has(hiddenId(s.kind, s.key)));
  const cuttable = suggestions.filter((s) => !s.essential);

  return {
    month: input.month,
    partial: input.today.slice(0, 7) === input.month,
    suggestions,
    hiddenCount: shown.length - suggestions.length,
    totals: {
      yearlyCents: cuttable.reduce((sum, s) => sum + (s.yearlyCents ?? 0), 0),
      oneOffCents: suggestions.reduce((sum, s) => sum + (s.oneOffCents ?? 0), 0),
    },
  };
}
