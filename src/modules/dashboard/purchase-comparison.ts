import { addMonths } from '../../shared/utils/competence.js';
import { dueMonthOf } from '../open-finance/open-finance.installments.js';
import { addDays, buildCashFlow, type CashFlowEventInput } from './cash-flow.js';

/**
 * The same purchase paid at once or in installments: which one costs less and which one the account can pay. Pure: no
 * database, no clock. Money in whole cents, reais only in the answer.
 *
 * - Cost: every installment is worth what has to be kept today to pay it on its due day, with the net yield of the money
 *   (`netFactor`). In installments = down payment + those values - the cashback (received with the first installment).
 *   It is compared with the price at once, which leaves today. The interest hidden in the installments is never asked:
 *   it is the monthly rate that makes them worth the price at once.
 * - Money: the free balance of the cash flow, day by day up to the last installment (at most 12 months), must not go below
 *   zero. The whole amount leaves the account, also when the purchase is split with someone. The cash flow only knows what
 *   is registered, so the usual everyday spending (`everydayMonthlyCents`) leaves it too, a little each day from tomorrow.
 */

/** How far ahead the account is looked at; the same limit as the month forecast. */
export const MAX_CHECK_MONTHS = 12;
/** Below this difference the two ways cost the same: 0.5% of the price at once, at least R$ 1. */
const TIE_SHARE = 0.005;
const TIE_MIN_CENTS = 100;
const DAY_MS = 86_400_000;
const MONTH_DAYS = 365 / 12;

const reais = (cents: number): number => cents / 100;
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** The day of a 'YYYY-MM' month; its last day when the month is shorter. */
function dayInMonth(month: string, day: number): string {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return `${month}-${String(Math.min(day, last)).padStart(2, '0')}`;
}

/**
 * When each installment is paid. `firstMonth` is the month of the invoice (by its closing) on a card, so it is paid on the
 * due day of that invoice; without a card, the same day of the month as today. Never before today.
 */
export function installmentDueDates(input: { firstMonth: string; count: number; today: string; card: { closingDay: number | null; dueDay: number | null } | null }): string[] {
  const { firstMonth, count, today, card } = input;
  return Array.from({ length: count }, (_, i) => {
    const month = addMonths(firstMonth, i);
    const date = card?.dueDay ? dayInMonth(dueMonthOf(month, card), card.dueDay) : dayInMonth(month, Number(today.slice(8, 10)));
    return date < today ? today : date;
  });
}

export interface ComparisonInput {
  /** 'YYYY-MM-DD' */
  today: string;
  cashCents: number;
  /** Paid today when buying in installments. */
  downPaymentCents: number;
  installments: ReadonlyArray<{ date: string; cents: number }>;
  /** Percent of the installments given back. */
  cashbackPercent: number;
  ownSharePercent: number;
  /** What 1 real kept today is worth, net of tax, after `days` (1 or more); null when the yield is not known. */
  netFactor: ((days: number) => number) | null;
  /** The free balance and the known events up to the end of the check; null when there is no account to look at. */
  account: { startingBalanceCents: number; events: readonly CashFlowEventInput[] } | null;
  /** The usual spending of a month that the events do not hold (groceries, meals); 0 when there is no average. */
  everydayMonthlyCents: number;
}

export type PaymentChoice = 'CASH' | 'INSTALLMENTS';

/** Whether the account can pay it; every field null when there is no account to look at. */
export interface PaymentFit {
  fits: boolean | null;
  /** What is missing on the worst day, in reais; 0 when it fits. */
  shortfall: number | null;
  /** First day the account goes below zero; null when it fits. */
  negativeOn: string | null;
}

export interface PurchaseComparison {
  recommended: PaymentChoice | 'EITHER' | 'NONE';
  /** COST: the cheapest one, and it fits. MONEY: what fits decided (or nothing fits). TIE: they cost the same. */
  reason: 'COST' | 'MONEY' | 'TIE';
  cheaper: PaymentChoice | 'TIE';
  /** The difference between the two, in money of today, in reais; never negative. */
  savings: number;
  /** My part of `savings` when the purchase is split. */
  ownSavings: number;
  cash: { price: number } & PaymentFit;
  installments: {
    /** Down payment + installments, as the shop says it. */
    total: number;
    downPayment: number;
    cashback: number;
    /** How much more than the price at once it costs, cashback taken off, before the yield; negative when it costs less. */
    extraCost: number;
    /** What `total` costs in money of today, with the yield and the cashback taken off. */
    todayValue: number;
    /** How much the yield of the money kept takes off the total. */
    yieldGain: number;
    firstDueDate: string;
    /** The interest hidden in the installments, percent a month; null when they add up to no more than the price at once. */
    monthlyInterestPct: number | null;
  } & PaymentFit;
  /** The account is already below zero on this day without the purchase; null when it never is. */
  negativeWithoutPurchaseOn: string | null;
  /** Last day the account was looked at. */
  checkedUntil: string;
}

/** The last day of the check: the last installment, at most 12 months from today. */
export function checkEnd(today: string, lastDueDate: string): string {
  const limit = dayInMonth(addMonths(today.slice(0, 7), MAX_CHECK_MONTHS), Number(today.slice(8, 10)));
  return lastDueDate < limit ? lastDueDate : limit;
}

/** The monthly rate that makes the installments worth `financedCents` today, in percent; null when there is none. */
function monthlyInterestPct(financedCents: number, installments: ReadonlyArray<{ days: number; cents: number }>): number | null {
  if (financedCents <= 0) return null;
  const worth = (rate: number) => installments.reduce((sum, p) => sum + p.cents / (1 + rate) ** (p.days / MONTH_DAYS), 0);
  let low = 0;
  let high = 10; // 1000% a month
  if (worth(low) <= financedCents || worth(high) > financedCents) return null;
  for (let i = 0; i < 60; i += 1) {
    const mid = (low + high) / 2;
    if (worth(mid) > financedCents) low = mid;
    else high = mid;
  }
  return Math.round(high * 10_000) / 100;
}

/** The usual spending of a month as one payment a day after today, adding up to the cent. */
function everydayPayments(today: string, days: number, monthlyCents: number): Array<{ date: string; cents: number }> {
  const until = (day: number): number => Math.round((monthlyCents * day) / MONTH_DAYS);
  return Array.from({ length: days }, (_, i) => ({ date: addDays(today, i + 1), cents: until(i + 1) - until(i) }));
}

export function comparePurchase(input: ComparisonInput): PurchaseComparison {
  const { today, cashCents, downPaymentCents, netFactor } = input;
  const parts = input.installments.map((p) => ({ ...p, days: daysBetween(today, p.date) }));
  const first = parts[0]!;
  const todayWorth = (cents: number, days: number): number => (netFactor && days > 0 ? cents / netFactor(days) : cents);

  const financed = parts.reduce((sum, p) => sum + p.cents, 0);
  const cashback = Math.round((financed * input.cashbackPercent) / 100);
  const total = downPaymentCents + financed;
  const gross = Math.round(downPaymentCents + parts.reduce((sum, p) => sum + todayWorth(p.cents, p.days), 0));
  const todayValue = gross - Math.round(todayWorth(cashback, first.days));

  const difference = todayValue - cashCents;
  const tie = Math.abs(difference) <= Math.max(TIE_MIN_CENTS, Math.round(cashCents * TIE_SHARE));
  const cheaper: PurchaseComparison['cheaper'] = tie ? 'TIE' : difference > 0 ? 'CASH' : 'INSTALLMENTS';

  const checkedUntil = checkEnd(today, parts.at(-1)!.date);
  const { account } = input;
  const checkedDays = daysBetween(today, checkedUntil);
  const everyday = everydayPayments(today, checkedDays, input.everydayMonthlyCents);
  const flowWith = (payments: ReadonlyArray<{ date: string; cents: number }>) =>
    buildCashFlow({
      startingBalanceCents: account!.startingBalanceCents,
      today,
      days: checkedDays,
      events: [
        ...account!.events,
        ...[...everyday, ...payments].filter((p) => p.cents > 0).map((p, i): CashFlowEventInput => ({ date: p.date, description: '', amountCents: -p.cents, source: 'pending', certainty: 'confirmed', sourceId: `purchase-${i}`, accountId: '' })),
      ],
    }).summary;
  const fitOf = (payments: ReadonlyArray<{ date: string; cents: number }>): PaymentFit => {
    if (!account) return { fits: null, shortfall: null, negativeOn: null };
    const { lowestBalance, firstNegativeDate } = flowWith(payments);
    return { fits: firstNegativeDate === null, shortfall: Math.max(0, -lowestBalance.amount), negativeOn: firstNegativeDate };
  };
  const cash = fitOf([{ date: today, cents: cashCents }]);
  const installments = fitOf([{ date: today, cents: downPaymentCents }, ...parts]);

  const canCash = cash.fits !== false;
  const canInstallments = installments.fits !== false;
  let recommended: PurchaseComparison['recommended'];
  let reason: PurchaseComparison['reason'] = 'MONEY';
  if (!canCash && !canInstallments) recommended = 'NONE';
  else if (canCash && canInstallments) {
    recommended = cheaper === 'TIE' ? 'EITHER' : cheaper;
    reason = cheaper === 'TIE' ? 'TIE' : 'COST';
  } else {
    recommended = canCash ? 'CASH' : 'INSTALLMENTS';
    if (recommended === cheaper) reason = 'COST';
  }

  const savings = Math.abs(difference);
  return {
    recommended,
    reason,
    cheaper,
    savings: reais(savings),
    ownSavings: reais(Math.round((savings * input.ownSharePercent) / 100)),
    cash: { price: reais(cashCents), ...cash },
    installments: {
      total: reais(total),
      downPayment: reais(downPaymentCents),
      cashback: reais(cashback),
      extraCost: reais(total - cashback - cashCents),
      todayValue: reais(todayValue),
      yieldGain: reais(total - cashback - todayValue),
      firstDueDate: first.date,
      monthlyInterestPct: total > cashCents ? monthlyInterestPct(cashCents - downPaymentCents, parts) : null,
      ...installments,
    },
    negativeWithoutPurchaseOn: account ? flowWith([]).firstNegativeDate : null,
    checkedUntil,
  };
}
