/**
 * Status of a budget against its limit, and which budget alert is due. Amounts are compared in whole cents, so the
 * boundaries do not depend on binary floats: exactly at the limit is "reached" (all of the limit is used), above it
 * "exceeded", and from 80% on "warning". The alerts follow the same thresholds: 75% (warning), the exact limit
 * (reached) and above it (exceeded), each sent once per budget and month.
 */

import { DEFAULT_LOCALE, formatMoneyFor, formatPercentFor, type AppLocale } from '../../shared/i18n/locale.js';

export type BudgetStatus = 'ok' | 'warning' | 'reached' | 'exceeded';
export type BudgetAlertKind = 'warning' | 'reached' | 'exceeded';

/** Notification metadata of a budget alert already sent; older ones have no status, only a percentage. */
export interface SentBudgetAlert {
  status?: string;
  percentage?: number;
}

const toCents = (value: number): number => Math.round(value * 100);

export function budgetStatusOf(spent: number, limit: number): BudgetStatus {
  const limitCents = toCents(limit);
  if (limitCents <= 0) return 'ok';
  const spentCents = toCents(spent);
  if (spentCents > limitCents) return 'exceeded';
  if (spentCents === limitCents) return 'reached';
  if (spentCents * 100 >= limitCents * 80) return 'warning';
  return 'ok';
}

/** How far a budget is: 0 below 75%, 1 from 75%, 2 at the exact limit, 3 above it. The levels the alerts stand for. */
export function budgetAlertLevel(spent: number, limit: number): number {
  const limitCents = toCents(limit);
  if (limitCents <= 0) return 0;
  const spentCents = toCents(spent);
  if (spentCents > limitCents) return 3;
  if (spentCents === limitCents) return 2;
  return spentCents * 100 >= limitCents * 75 ? 1 : 0;
}

/** The level a sent alert stands for (see budgetAlertLevel), from its stored status. */
export function alertKindLevel(kind: unknown): number {
  return kind === 'exceeded' ? 3 : kind === 'reached' ? 2 : kind === 'warning' ? 1 : 0;
}

/** The status a sent alert stands for: the stored one, or for an older alert the status its percentage implies. */
function sentStatus(alert: SentBudgetAlert): BudgetAlertKind | null {
  if (alert.status === 'warning' || alert.status === 'reached' || alert.status === 'exceeded') return alert.status;
  const percentage = alert.percentage;
  if (typeof percentage !== 'number') return null;
  if (percentage > 100) return 'exceeded';
  if (percentage >= 100) return 'reached';
  if (percentage >= 75) return 'warning';
  return null;
}

/**
 * The alert due now for a budget, or null. `sent` are the alerts already sent for this budget in the month: each
 * kind is sent once, and "exceeded" still goes out after "reached" was sent.
 */
export function budgetAlertKind(spent: number, limit: number, sent: ReadonlyArray<SentBudgetAlert>): BudgetAlertKind | null {
  const limitCents = toCents(limit);
  if (limitCents <= 0) return null;
  const sentKinds = new Set(sent.map(sentStatus));
  const spentCents = toCents(spent);
  if (spentCents > limitCents) return sentKinds.has('exceeded') ? null : 'exceeded';
  if (spentCents === limitCents) return sentKinds.has('reached') || sentKinds.has('exceeded') ? null : 'reached';
  const fromSeventyFive = spentCents * 100 >= limitCents * 75;
  if (fromSeventyFive && !sentKinds.has('warning') && !sentKinds.has('reached') && !sentKinds.has('exceeded')) return 'warning';
  return null;
}

export interface BudgetAlertCopyInput {
  /** Display name of the budget, already in the language of the alert. */
  name: string;
  spending: number;
  limit: number;
  /** The budget is measured by the own share: the message says the amounts are "your share". */
  ownShare: boolean;
}

/** Title and message of a budget alert, in Portuguese unless the account reads English. */
export function budgetAlertCopy(
  kind: BudgetAlertKind,
  input: BudgetAlertCopyInput,
  locale: AppLocale = DEFAULT_LOCALE,
): { title: string; message: string } {
  const { name, spending, limit } = input;
  const en = locale === 'en-US';
  const money = (value: number) => formatMoneyFor(value, locale);
  const ownNote = input.ownShare ? (en ? ' (your share)' : ' (sua parte)') : '';
  if (kind === 'exceeded') {
    const over = money(Math.round((spending - limit) * 100) / 100);
    return en
      ? {
          title: `${name} budget exceeded!`,
          message: `You went over the ${name} budget by ${over} this month. The limit was ${money(limit)} and you spent ${money(spending)}${ownNote}.`,
        }
      : {
          title: `Orçamento ${name} excedido!`,
          message: `Você excedeu o orçamento de ${name} em ${over} este mês. O limite era ${money(limit)} e você gastou ${money(spending)}${ownNote}.`,
        };
  }
  if (kind === 'reached') {
    return en
      ? {
          title: `${name} budget reached`,
          message: `You used the whole ${name} budget this month: ${money(limit)}${ownNote}. Any further spending goes over the limit.`,
        }
      : {
          title: `Orçamento ${name} atingido`,
          message: `Você usou todo o limite do orçamento de ${name} este mês: ${money(limit)}${ownNote}. Qualquer gasto a mais passa do limite.`,
        };
  }
  const percentage = formatPercentFor(Math.round((limit > 0 ? (spending / limit) * 100 : 0) * 100) / 100, locale);
  const left = money(Math.round((limit - spending) * 100) / 100);
  return en
    ? {
        title: `${name} budget reached 75%`,
        message: `You have spent ${percentage} of the ${name} budget this month${ownNote}. ${left} left until the end of the month.`,
      }
    : {
        title: `Orçamento ${name} atingiu 75%`,
        message: `Você já gastou ${percentage} do orçamento de ${name} este mês${ownNote}. Restam ${left} para o final do mês.`,
      };
}
