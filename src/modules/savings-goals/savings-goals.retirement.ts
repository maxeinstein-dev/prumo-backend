/**
 * The contribution a retirement goal needs (specs/tickets/aposentadoria-aporte-necessario). Pure: no database, no clock.
 *
 * The user says the monthly income they want, in the money of the month they typed it, a date and a real rate a year (a
 * premise of theirs). Everything is in the money of today: the income follows the IPCA and the rate is above inflation, so
 * the contribution shown also rises with inflation. A projection, never a promise nor a recommendation.
 */

const MONTHS = 12;
const monthIndex = (month: string): number => Number(month.slice(0, 4)) * MONTHS + Number(month.slice(5, 7)) - 1;

/** Calendar months from `month` ('YYYY-MM') to the month of `date` ('YYYY-MM-DD'); 0 when it is this month or past. */
export function monthsUntil(month: string, date: string): number {
  return Math.max(0, monthIndex(date) - monthIndex(month));
}

/** What has to be kept for the income to come from the real yield alone. */
export function retirementTargetCents(incomeCents: number, realRatePct: number): number {
  return Math.round((incomeCents * MONTHS * 100) / realRatePct);
}

const growthOf = (realRatePct: number, months: number): { monthly: number; growth: number } => ({
  monthly: (1 + realRatePct / 100) ** (1 / MONTHS) - 1,
  growth: (1 + realRatePct / 100) ** (months / MONTHS),
});

export interface RetirementNumbers {
  targetCents: number;
  /** A month, in the money of today; 0 when nothing more is needed, null when the date passed without reaching it. */
  requiredCents: number | null;
  /** reached: already kept; on_track: what is kept gets there alone; contribute: needs the contribution; past_due: no month left. */
  status: 'reached' | 'on_track' | 'contribute' | 'past_due';
}

export function retirementNumbers(p: { incomeCents: number; realRatePct: number; months: number; balanceCents: number }): RetirementNumbers {
  const targetCents = retirementTargetCents(p.incomeCents, p.realRatePct);
  if (p.balanceCents >= targetCents) return { targetCents, requiredCents: 0, status: 'reached' };
  if (p.months <= 0) return { targetCents, requiredCents: null, status: 'past_due' };
  const { monthly, growth } = growthOf(p.realRatePct, p.months);
  const requiredCents = Math.round(((targetCents - p.balanceCents * growth) * monthly) / (growth - 1));
  return requiredCents <= 0 ? { targetCents, requiredCents: 0, status: 'on_track' } : { targetCents, requiredCents, status: 'contribute' };
}

/** The income at the date when `contributionCents` a month goes on. More money out than in counts as nothing kept. */
export function incomeAtPaceCents(p: { balanceCents: number; contributionCents: number; realRatePct: number; months: number }): number {
  const { monthly, growth } = growthOf(p.realRatePct, p.months);
  const kept = p.balanceCents * growth + (Math.max(0, p.contributionCents) * (growth - 1)) / monthly;
  return Math.round((kept * p.realRatePct) / 100 / MONTHS);
}

/**
 * The income typed in `sinceMonth`, in the money of `month`: corrected by the IPCA of the months after it was typed and
 * before `month` (the ones already published; the newest comes out with some days of delay and enters then).
 */
export function correctedIncomeCents(incomeCents: number, sinceMonth: string, ipca: ReadonlyArray<{ month: string; pct: number }>, month: string): number {
  const factor = ipca.filter((r) => r.month > sinceMonth && r.month < month).reduce((f, r) => f * (1 + r.pct / 100), 1);
  return Math.round(incomeCents * factor);
}

export interface RetirementChange {
  direction: 'up' | 'down' | 'same';
  byCents: number;
  /** assets: the value of the assets (or the inflation) moved it against what was kept. */
  reason: 'nothing_kept' | 'taken_out' | 'kept' | 'kept_less' | 'assets' | null;
}

/** Why the contribution changed since the start of the month before, given what was kept since then. */
export function changeSince(p: { nowCents: number; beforeCents: number; contributedCents: number }): RetirementChange {
  const diff = p.nowCents - p.beforeCents;
  if (diff === 0) return { direction: 'same', byCents: 0, reason: null };
  if (diff < 0) return { direction: 'down', byCents: -diff, reason: p.contributedCents > 0 ? 'kept' : 'assets' };
  const reason = p.contributedCents < 0 ? 'taken_out' : p.contributedCents === 0 ? 'nothing_kept' : p.contributedCents < p.beforeCents ? 'kept_less' : 'assets';
  return { direction: 'up', byCents: diff, reason };
}

export interface PriorityGoal {
  id: string;
  name: string;
  kind: string;
  /** 'YYYY-MM-DD' */
  targetDate: string | null;
  reached: boolean;
}

/**
 * The goal to complete before the retirement (rule of the user, 30/12/2026): the emergency reserve while it is not
 * complete, dated or not; then the goals not reached and due before it, the soonest first. Any other goal without a date
 * never comes first; a provision is a bill, not a goal.
 */
export function priorityBefore(retirement: { id: string; targetDate: string }, goals: readonly PriorityGoal[]): PriorityGoal | null {
  const emergency = goals.find((g) => g.kind === 'EMERGENCY' && !g.reached);
  if (emergency) return emergency;
  return goals
    .filter((g) => g.id !== retirement.id && g.kind === 'RESERVE' && !g.reached && g.targetDate !== null && g.targetDate < retirement.targetDate)
    .reduce<PriorityGoal | null>((first, g) => (!first || g.targetDate! < first.targetDate! ? g : first), null);
}
