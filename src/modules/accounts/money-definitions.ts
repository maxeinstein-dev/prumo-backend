/**
 * P36 L1: the one definition of each money number the screens show. Pure: no database, no clock. Money in whole cents.
 * Every route that shows one of these reads it from here (through money-definitions.loader.ts), so two screens never
 * add the same thing in two ways.
 *
 * - "Dinheiro em conta": the balance of the checking accounts, wallets and savings accounts. An investment account is
 *   not money in the account (it is in Economias and in the Patrimônio) and a card is not an account to spend from.
 * - "Dívida do cartão": everything still to pay on the credit cards, parcels to come included (`getCardDebt`, built on
 *   the P30 invoice amounts: previousOpenAmount + remainingToPay of each unpaid invoice). The invoice to pay now is
 *   shown apart (`currentInvoiceCents`, per card in `cards[]` with its month and due date), never as the debt.
 * - "Acumulado": the savings goals and piggy banks plus the investments (the value of the portfolio, P29). A goal worth
 *   its investment positions, or linked to an investment account, is not added: its value is already in the investments.
 */
import type { CardDebt } from '../transactions/credit-card-commitment.js';

/** The account types that hold money to spend: checking, savings and cash (wallet). */
export const CASH_ACCOUNT_TYPES = ['CHECKING', 'SAVINGS', 'CASH'] as const;

export const isCashAccountType = (type: string): boolean => (CASH_ACCOUNT_TYPES as readonly string[]).includes(type);

export interface BalanceAccount {
  type: string;
  currency?: string;
  balanceCents: number;
}

/** "Dinheiro em conta": the balances of the cash accounts, in cents. Investments and cards are left out. */
export function moneyInAccountsCents(accounts: ReadonlyArray<Pick<BalanceAccount, 'type' | 'balanceCents'>>): number {
  return accounts.reduce((sum, a) => (isCashAccountType(a.type) ? sum + a.balanceCents : sum), 0);
}

/** "Dinheiro em conta" by currency, in cents. */
export function moneyInAccountsByCurrency(accounts: ReadonlyArray<BalanceAccount>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of accounts) {
    if (!isCashAccountType(a.type)) continue;
    const currency = a.currency ?? 'BRL';
    out[currency] = (out[currency] ?? 0) + a.balanceCents;
  }
  return out;
}

/** The "dívida do cartão" of the household, in cents: the total, the invoice of the month apart, and each card. */
export interface CardDebtSummary {
  /** Everything still to pay on every card, parcels included. */
  totalCents: number;
  /**
   * "A pagar este mês": the sum, over the cards, of what is left to pay of the invoice each card has to pay now (the
   * oldest closed invoice not paid yet, else the open one; see CardDebt). Part of `totalCents`. Each card has its own
   * month and due date in `cards[]`, so the month of this sum is not one month.
   */
  currentInvoiceCents: number;
  /** The whole statement of those invoices, before any payment (sum over the cards). */
  currentInvoiceAmountCents: number;
  /** What the cards still owe from invoices before the one of the current calendar month (part of `totalCents`). */
  previousOpenCents: number;
  /** Unpaid invoices that still hold a parcel. */
  installmentInvoices: number;
  /** Last unpaid invoice month with a parcel, 'YYYY-MM'; null when none. */
  lastMonth: string | null;
  cards: Array<{
    accountId: string;
    name: string;
    totalCents: number;
    /** What is left to pay of the invoice this card has to pay now. */
    currentInvoiceCents: number;
    /** Month of that invoice, 'YYYY-MM'; null when the card could not be read. */
    currentInvoiceMonth: string | null;
    /** Its due date, 'YYYY-MM-DD'; null when the card has no due day. */
    dueDate: string | null;
    /** 'closed' (waiting for payment) or 'open'; null when unknown. */
    state: 'open' | 'closed' | 'paid' | null;
  }>;
}

export function buildCardDebtSummary(cards: ReadonlyArray<{ accountId: string; name: string; debt: CardDebt }>): CardDebtSummary {
  let lastMonth: string | null = null;
  for (const { debt } of cards) if (debt.lastMonth !== null && (lastMonth === null || debt.lastMonth > lastMonth)) lastMonth = debt.lastMonth;
  const sum = (pick: (d: CardDebt) => number) => cards.reduce((total, c) => total + pick(c.debt), 0);
  return {
    totalCents: sum((d) => d.cents),
    currentInvoiceCents: sum((d) => d.currentInvoiceCents ?? 0),
    currentInvoiceAmountCents: sum((d) => d.currentInvoiceAmountCents ?? 0),
    previousOpenCents: sum((d) => d.previousOpenCents ?? 0),
    installmentInvoices: sum((d) => d.installmentInvoices),
    lastMonth,
    cards: cards.map((c) => ({
      accountId: c.accountId,
      name: c.name,
      totalCents: c.debt.cents,
      currentInvoiceCents: c.debt.currentInvoiceCents ?? 0,
      currentInvoiceMonth: c.debt.currentInvoiceMonth ?? null,
      dueDate: c.debt.currentInvoiceDueDate ?? null,
      state: c.debt.currentInvoiceState ?? null,
    })),
  };
}

/**
 * What the savings goals and piggy banks hold, in cents. Nothing is counted twice:
 * - a goal worth its open investment positions holds nothing of its own (its value is in the positions);
 * - a goal linked to an investment account is left out: the whole account already enters the investments.
 * A goal linked to a checking, savings or cash account stays in the accumulated AND its account balance stays in
 * "dinheiro em conta": the goal is a part of that balance set aside, and the two numbers answer two questions (how
 * much do I have to spend vs how much have I put aside), so they are not meant to be added (decision 3 of the P36).
 */
export function goalInInvestments(
  goal: { id: string; accountId?: string | null },
  withPositions: ReadonlySet<string>,
  investmentAccountIds: ReadonlySet<string> = new Set(),
): boolean {
  return withPositions.has(goal.id) || (goal.accountId != null && investmentAccountIds.has(goal.accountId));
}

export function goalsHeldCents(
  goals: ReadonlyArray<{ id: string; currentCents: number; accountId?: string | null }>,
  withPositions: ReadonlySet<string>,
  investmentAccountIds: ReadonlySet<string> = new Set(),
): number {
  return goals.reduce((sum, g) => (goalInInvestments(g, withPositions, investmentAccountIds) ? sum : sum + g.currentCents), 0);
}

/** "Acumulado": the goals and piggy banks plus the investments (and the reserves kept outside the accounts, none today). */
export function accumulatedCents(parts: { goalsCents?: number; investmentsCents: number; reservesCents?: number }): number {
  return (parts.goalsCents ?? 0) + parts.investmentsCents + (parts.reservesCents ?? 0);
}
