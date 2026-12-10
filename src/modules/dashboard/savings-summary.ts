/**
 * The Economias screen of the phone (P27 L5, specs/redesign-enxuto.md section 6). Pure: no database, no clock. Money in
 * whole cents. The loader (savings-summary.loader.ts) reads the figures and hands them here.
 *
 * - Saved against the goal: the very block of the Início (buildSavingsBlock in home-summary.ts), so both screens agree.
 * - Accumulated (P36): the big number is the Início's (goals and piggy banks plus investments); the lines below (goals,
 *   investments, other assets, debt) inform; goals + investments are the two parts of it, the other lines are not.
 * - Debt to settle: everything still to pay on the credit cards, the debt of today plus the parcels to come (see
 *   getCardDebt in credit-card-commitment.ts); positive here, the screen shows it as negative. It is not the card debt
 *   of the net worth, which counts only up to today.
 * - Income: the realized income of the month (the net worth's `savings.income`) against the expected one.
 * - Confirmed economy (P26): the total the "Cancelei" decisions saved so far and the biggest confirmed ones.
 * - A block the loader could not read is null (debt, expected income, confirmed): the rest of the screen still shows.
 */
import { buildSavingsBlock, type HomeInput, type HomeSummary } from './home-summary.js';
import type { CardDebtSummary } from '../accounts/money-definitions.js';

/** Confirmed decisions listed on the screen; the rest is only counted. */
export const CONFIRMED_MAX_ITEMS = 3;

export interface DebtBlock {
  /** The card debt, parcels included (P36 "dívida do cartão"); same number as `totalCents`, the name the screen reads today. */
  cents: number;
  /** P36: the same total under the name every route uses. */
  totalCents?: number;
  /** P36: what is left to pay of the invoice of the current month, part of the total. */
  currentInvoiceCents?: number;
  /** Unpaid invoices that still hold a parcel ("Faltam N parcelas"). */
  installmentInvoices: number;
  lastMonth: string | null;
}

export interface ConfirmedDecision {
  key: string;
  label: string;
  status: string;
  realizedCents: number;
  confirmedMonths: number;
  decidedMonth: string;
}

export interface SavingsInput extends Pick<HomeInput, 'investmentsCategoryName' | 'budgets' | 'investmentsCents' | 'reservesCents' | 'goalsCents' | 'accumulatedEstimated'> {
  /** 'YYYY-MM' */
  month: string;
  /**
   * The savings goals and piggy banks of the household: what they hold now, how many are in the value (`count`) and how
   * many are left out because their money is already in Investimentos (`inInvestmentsCount`).
   */
  goals: { cents: number; count: number; inInvestmentsCount?: number };
  /** FGTS and the like: the net worth's assets that are neither investments nor reserves. */
  otherAssets: { cents: number; estimated: boolean };
  debt: DebtBlock | null;
  /** P36: the household's card debt with each card, as every route reads it; null when its read failed. */
  cardDebt?: CardDebtSummary | null;
  /** P36: "dinheiro em conta" today. */
  moneyInAccountsCents?: number;
  income: { receivedCents: number; expectedCents: number | null };
  confirmed: { realizedCents: number; decisions: readonly ConfirmedDecision[] } | null;
}

export interface SavingsSummary {
  month: string;
  savings: HomeSummary['savings'];
  accumulated: {
    /** Same number as `savings.accumulatedCents` and as the Início. */
    totalCents: number;
    goals: { cents: number; count: number; inInvestmentsCount?: number };
    investments: { cents: number; estimated: boolean };
    otherAssets: { cents: number; estimated: boolean };
    debt: DebtBlock | null;
  };
  cardDebt: CardDebtSummary | null;
  moneyInAccountsCents: number;
  income: { receivedCents: number; expectedCents: number | null };
  confirmed: {
    realizedCents: number;
    /** Every confirmed decision, `items` showing only the first CONFIRMED_MAX_ITEMS. */
    count: number;
    items: Array<{ key: string; label: string; realizedCents: number; confirmedMonths: number; decidedMonth: string }>;
  } | null;
}

export function buildSavingsSummary(input: SavingsInput): SavingsSummary {
  const savings = buildSavingsBlock(input);
  const confirmed = input.confirmed
    ? input.confirmed.decisions.filter((d) => d.status === 'CONFIRMED').sort((a, b) => b.realizedCents - a.realizedCents)
    : [];
  return {
    month: input.month,
    savings,
    accumulated: {
      totalCents: savings.accumulatedCents,
      goals: input.goals,
      investments: { cents: input.investmentsCents, estimated: input.accumulatedEstimated },
      otherAssets: input.otherAssets,
      debt: input.debt,
    },
    cardDebt: input.cardDebt ?? null,
    moneyInAccountsCents: input.moneyInAccountsCents ?? 0,
    income: input.income,
    confirmed: input.confirmed
      ? {
          realizedCents: input.confirmed.realizedCents,
          count: confirmed.length,
          items: confirmed.slice(0, CONFIRMED_MAX_ITEMS).map((d) => ({
            key: d.key,
            label: d.label,
            realizedCents: d.realizedCents,
            confirmedMonths: d.confirmedMonths,
            decidedMonth: d.decidedMonth,
          })),
        }
      : null,
  };
}
