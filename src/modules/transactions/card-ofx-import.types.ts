/**
 * HTTP contract of the card invoice OFX importer (phase 3 of the MaxFin importer):
 *   POST /transactions/import/card-ofx/preview  (multipart: file .ofx, accountId, options JSON optional)
 *   POST /transactions/import/card-ofx/confirm  (application/json: CardOfxConfirmRequest)
 *
 * The frontend builds against these shapes: keep them free of Prisma types and of internal helper types.
 */
import type { MaxFinCategoryMapEntry, MaxFinCategoryMapInput } from './maxfin-import.types.js';

export interface CardOfxOptionsInput {
  /** Invoice month when the one derived from the statement (DTEND and the card's due and closing days) is wrong. */
  monthOverride?: { year: number; month: number };
}

export type CardOfxKind = 'purchase' | 'refund' | 'discount' | 'payment';
export type CardOfxStatus = 'reconciled' | 'proposed' | 'payment';

export interface CardOfxLine {
  /** ofx:<FITID>:<8 hex> */
  ref: string;
  fitid: string;
  /** YYYY-MM-DD */
  date: string;
  /** > 0 */
  amount: number;
  /**
   * purchase = EXPENSE; refund and discount = INCOME; payment = INCOME. A payment line becomes a transaction only as an
   * `advance-payment` proposal (a payment made before the due date that no sheet credit already holds); the previous
   * invoice's payment is handled apart (payment).
   */
  type: 'INCOME' | 'EXPENSE';
  kind: CardOfxKind;
  memo: string;
  /** The memo without " - Parcela N/M" and " - NuPay". */
  merchant: string;
  installment: { number: number; total: number } | null;
  status: CardOfxStatus;
  /** Proposal the line belongs to. */
  group: string | null;
}

export type CardOfxProposalKind = 'enrich-exact' | 'enrich-plan' | 'enrich-sum' | 'enrich-merge' | 'enrich-neighbour' | 'enrich-group' | 'enrich-near' | 'enrich-recurrence' | 'consume-future' | 'create' | 'reversal' | 'advance-payment';

export interface CardOfxTransactionRef {
  transactionId: string;
  description: string;
  amount: number;
  type: 'INCOME' | 'EXPENSE';
  /** YYYY-MM-DD */
  date: string;
  sourceRef: string | null;
}

export interface CardOfxProposal {
  /** Deterministic id: kind + sorted refs + target transaction (the confirm recomputes and compares). */
  group: string;
  kind: CardOfxProposalKind;
  /** OFX lines covered. */
  refs: string[];
  /**
   * Whether the screen ticks it. P50 09: only the exact pairs (enrich-exact, consume-future at the same amount) come
   * ticked; everything that creates, changes an amount, merges or deletes comes unticked, to be applied one by one.
   */
  defaultSelected: boolean;
  /**
   * The reconciliation's own confidence (what `defaultSelected` was before P50 09): false for an ambiguous sum, a reversal
   * pair, new purchases in a month that has sheet rows, and every reason below. Informative only.
   */
  suggested: boolean;
  ambiguous: boolean;
  target: null | CardOfxTransactionRef;
  /**
   * enrich-merge: the other sheet rows whose amounts the target takes over (they are deleted on apply; their
   * descriptions and amounts go to the target's notes). Empty for every other kind.
   */
  absorbed: CardOfxTransactionRef[];
  /**
   * Why the proposal is not selected by default: 'ambiguous', 'no-shared-words', 'mixed-categories' (merges),
   * 'neighbour-ambiguous' (the line or the row of the adjacent month has other candidates), 'pool-too-large' (groups), 'near-amount' (a few cents apart without a strong signal), 'value-differs' (enrich-near: same day, similar name, another amount: a possible pair, never ticked), 'installment-invoice-differs' (create: the installment NN/TT dated with its purchase day belongs to another invoice than this statement's), 'installment-series-differs' (create: a stored series with the same N/M and amount began on another purchase day; counterpart = its row), 'third-party-paid' (create and advance-payment: a purchase and an advance "Pagamento recebido" of exactly the same amount, a third person's purchase paid in advance; both held back), 'near-ambiguous', 'neighbour-weak', 'neighbour-month-not-imported',
   * 'sheet-residue' (new purchases while sheet rows of the month are left without a bank line), 'sheet-credit-near' (advance-payment: a left-over sheet credit within 5 cents may be the same payment), 'changed-in-statement' (create and advance-payment: the same purchase or payment is already recorded under another ref because the statement changed its amount, date or memo; counterpart = the recorded row), 'payment-ambiguous' (advance-payment: the previous invoice's payment could not be told apart from the advances), or null.
   */
  reason: string | null;
  /** 'sheet-residue' on history, 'sheet-credit-near' on an advance payment: the card row left over that the line may be a copy of. */
  counterpart: null | CardOfxTransactionRef;
  /** How the target ends up (enrich and consume). */
  result: null | { date: string; description: string; notesAppend: string | null };
  /** create: future installments that will be generated. */
  futureInstallments: number;
  /**
   * reason 'value-differs' (kind enrich-near): the bank amount minus the amount the card holds, in reais (negative: the
   * bank charged less). The user takes the bank value (tick the group) or keeps both (`createInstead` in the confirm).
   * Null for every other proposal.
   */
  difference: number | null;
  /**
   * create of one partial credit ("Estorno de ..." smaller than its purchase): the purchase it comes from when there is
   * exactly one clear candidate (a larger purchase of the same store in the file, or a row on the card); null otherwise. The
   * confirm records the credit in that purchase's category with a note, instead of as a loose credit.
   */
  /**
   * reason 'value-differs': why "update the amount" is not offered for the target row (split with people, installment or recurrence
   * occurrence). The pair stays (create another or leave), the confirm refuses to update it (400) and the preview warns with the reason.
   */
  updateBlocked: null | { kind: 'split' | 'installment' | 'recurrence'; people: string[] };
  /** reason 'third-party-paid': the group id of the other half of the pair (purchase of a payment, payment of a purchase); else null. */
  partnerGroup: string | null;
  /** reason 'installment-invoice-differs' (create): 'YYYY-MM' of the invoice the installment belongs to by its bank day (purchase day + NN - 1 invoices). */
  expectedInvoice: string | null;
  origin: null | {
    source: 'file' | 'card';
    description: string;
    amount: number;
    /** YYYY-MM-DD */
    date: string;
    transactionId: string | null;
    ref: string | null;
    categoryName: string | null;
  };
}

export type CardOfxSheetOnly = CardOfxTransactionRef;

export interface CardOfxPayment {
  /** The "Pagamento recebido" taken as the previous invoice's payment. */
  ref: string;
  amount: number;
  date: string;
  /** Invoice it pays (the previous month), YYYY-MM. */
  invoiceMonthKey: string;
  /**
   * The recorded payment (amounts summed when there are several). sourceAccountId is null when its account can no
   * longer pay an invoice (deleted, inactive): an adjust then needs the confirm's payment.sourceAccountId.
   */
  recorded: null | { transactionId: string; amount: number; date: string; sourceAccountId: string | null };
  proposal: 'ok' | 'adjust' | 'create';
  /**
   * The previous invoice's net purchases as Cartões counts them (the card's real closing window), before any payment; null
   * when the card holds none of its purchases, so there is nothing to compare the payment with.
   */
  invoiceAmount: number | null;
  /** The payment (to be recorded: proposal create or adjust) is more than 5 cents above `invoiceAmount`. */
  exceedsInvoice: boolean;
  /** Whether the dialog should tick "register the payment": false when it is already recorded right or exceeds the invoice. */
  defaultApply: boolean;
}

/**
 * Statement closing: the OFX total against the card's transactions in the OFX period (DTSTART..DTEND) as they will
 * be once the proposals selected by default are applied. delta = uncreated + heldMatches - sheetOnlyInPeriod -
 * foreignInPeriod - advancePayments + residual. All amounts in reais, purchases positive.
 */
export interface CardOfxClosing {
  periodStart: string;
  periodEnd: string;
  /** DTEND counts as inside the period only when the OFX lists lines dated on it (otherwise it is the next statement's first day). */
  endInclusive: boolean;
  ofxTotal: number;
  recordedTotal: number;
  /** ofxTotal - recordedTotal: positive = the card holds less than the bank charged. */
  delta: number;
  components: {
    /** OFX lines (purchases and credits) dated outside the window: the card counts them in a neighbouring invoice. */
    outsideWindow: number;
    /** Lines of unselected proposals (new purchases, reversal pairs): missing from the card. */
    uncreated: number;
    /** Lines of unselected matches minus the sheet rows standing in for them. */
    heldMatches: number;
    /** Sheet rows of the month with no bank line, dated inside the period. */
    sheetOnlyInPeriod: number;
    /** Other card rows inside the period that this statement does not account for. */
    foreignInPeriod: number;
    /** Sheet credits paired with advance payment lines: in the card total, not in the OFX total. */
    advancePayments: number;
    /** What the others leave unexplained. */
    residual: number;
  };
  /** Sheet rows of the month with no bank line dated outside the period (counted in a neighbouring period). */
  sheetOnlyOutsidePeriod: number;
  /**
   * Possible pairs (reason 'value-differs': same day, similar name, another value) not ticked: the card keeps the old value
   * until the user decides. While any is pending the closing is not "explained", whatever the residual.
   */
  pendingPairs: number;
  /**
   * Part of `components.uncreated` that is a third person's purchase paid in advance (reason 'third-party-paid'), left out on
   * purpose: the difference it causes is the choice, not an unexplained rest.
   */
  leftOutOnPurpose: number;
  /** |residual| within 5 cents and no pending pair. */
  explained: boolean;
}

export interface CardOfxPreviewResponse {
  accountId: string;
  householdId: string;
  month: { year: number; month: number };
  monthKey: string;
  monthSource: 'statement' | 'override';
  period: { start: string; end: string };
  /** Purchases minus refunds and discounts (payments left out). */
  ofxTotal: number;
  /** The statement's closing balance owed (LEDGERBAL, positive = debt); null when the file has none. Echo it in the confirm. */
  ledgerBalance: number | null;
  lines: CardOfxLine[];
  proposals: CardOfxProposal[];
  sheetOnly: CardOfxSheetOnly[];
  payment: CardOfxPayment | null;
  /** The statement closing (see CardOfxClosing). */
  closing: CardOfxClosing;
  /** Merchants of the create proposals (same format as the monthly sheet's). */
  categoryMap: MaxFinCategoryMapEntry[];
  /**
   * lines: every OFX line; reconciled: lines already reconciled; proposals: proposals of every kind; create:
   * create proposals (one per purchase, i.e. per FITID); sheetOnly: sheet rows left without a line.
   */
  totals: { lines: number; reconciled: number; proposals: number; create: number; sheetOnly: number };
  warnings: string[];
  /**
   * P50 09: the statement only checks. What matches, what is missing in Prumo and what Prumo holds that the file does
   * not, with both totals. Absent on a server before P50 09.
   */
  check: CardOfxCheck;
}

/**
 * The correction a missing item offers (each one applied alone, with the user's ok, by a confirm with that one group):
 * create = record the line(s) (a purchase, a refund, a pair, an advance payment); use-bank-amount = the card row takes the
 * bank's amount (a possible pair also offers `createInstead`); same = the line is that card row; merge = the line takes
 * several card rows (or several lines one row). Null: no proposal for the line (nothing the confirm can do).
 */
export type CardOfxCheckAction = 'create' | 'use-bank-amount' | 'same' | 'merge';

export interface CardOfxCheckMatched {
  /** The proposal that records the line's ref (an exact pair); null when the line is already reconciled. */
  group: string | null;
  refs: string[];
  /** The card row that holds the line. */
  transactionId: string | null;
  /** The ref is not recorded yet: closing the check (`refsOnly`) records it, without touching the row. */
  pending: boolean;
}

export interface CardOfxCheckMissing {
  group: string | null;
  kind: CardOfxProposalKind | null;
  refs: string[];
  action: CardOfxCheckAction | null;
  /**
   * A correction outside this import: 'installments' = the card holds the purchase in cash on `transactionId` and the bank
   * charges it in `installments` (PUT /transactions/:id/installment-plan, P48 04); the line then matches the first one.
   * P50 14: `installmentAmountCents` (the bank installment) when the total is not N x it, a few cents off.
   */
  fix: null | { kind: 'installments'; transactionId: string; installments: number; installmentAmountCents?: number };
  /**
   * P50 12: on the item of a refund the confirm would create (one credit line): the purchase it probably gives back, by the
   * rule of the refund captures (P50 07, capture-refund-origin.ts: same card and store, REFUND_LOOKBACK_DAYS, room left;
   * a series counts as its installment 1 with the whole total). `origin` only with exactly one candidate; `candidates`
   * (closest first, up to 5) for the user to pick another one or none. A purchase that is a line of the same file and is not
   * recorded yet is never a candidate. Confirming with `refundOf` records the credit linked to it. Absent on any other item
   * and on a server before P50 12.
   */
  refund?: { origin: CardOfxRefundPurchase | null; candidates: CardOfxRefundPurchase[] };
}

/** P50 12: a purchase a refund item may give back (the shape of `parsed.refundOf` of a refund capture). */
export interface CardOfxRefundPurchase {
  /** The purchase (installment 1, for a series). */
  transactionId: string;
  description: string;
  /** YYYY-MM-DD of the purchase. */
  date: string;
  /** The purchase, or the whole series. */
  amountCents: number;
  categoryName: string | null;
}

export interface CardOfxCheck {
  matched: CardOfxCheckMatched[];
  /** Every line of the file is in `matched` or here, except the previous invoice's payment (its own block, `payment`). */
  missing: CardOfxCheckMissing[];
  /** Card rows in the invoice window (and sheet rows of the month) with no line in the file. Never deleted by the check. */
  extra: CardOfxTransactionRef[];
  /** The file's total (purchases minus credits), as `ofxTotal`. */
  statementTotal: number;
  /** The card's total in the invoice window as it stands now (the refs of what matches change no amount). */
  prumoTotal: number;
}

export type CardOfxConfirmLine = Pick<
  CardOfxLine,
  'ref' | 'fitid' | 'date' | 'amount' | 'type' | 'kind' | 'memo' | 'merchant' | 'installment'
>;

export interface CardOfxConfirmRequest {
  accountId: string;
  monthKey: string;
  /** The preview's lines, echoed (up to 1000). */
  lines: CardOfxConfirmLine[];
  /** The preview's `ledgerBalance`, echoed (optional: without it the previous invoice's payment is the line closest to its reference). */
  ledgerBalance?: number | null;
  /**
   * `payment.ref` of the preview, echoed. With several "Pagamento recebido" lines, when it differs from the line the confirm
   * picks, neither the payment nor the advances are applied; when absent and the confirm has no solid evidence (balance or
   * an exact reference), they are not applied either. Single-payment statements need neither.
   */
  paymentLineRef?: string | null;
  selectedGroups: string[];
  /**
   * Possible pairs (proposals with reason 'value-differs') the user chose to keep apart: the line is created as a new
   * purchase and the card's row keeps its value. Each group must exist in the recomputation, be a possible pair and not
   * also be in `selectedGroups`; it is created like a `create` proposal (category map included).
   */
  createInstead?: string[];
  /**
   * The preview's `period.end` (the statement's closing date), echoed. The confirm derives the card's invoice window from it, the same
   * one the preview used; without it the window comes from the invoice month (right for a card due after its closing day).
   */
  periodEnd?: string;
  /**
   * The preview's `period.start`, echoed. The confirm looks for rows the file no longer lists as they were (a purchase the bank re-dated) inside
   * the period; without it the period starts one month before the closing date (or before the first line), a superset of the usual one.
   */
  periodStart?: string;
  /** The preview's `monthSource`, echoed: with 'override' (a month chosen by hand) the window and the previous invoice follow the month, not the file's closing date. */
  monthSource?: 'statement' | 'override';
  /** For the create proposals. */
  categoryMap: MaxFinCategoryMapInput[];
  /**
   * sourceAccountId is required when the payment proposal is 'create', and for an 'adjust' whose
   * recorded.sourceAccountId is null; otherwise an adjust pays again from the recorded payment's account.
   */
  payment: null | { apply: boolean; sourceAccountId?: string };
  /**
   * Lines that belong to another person, by proposal. Only selected `create` and `advance-payment` groups qualify, once each.
   * A `create` group is recorded as the holder's own expense and split 100% to the person (a THEY_OWE_ME share, on every
   * installment generated); an `advance-payment` group is recorded as the credit on the card and a RECEIVED settlement with
   * the person linked to it. The person must be active and of the card's household.
   */
  otherPeople?: Array<{ group: string; personId: string }>;
  /**
   * P50 09: closing the check. Records only the refs of the lines that match (exact pairs and lines the generic importer
   * stored): no row is created, changed, merged or deleted, the payment is not applied. `selectedGroups` and
   * `createInstead` must be empty.
   */
  refsOnly?: boolean;
  /**
   * P50 12: the purchase each refund item gives back (the user's pick among `check.missing[].refund`, or the origin read).
   * Each group must be selected and be the creation of one credit line; the credit is recorded with
   * `refundOfTransactionId` (P48 01: plain purchase of the household, refunds within what is left of it, a series counting
   * as a whole). A refusal (TRANSACTION_REFUND_OVER_PURCHASE, say) comes before the first write: nothing is recorded.
   * Absent: the credit is recorded loose, as before.
   */
  refundOf?: Array<{ group: string; transactionId: string }>;
}

export interface CardOfxConfirmResponse {
  /** Sheet rows enriched (a merge counts once). */
  enriched: number;
  /** Sheet rows deleted by merges (absorbed into the row that stays). */
  absorbedRows: number;
  consumedFutures: number;
  /** Transactions created from create proposals (future installments and reversal pairs apart). */
  created: number;
  futureInstallments: number;
  /** Transactions created from reversal pairs (two per pair). */
  reversalsImported: number;
  /** Advance payments recorded as credits on the card (one per `advance-payment` proposal applied). */
  advancePayments: number;
  payment: null | { action: 'adjusted' | 'created'; transactionId: string; amount: number; date: string };
  /** Transactions (installments included) split 100% to another person (`otherPeople`). */
  sharedWithPeople: number;
  /** Advance payments recorded together with a RECEIVED settlement with the person who made them. */
  settlementsRecorded: number;
  /** Selected groups that no longer exist in the recomputation (or were applied meanwhile by another confirm). */
  skipped: number;
  createdCategories: Array<{ id: string; name: string; type: 'INCOME' | 'EXPENSE' }>;
  warnings: string[];
  /** P50 09: refs recorded on rows that match (`refsOnly`), without touching them. 0 otherwise. */
  refsRecorded: number;
}

// ---------------------------------------------------------------------------
// Review queue: card sheet rows without a bank counterpart
//   GET  /transactions/import/card-ofx/review-queue?accountId=<card>[&monthKey=YYYY-MM][&limit=200]
//   POST /transactions/import/card-ofx/review-queue/actions
// ---------------------------------------------------------------------------

export interface CardOfxReviewItem {
  transactionId: string;
  description: string;
  amount: number;
  type: 'INCOME' | 'EXPENSE';
  /** YYYY-MM-DD */
  date: string;
  sourceRef: string;
  /** Sheet month (invoice due month) the row came from. */
  monthKey: string;
  categoryName: string | null;
  /** The row has shares, a split, a settlement, a recurrence or an attachment: only "keep" is allowed. */
  blocked: boolean;
}

export interface CardOfxReviewQueue {
  accountId: string;
  items: CardOfxReviewItem[];
  /** Per month: rows still in the queue and their net amount (purchases positive). */
  months: Array<{ monthKey: string; count: number; net: number }>;
  totals: { count: number; net: number };
  /** 'queue' (default) or 'kept': rows already marked "sem comprovante", which `unkeep` puts back in the queue. */
  view: 'queue' | 'kept';
  /** The items were cut at `limit`. */
  truncated: boolean;
}

export type CardOfxReviewActionType = 'keep' | 'unkeep' | 'move' | 'delete';

export interface CardOfxReviewAction {
  transactionId: string;
  action: CardOfxReviewActionType;
  /** move: the account that receives the row (same household, active, not a credit card). */
  targetAccountId?: string;
}

export interface CardOfxReviewActionsRequest {
  accountId: string;
  actions: CardOfxReviewAction[];
}

export interface CardOfxReviewActionResult {
  transactionId: string;
  action: CardOfxReviewActionType;
  /**
   * done: applied; skipped: no longer in the queue (already handled, deleted, moved, or never was) — repeating a
   * request is harmless; blocked: move/delete refused because the row has shares, a split, a settlement, a
   * recurrence or an attachment; failed: this row hit an unexpected error (reason = its code), the others in the
   * batch were still tried — the request is partial, row by row.
   */
  status: 'done' | 'skipped' | 'blocked' | 'failed';
  reason?: string;
}

export interface CardOfxReviewActionsResponse {
  results: CardOfxReviewActionResult[];
  done: number;
  skipped: number;
  blocked: number;
  failed: number;
  /** Things to know about what was done (e.g. whether a deleted sheet row can come back with the workbook). */
  warnings: string[];
}
