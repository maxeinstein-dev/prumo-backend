// Response shapes of the people module (the HTTP contract of phase 4). Amounts are reais with 2 decimals.
import type { SettlementDirection, ShareDirection } from './balance.js';

export type { SettlementDirection, ShareDirection };

export interface PersonDto {
  id: string;
  householdId: string;
  name: string;
  aliases: string[];
  userId: string | null;
  /** true when the person is linked to the user asking ("you"): owns the salary, is never offered to split with */
  isMe: boolean;
  isActive: boolean;
}

export interface MonthFigures {
  /** YYYY-MM */
  month: string;
  /** Negative when only refunds of split purchases fall in it */
  owedToMe: number;
  iOwe: number;
  received: number;
  paid: number;
  balance: number;
}

export interface PersonBalanceDto {
  person: PersonDto;
  owedToMe: number;
  iOwe: number;
  received: number;
  paid: number;
  /** owedToMe - iOwe - received + paid ; > 0 = the person owes me */
  balance: number;
  openShares: number;
  /**
   * With `month`: the same figures counting only what falls up to that month (a card purchase in the month its invoice
   * is due). `upToMonth.balance + futureBalance = balance`.
   */
  upToMonth?: MonthFigures;
  /** With `month`: the figures of that month alone. `previousBalance + inMonth.balance + futureBalance = balance`. */
  inMonth?: MonthFigures;
  /** With `month`: what the months before it left open. */
  previousBalance?: number;
  /** With `month`: what falls after that month (installments of the next invoices, minus later settlements). */
  futureBalance?: number;
}

export interface LedgerEntryDto {
  kind: 'share' | 'settlement';
  id: string;
  date: string;
  description: string;
  direction: ShareDirection | SettlementDirection;
  amount: number;
  signed: number;
  balanceAfter: number;
  transactionId: string | null;
  transactionAmount: number | null;
  note: string | null;
  /** 'payer': the line of an expense another person paid ("Despesa paga por ela"); kept by the server. */
  source: 'manual' | 'import' | 'payer' | null;
  /** Set when the linked transaction is an installment of a purchase ("2/3"); null otherwise. */
  installmentNumber: number | null;
  totalInstallments: number | null;
  /** Settlements: the month it is about, when it was told; null = the month of its date (and always null in shares). */
  competenceMonth: string | null;
}

/** A month with something in it: `balance` is the sum of `signed` of its entries (newest first). */
export interface PersonMonthDto extends MonthFigures {
  entries: Array<Omit<LedgerEntryDto, 'balanceAfter'>>;
}

export interface LedgerPage {
  data: LedgerEntryDto[];
  pagination: { nextCursor: string | null; hasMore: boolean; total: number };
}

export interface TransactionShareDto {
  id: string;
  transactionId: string;
  personId: string;
  personName: string;
  direction: ShareDirection;
  amount: number;
  note: string | null;
  source: 'manual' | 'import' | 'payer';
}

export interface TransactionSharesResponse {
  transactionId: string;
  transactionAmount: number;
  shares: TransactionShareDto[];
  /** Transaction amount minus the shares THEY_OWE_ME */
  myPart: number;
  /** With `nextInstallments`: how many later installments of the purchase got the same split. */
  installmentsUpdated?: number;
}

export interface SharePreviewResponse {
  shares: Array<{ personId: string; amount: number }>;
  myPart: number;
}

export interface SettlementDto {
  id: string;
  personId: string;
  direction: SettlementDirection;
  amount: number;
  date: string;
  /** The month the settlement is about (YYYY-MM); null = the month of `date`. */
  competenceMonth: string | null;
  transactionId: string | null;
  /**
   * Where the entry came from (P37 L2): 'settlement' = created by the settlement itself (typed on the person screen);
   * 'bank' = it came from outside (import, Pix capture, Open Finance) or already existed and was linked later; null = no entry.
   */
  transactionOrigin: 'settlement' | 'bank' | null;
  note: string | null;
}

// ---- Organize ----

export interface ShareProposal {
  /** Deterministic: transaction + person (as written in the note) + direction */
  id: string;
  transactionId: string;
  description: string;
  date: string;
  transactionAmount: number;
  /** The note that originated it */
  note: string;
  /** id null = a person to create */
  person: { id: string | null; name: string };
  direction: ShareDirection;
  amount: number;
  percent: number | null;
  defaultSelected: boolean;
}

export interface ReviewLine {
  transactionId: string;
  description: string;
  date: string;
  transactionAmount: number;
  note: string;
  reason: string;
  suggestedPersonId: string | null;
}

export interface SettlementProposal {
  id: string;
  transactionId: string;
  description: string;
  date: string;
  amount: number;
  person: { id: string | null; name: string };
  direction: SettlementDirection;
  defaultSelected: boolean;
}

export interface OrganizePreview {
  proposals: ShareProposal[];
  review: ReviewLine[];
  settlements: SettlementProposal[];
  newPeople: Array<{ name: string; aliases: string[] }>;
  alreadyDone: number;
  warnings: string[];
}

export interface OrganizeApplyResult {
  peopleCreated: number;
  sharesCreated: number;
  settlementsCreated: number;
  skipped: number;
  warnings: string[];
}
