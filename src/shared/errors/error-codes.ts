/**
 * P49: the catalog of every error code the server sends. The app translates by code (never by the English `message`), so a
 * refusal must carry a code of this list. Each code has one HTTP status; `params` names the values the app interpolates
 * (`error.params`). A published code is never renamed nor reused for another reason.
 *
 * The copy the frontend reads is `error-codes.json` at the repository root, generated from here (`npm run errors:catalog`);
 * `error-codes.guard.test.ts` fails when it is out of date.
 */
type CatalogEntry = { readonly status: number; readonly params?: readonly string[] };

export const ERROR_CODES = {
  // Generic codes. BAD_REQUEST: invalid JSON and Fastify's own 4xx (error-handler.ts); CONFLICT: a unique violation (P2002)
  BAD_REQUEST: { status: 400 },
  VALIDATION_ERROR: { status: 400 },
  UNAUTHORIZED: { status: 401 },
  INVALID_TOKEN: { status: 401 },
  EMAIL_NOT_VERIFIED: { status: 401 },
  FORBIDDEN: { status: 403 },
  INSUFFICIENT_ROLE: { status: 403 },
  NOT_FOUND: { status: 404 },
  CONFLICT: { status: 409 },
  PAYLOAD_TOO_LARGE: { status: 413 },
  UNSUPPORTED_MEDIA_TYPE: { status: 415 },
  RATE_LIMIT_EXCEEDED: { status: 429 },
  TOO_MANY_REQUESTS: { status: 429 },
  INTERNAL_ERROR: { status: 500 },
  // A NUL character (U+0000) in a text of the body: PostgreSQL cannot store it (shared/utils/no-nul.ts)
  TEXT_HAS_NUL: { status: 400 },

  // Not found, by resource (see NOT_FOUND_RESOURCES)
  ACCOUNT_NOT_FOUND: { status: 404 },
  TRANSACTION_NOT_FOUND: { status: 404 },
  RECURRING_NOT_FOUND: { status: 404 },
  SAVINGS_GOAL_NOT_FOUND: { status: 404 },
  PERSON_NOT_FOUND: { status: 404 },
  USER_NOT_FOUND: { status: 404 },
  EMPLOYMENT_NOT_FOUND: { status: 404 },
  CATEGORY_NOT_FOUND: { status: 404 },
  CATEGORY_GROUP_NOT_FOUND: { status: 404 },
  POSITION_NOT_FOUND: { status: 404 },
  HOUSEHOLD_NOT_FOUND: { status: 404 },
  CAPTURE_NOT_FOUND: { status: 404 },
  BUDGET_NOT_FOUND: { status: 404 },
  MEMBER_NOT_FOUND: { status: 404 },
  INVITE_NOT_FOUND: { status: 404 },
  SETTLEMENT_NOT_FOUND: { status: 404 },

  // People and categories (classes of app-error.ts)
  PERSON_IS_SELF: { status: 400 },
  CATEGORY_IN_USE: { status: 400 },
  CATEGORY_MERGE_SELF: { status: 400 },
  CATEGORY_MERGE_TYPE_MISMATCH: { status: 400 },
  CATEGORY_MERGE_TARGET_INVALID: { status: 400 },
  CATEGORY_MERGE_BUDGET_UNRESOLVABLE: { status: 400 },
  CATEGORY_MERGE_SHARE_OVER_LIMIT: { status: 400 },
  CATEGORY_NAME_TAKEN: { status: 409 },

  // Captures confirmed from the phone notice (CaptureNotQuickError)
  CAPTURE_INCOMPLETE: { status: 409 },
  CAPTURE_OWN_TRANSFER: { status: 409 },
  CAPTURE_INVESTMENT: { status: 409 },
  CAPTURE_OVER_LIMIT: { status: 409 },
  CAPTURE_BILL_PAYMENT: { status: 409 },

  // Payroll (SimilarSalaryRecurrenceError): the candidate in params (P49 ticket 16), and in `details` as before for an old app
  SIMILAR_SALARY_RECURRENCE: { status: 409, params: ['id', 'description', 'amount'] },

  // Recurrences: the occurrence a launch from the cash flow names (P48 07, POST /transactions with occurrenceOf)
  RECURRING_OCCURRENCE_MOVED: { status: 409 },
  RECURRING_OCCURRENCE_HELD: { status: 409 },
  // The event of an employment a launch from the cash flow covers (P48 08, POST /transactions with payrollEvent)
  PAYROLL_EVENT_COVERED: { status: 409 },
  PAYROLL_EVENT_UNKNOWN: { status: 400 },
  // "Já recebi" (P48 09, PATCH /transactions/:id with payrollEvent): only a plain income (no refund, no recurrence) covers an event
  PAYROLL_EVENT_NOT_PLAIN_INCOME: { status: 400 },

  // Who paid an expense (P44): choosing the person, going back to "I paid", the baixa, the payer of a recurrence (P49 03)
  PAYER_FROM_BANK: { status: 409 },
  PAYER_LINKED_TO_SETTLEMENT: { status: 409 },
  PAYER_HAS_SPLIT: { status: 409 },
  PAYER_SPLIT_NOT_ALLOWED: { status: 400 },
  PAYER_ONLY_EXPENSE: { status: 400 },
  PAYER_NO_ACCOUNT: { status: 400 },
  PAYER_INSTALLMENT: { status: 400 },
  PAYER_REFUND: { status: 400 },
  PAYER_INVOICE_PAYMENT: { status: 400 },
  PAYER_CARD_PURCHASE: { status: 400 },
  PAYER_BACK_TO_CARD: { status: 400 },
  PAYER_ACCOUNT_REQUIRED: { status: 400 },
  PAYER_ALREADY_SELF: { status: 400 },
  PAYER_PERSON_INACTIVE: { status: 400, params: ['name'] },
  PAYER_SETTLE_ON_CARD: { status: 400 },
  PAYER_NOTHING_TO_SETTLE: { status: 400 },
  RECURRING_PAYER_ONLY_EXPENSE: { status: 400 },
  RECURRING_PAYER_WITH_DEFAULT_SPLIT: { status: 400 },
  RECURRING_PAYER_ON_CARD: { status: 400 },

  // Creating, editing and deleting a transaction: refund, reference month, installments, transfers, splits (P49 04)
  HOUSEHOLD_REQUIRED: { status: 400 },
  TRANSACTION_REFUND_ONLY_INCOME: { status: 400 },
  // A refund linked to its purchase (P48 01, refund-link.ts): only a refund carries the link, the target is a plain
  // purchase of the household, and the refunds add up to at most the purchase (`remaining`, in reais, is what is left)
  TRANSACTION_REFUND_LINK_NOT_REFUND: { status: 400 },
  TRANSACTION_REFUND_TARGET_NOT_FOUND: { status: 400 },
  TRANSACTION_REFUND_TARGET_NOT_PURCHASE: { status: 400 },
  TRANSACTION_REFUND_OVER_PURCHASE: { status: 400, params: ['remaining'] },
  // The life of a purchase with linked refunds (P48 02): its amount cannot go below what was refunded (`minimum`, in
  // reais), it cannot become something else, and deleting it says what to do with the refunds (`count` of them)
  TRANSACTION_PURCHASE_BELOW_REFUNDED: { status: 400, params: ['minimum'] },
  TRANSACTION_REFUNDED_PURCHASE_TYPE: { status: 400 },
  TRANSACTION_PURCHASE_HAS_REFUNDS: { status: 409, params: ['count'] },
  TRANSACTION_COMPETENCE_TYPE: { status: 400 },
  TRANSACTION_COMPETENCE_OUT_OF_RANGE: { status: 400, params: ['months'] },
  TRANSACTION_TYPE_CHANGE_NOT_ALLOWED: { status: 400 },
  // Money moved to or from a savings: its amount and account are the bank's (delete it and confirm the draft again)
  TRANSACTION_SAVINGS_MOVE_LOCKED: { status: 400 },
  TRANSACTION_BATCH_UNKNOWN_ACCOUNT: { status: 400 },
  TRANSACTION_NOT_SPLIT: { status: 400 },
  TRANSACTION_BUSY: { status: 409 },
  TRANSACTION_CHANGED_ELSEWHERE: { status: 409 },
  CATEGORY_UNAVAILABLE: { status: 400 },
  INVOICE_PAYMENT_BY_PAY_ROUTE: { status: 400 },
  INSTALLMENT_AMOUNT_TOO_SMALL: { status: 400 },
  INSTALLMENT_ONLY_CARD: { status: 400 },
  // A card purchase in cash that becomes installments (P48 04, installment-replan.service.ts): only a plain purchase in
  // cash, a split that follows the amount, and no paid invoice that would change (`month` is the first of them, `count`
  // how many: ticket 06 asks instead of refusing). ALREADY_INSTALLMENTS is no longer sent since ticket 05 (kept for the
  // texts of older screens)
  INSTALLMENT_PLAN_NOT_PURCHASE: { status: 409 },
  INSTALLMENT_PLAN_ALREADY_INSTALLMENTS: { status: 409 },
  INSTALLMENT_PLAN_SPLIT_NOT_PROPORTIONAL: { status: 409 },
  // P48 06: month/before/after/difference of the first paid invoice, and the whole list (paidInvoices) for the screen
  INSTALLMENT_PLAN_PAID_INVOICE: { status: 409, params: ['month', 'count', 'before', 'after', 'difference', 'paidInvoices'] },
  INSTALLMENT_PLAN_REF_TAKEN: { status: 409 },
  // P50 14: the installments as the bank charges them change the total by more than 5 cents per installment (`limit`):
  // before/after/difference of the total, in reais; the screen asks and sends acknowledgeTotalChange
  INSTALLMENT_PLAN_TOTAL_CHANGE: { status: 409, params: ['before', 'after', 'difference', 'limit'] },
  // P48 05: a purchase already in installments that cannot be replanned (installment-replan.ts, seriesProblem)
  INSTALLMENT_PLAN_SERIES_INCOMPLETE: { status: 409, params: ['missing', 'total'] },
  INSTALLMENT_PLAN_SERIES_MIXED: { status: 409, params: ['number'] },
  INSTALLMENT_PLAN_INSTALLMENT_BANK_LINE: { status: 409, params: ['number', 'total'] },
  INSTALLMENT_PLAN_INSTALLMENT_CAPTURE: { status: 409, params: ['number', 'total'] },
  INSTALLMENT_PLAN_INSTALLMENT_SETTLEMENT: { status: 409, params: ['number', 'total'] },
  TRANSFER_SAME_ACCOUNT: { status: 400 },
  TRANSFER_CURRENCY_MISMATCH: { status: 400 },
  TRANSFER_INCOME_CATEGORY: { status: 400 },
  SPLIT_USER_NOT_MEMBER: { status: 400, params: ['userId'] },
  SPLIT_USER_ROLE: { status: 400, params: ['userId'] },
  SPLIT_USER_NO_HOUSEHOLD: { status: 400, params: ['userId'] },
  SPLIT_USER_NO_SHARED_ACCOUNT: { status: 400, params: ['userId'] },
  SPLIT_NOT_YOURS: { status: 403 },
  ACCOUNT_USE_NOT_ALLOWED: { status: 403 },
  ACCOUNT_OWNER_NOT_SHARING: { status: 403 },

  // P49 ticket 10: accounts and balances (create and edit an account, transfer, the balance service, the market value)
  ACCOUNT_HOUSEHOLD_REQUIRED: { status: 400 },
  ACCOUNT_LINK_NOT_BANK: { status: 400 },
  ACCOUNT_OWNER_ONLY_INVESTMENT: { status: 400 },
  ACCOUNT_OWNER_NOT_MEMBER: { status: 400 },
  ACCOUNT_VALUATION_ONLY_INVESTMENT: { status: 400 },
  ACCOUNT_INSUFFICIENT_BALANCE: { status: 400, params: ['available'] },
  ACCOUNT_INSUFFICIENT_ALLOCATED: { status: 400, params: ['allocated'] },
  ACCOUNT_UNAVAILABLE: { status: 400 },
  ACCOUNT_SOURCE_UNAVAILABLE: { status: 400 },
  ACCOUNT_DESTINATION_UNAVAILABLE: { status: 400 },
  ACCOUNT_CARD_UNAVAILABLE: { status: 400 },
  ACCOUNT_NOT_CREDIT_CARD: { status: 400 },
  ACCOUNT_BALANCE_INCONSISTENT: { status: 400 },

  // P49 ticket 07: splitting a transaction with people (PUT and preview of /transactions/:id/shares, the split sent
  // with a new transaction, the edit of a transaction that has shares), amounts in reais and the lookup keys of a name
  SPLIT_FIELD_REQUIRED: { status: 400, params: ['position', 'personId', 'field'] },
  SPLIT_PERCENT_OUT_OF_RANGE: { status: 400, params: ['position', 'personId'] },
  SPLIT_PERCENT_DECIMALS: { status: 400, params: ['position', 'personId'] },
  SPLIT_SHARES_OUT_OF_RANGE: { status: 400, params: ['position', 'personId', 'max'] },
  SPLIT_TOTAL_INVALID: { status: 400 },
  SPLIT_STRATEGY_UNKNOWN: { status: 400, params: ['strategy'] },
  SPLIT_TOO_MANY_PEOPLE: { status: 400, params: ['max'] },
  SPLIT_PERSON_REPEATED: { status: 400, params: ['personId'] },
  SPLIT_PERCENT_OVER_100: { status: 400 },
  SPLIT_MY_SHARES_OUT_OF_RANGE: { status: 400, params: ['max'] },
  SPLIT_PART_TOO_SMALL: { status: 400, params: ['position', 'personId'] },
  SPLIT_SUM_OVER_TOTAL: { status: 400, params: ['total', 'sum'] },
  SPLIT_NOT_ALLOWED_FOR_TYPE: { status: 400 },
  SPLIT_PERSON_INACTIVE: { status: 400, params: ['name'] },
  SPLIT_PAID_BY_OTHER: { status: 400 },
  SPLIT_NEW_ONLY_EXPENSE: { status: 400 },
  SPLIT_EXPENSE_TO_INCOME: { status: 400 },
  SPLIT_AMOUNT_TOO_SMALL: { status: 400, params: ['amount', 'parts', 'direction'] },
  SPLIT_AMOUNT_BELOW_SHARES: { status: 400, params: ['amount', 'shares', 'direction'] },
  SPLIT_CHANGED_MEANWHILE: { status: 409 },
  SETTLEMENT_LINK_KEEPS_INCOME: { status: 400 },
  SETTLEMENT_LINK_KEEPS_EXPENSE: { status: 400 },
  AMOUNT_NOT_A_NUMBER: { status: 400 },
  AMOUNT_TOO_MANY_DECIMALS: { status: 400 },
  PERSON_NAME_NO_LETTERS: { status: 400 },
  PERSON_LABEL_TOO_LONG: { status: 400, params: ['label', 'max'] },

  // P49 ticket 05: the capture box and the confirm from the statement (confirm, link, transfer pair, dismiss, restore);
  // its installments reuse INSTALLMENT_ONLY_CARD and INSTALLMENT_AMOUNT_TOO_SMALL (ticket 04, same sentences).
  // `status` is the capture's state in lower case (pending, confirmed, dismissed, ignored, study): the app translates it.
  CAPTURE_NOT_PENDING: { status: 409, params: ['status'] },
  CAPTURE_NOT_DISMISSED: { status: 409, params: ['status'] },
  // P50 04: the hidden mark of a bank line that a notification took cannot be restored
  CAPTURE_MERGED: { status: 409 },
  CAPTURE_CHANGED_ELSEWHERE: { status: 409 },
  CAPTURE_CONFIRMED_AS_OTHER: { status: 409 },
  CAPTURE_TRANSACTION_REMOVED: { status: 409 },
  CAPTURE_IS_XP: { status: 400 },
  // Money put into a savings of a goal: never an expense nor an income (POST /captures/:id/confirm-savings)
  CAPTURE_IS_SAVINGS_MOVE: { status: 400 },
  CAPTURE_NOT_SAVINGS_MOVE: { status: 400 },
  // The savings of the draft was removed, or its money is in the account balance again
  CAPTURE_SAVINGS_GONE: { status: 409 },
  // Dismissing it leaves the money in the account and in the savings, unless the balance was already set by hand
  CAPTURE_SAVINGS_BALANCE_UNSETTLED: { status: 409 },
  CAPTURE_REFUND_NOT_SETTLEMENT: { status: 400 },
  CAPTURE_SETTLEMENT_PERSON_INACTIVE: { status: 400, params: ['name'] },
  CAPTURE_INSTALLMENTS_ONLY_EXPENSE: { status: 400 },
  CAPTURE_INSTALLMENTS_NO_REFERENCE_MONTH: { status: 400 },
  CAPTURE_LINK_ONLY_INCOME_OR_EXPENSE: { status: 400 },
  CAPTURE_LINK_INSTALLMENT_OR_REFUND: { status: 400 },
  CAPTURE_LINK_MISMATCH: { status: 409 },
  CAPTURE_LINK_TAKEN: { status: 409 },
  CAPTURE_TRANSFER_NOT_PENDING: { status: 409 },
  CAPTURE_TRANSFER_PAIR_INVALID: { status: 400 },
  // P50 06: the item "O banco mostra diferente" is only applied or kept (POST /captures/:id/apply-adjust); `block` is
  // split, installment or recurrence (the purchase cannot take the bank value).
  CAPTURE_IS_ADJUST: { status: 400 },
  CAPTURE_NOT_ADJUST: { status: 400 },
  CAPTURE_ADJUST_BLOCKED: { status: 409, params: ['block'] },

  // P49 ticket 06: the capture as the payment of bills, the XP confirmation as an investment movement and the automatic
  // yields; they reuse CAPTURE_NOT_PENDING and CAPTURE_CHANGED_ELSEWHERE (ticket 05, same sentences).
  // `difference` is in reais; `direction` is more (the bills add up to more than the capture) or less.
  CAPTURE_BILLS_SUM_MISMATCH: { status: 400, params: ['difference', 'direction'] },
  CAPTURE_BILL_ALREADY_PAID: { status: 409 },
  CAPTURE_BILL_NOT_PAID_YET: { status: 400 },
  CAPTURE_BILL_NOT_PAYABLE: { status: 400 },
  CAPTURE_PAYMENT_NOT_OUTFLOW: { status: 400 },
  CAPTURE_PAYMENT_ACCOUNT_REQUIRED: { status: 400 },
  CAPTURE_PAYMENT_FROM_CARD: { status: 400 },
  CAPTURE_XP_NOT_INVESTMENT: { status: 400 },
  CAPTURE_MOVEMENT_REMOVED: { status: 409 },
  CAPTURE_XP_POSITION_REQUIRED: { status: 400 },
  CAPTURE_XP_INCOME_NO_QUANTITY: { status: 400 },
  CAPTURE_XP_QUANTITY_REQUIRED: { status: 400 },
  CAPTURE_XP_TICKER_MISMATCH: { status: 400, params: ['ticker'] },
  CAPTURE_XP_POSITION_CLOSED: { status: 400 },
  // P49 ticket 08: the register of people (create, edit, "this is me", delete, the ledger), settlements (record one,
  // link a transaction, the category of the transaction it creates; a custom category that is gone reuses
  // CATEGORY_UNAVAILABLE of ticket 04) and the "Organizar divisões" assistant (`position` is the manual line, from 1)
  PERSON_NAME_TAKEN: { status: 409, params: ['name'] },
  PERSON_NAME_TAKEN_MEANWHILE: { status: 409 },
  PERSON_LIMIT_REACHED: { status: 400, params: ['max'] },
  PERSON_ALREADY_LINKED: { status: 409 },
  PERSON_OWNS_EMPLOYMENT: { status: 409 },
  PERSON_LEDGER_CURSOR_INVALID: { status: 400 },
  EMPLOYMENT_OWNER_REQUIRED: { status: 400 },
  SETTLEMENT_CATEGORY_WRONG_TYPE: { status: 400 },
  SETTLEMENT_AMOUNT_INVALID: { status: 400 },
  SETTLEMENT_LINK_PAID_BY_OTHER: { status: 400 },
  SETTLEMENT_LINK_NEEDS_INCOME: { status: 400 },
  SETTLEMENT_LINK_NEEDS_EXPENSE: { status: 400 },
  SETTLEMENT_LINK_TAKEN: { status: 409 },
  SETTLEMENT_PERSON_REMOVED: { status: 409 },
  ORGANIZE_DATE_RANGE_INVALID: { status: 400 },
  ORGANIZE_LINE_TRANSACTION_UNAVAILABLE: { status: 400, params: ['position'] },
  ORGANIZE_LINE_NOT_SPLITTABLE: { status: 400, params: ['position'] },
  ORGANIZE_LINE_PERSON_UNAVAILABLE: { status: 400, params: ['position'] },
  ORGANIZE_LINE_PERSON_INACTIVE: { status: 400, params: ['position', 'name'] },
  ORGANIZE_LINE_AMOUNT_INVALID: { status: 400, params: ['position'] },
  ORGANIZE_LINE_COVERED_BY_PROPOSAL: { status: 400, params: ['position'] },
  ORGANIZE_LINE_REPEATED: { status: 400, params: ['position'] },
  ORGANIZE_LINE_OVER_TOTAL: { status: 400, params: ['position'] },
  // P49 ticket 09: cards and invoices (pay an invoice, undo and edit a payment, the statement of a card) and the purchase
  // simulator. "Not a card" reuses ACCOUNT_NOT_CREDIT_CARD (ticket 10) and "less than a cent per installment"
  // INSTALLMENT_AMOUNT_TOO_SMALL (ticket 04). REQUEST_INCOMPLETE: a field the app always sends is missing (a programming
  // slip, not a choice of the person); the later tickets (accounts, goals, recurrences) reuse it.
  REQUEST_INCOMPLETE: { status: 400 },
  INVOICE_PAYMENT_DATE_FUTURE: { status: 400 },
  INVOICE_PAY_FROM_CARD: { status: 400 },
  INVOICE_PAYMENT_ZERO: { status: 400 },
  INVOICE_NOT_A_PAYMENT: { status: 400 },
  INVOICE_PAYMENT_KEEPS_TYPE: { status: 400 },
  PURCHASE_SIM_AMOUNT_INVALID: { status: 400 },
  PURCHASE_SIM_INSTALLMENTS_OUT_OF_RANGE: { status: 400, params: ['max'] },
  PURCHASE_SIM_FIRST_MONTH_PAST: { status: 400 },
  PURCHASE_SIM_FIRST_MONTH_TOO_FAR: { status: 400, params: ['max'] },
  // P49 ticket 11: recurrences (create and edit, the early-payment discount, the per-business-day strategy, the default
  // split, generating and paying an occurrence, skip, undo a skip, link an entry that already exists). "Already
  // generated, paid or skipped" and "the month already has its occurrence" reuse RECURRING_OCCURRENCE_MOVED/_HELD (P48 07);
  // the default split reuses the SPLIT_* codes of ticket 07 where the reason is the same, a payer with an account
  // PAYER_NO_ACCOUNT (03) and a custom category that is gone CATEGORY_UNAVAILABLE (04). REQUEST_INCOMPLETE is the one of
  // ticket 09 (a field the app always sends is missing), declared in its block.
  RECURRING_INACTIVE: { status: 400 },
  RECURRING_ENDED: { status: 400 },
  RECURRING_NEXT_TOO_FAR: { status: 409 },
  RECURRING_SKIP_NOT_LATEST: { status: 409 },
  RECURRING_LINK_TAKEN: { status: 409 },
  RECURRING_LINK_KIND_MISMATCH: { status: 400 },
  RECURRING_LINK_NOT_ALLOWED: { status: 400 },
  RECURRING_LINK_PAYER_MISMATCH: { status: 409 },
  RECURRING_LINK_TOO_FAR: { status: 400 },
  RECURRING_DISCOUNT_INCOMPLETE: { status: 400 },
  RECURRING_DISCOUNT_DAY_INVALID: { status: 400 },
  RECURRING_DISCOUNT_NEEDS_AMOUNT: { status: 400 },
  RECURRING_DISCOUNT_PERCENT_INVALID: { status: 400 },
  RECURRING_DISCOUNT_FIXED_INVALID: { status: 400 },
  RECURRING_DISCOUNT_OVER_AMOUNT: { status: 400 },
  RECURRING_DISCOUNT_NO_EFFECT: { status: 400 },
  RECURRING_DAILY_RATE_REQUIRED: { status: 400 },
  RECURRING_DAILY_RATE_MONTHLY_ONLY: { status: 400 },
  RECURRING_SPLIT_PERCENT_OR_AMOUNT: { status: 400, params: ['position', 'personId'] },
  RECURRING_SPLIT_AMOUNT_INVALID: { status: 400, params: ['position', 'personId'] },
  RECURRING_SPLIT_MIXED_KINDS: { status: 400 },
  // P49 ticket 13: spending (the ceilings of Gastos, the spending groups and the "essential" mark of a category in
  // Ajustes, the "Cancelei" and "Reduzir" of the review, the cash flow projection). A missing household reuses
  // REQUEST_INCOMPLETE (ticket 09). `type` is the ceiling's type (EXPENSE, INCOME); `from`, `to` and `month` are months
  // (YYYY-MM) the sentence names.
  BUDGET_AMOUNT_OR_PERCENT: { status: 400 },
  BUDGET_CATEGORY_WRONG_TYPE: { status: 400, params: ['type'] },
  BUDGET_EXISTS: { status: 400 },
  BUDGET_OWN_SHARE_ONLY_EXPENSE: { status: 400 },
  BUDGET_END_BEFORE_START: { status: 400 },
  CATEGORY_GROUP_NAME_RESERVED: { status: 400 },
  CATEGORY_GROUP_NAME_TAKEN: { status: 409 },
  CATEGORY_GROUP_ONLY_EXPENSE: { status: 400 },
  CATEGORY_ESSENTIAL_ONLY_EXPENSE: { status: 400 },
  REVIEW_KIND_NOT_CANCELLABLE: { status: 400 },
  REVIEW_MONTH_OUT_OF_RANGE: { status: 400, params: ['from', 'to'] },
  REVIEW_ESSENTIAL_NOT_CANCELLABLE: { status: 400 },
  REVIEW_NOTHING_TO_CANCEL: { status: 400 },
  REVIEW_REDUCE_ONLY_EXPENSE: { status: 400 },
  REVIEW_LATER_BUDGET: { status: 400, params: ['month'] },
  REVIEW_RAISE_NEEDS_CONFIRM: { status: 400 },
  CASH_FLOW_ACCOUNT_NOT_CASH: { status: 400 },
  CASH_FLOW_CURRENCIES_DIFFER: { status: 400 },

  // P49 ticket 12: goals and provisions (create and edit the plan, put money in a goal). The "add" route and "guardar
  // agora" share GOAL_CONTRIBUTION_EXCEEDS_TARGET, with what still fits in the goal in `max` (reais); the decimals of
  // the amount reuse AMOUNT_TOO_MANY_DECIMALS (ticket 07). REQUEST_INCOMPLETE is the one of ticket 09.
  GOAL_PROVISION_NEEDS_DUE_MONTH: { status: 400 },
  GOAL_RETIREMENT_INCOMPLETE: { status: 400 },
  GOAL_NO_ACCOUNT: { status: 400 },
  GOAL_NEEDS_CONTRIBUTION_DAY: { status: 400 },
  GOAL_DUE_MONTH_ONLY_PROVISION: { status: 400 },
  GOAL_CURRENT_OVER_TARGET: { status: 400 },
  GOAL_HELD_IN_POSITIONS: { status: 400 },
  GOAL_CONTRIBUTION_DATE_INVALID: { status: 400 },
  GOAL_CONTRIBUTION_DUPLICATE: { status: 409 },
  GOAL_NOTHING_PLANNED: { status: 400 },
  GOAL_CONTRIBUTION_EXCEEDS_TARGET: { status: 400, params: ['max'] },

  // P49 ticket 14: investment positions and movements (create and edit a position, its asset class, buy, sell, income,
  // the manual quote, close a position, delete a movement). "The position is closed" is one code for the movement, the
  // capture's movement and the quote; "amount or unit price" one for the service and the calculation.
  POSITION_ACCOUNT_NOT_INVESTMENT: { status: 400 },
  POSITION_ACCOUNT_INACTIVE: { status: 400 },
  POSITION_FIXED_INCOME_NO_TICKER: { status: 400 },
  POSITION_FIXED_INCOME_FIELDS: { status: 400 },
  POSITION_TICKER_REQUIRED: { status: 400 },
  POSITION_COIN_CODE_INVALID: { status: 400 },
  POSITION_ONLY_FIXED_INCOME_FIELDS: { status: 400 },
  POSITION_EXISTS: { status: 409 },
  POSITION_CLASS_MISMATCH: { status: 400, params: ['assetClass', 'kind'] },
  POSITION_NOT_EMPTY: { status: 400 },
  POSITION_CLOSED: { status: 400 },
  POSITION_SELL_TOO_MUCH: { status: 400, params: ['holds', 'selling', 'date'] },
  POSITION_QUANTITY_TOO_LARGE: { status: 400, params: ['max'] },
  MOVEMENT_CRYPTO_NO_INCOME: { status: 400 },
  MOVEMENT_ONLY_AMOUNT: { status: 400 },
  MOVEMENT_AMOUNT_REQUIRED: { status: 400 },
  MOVEMENT_QUANTITY_REQUIRED: { status: 400 },
  MOVEMENT_PRICE_REQUIRED: { status: 400 },
  MOVEMENT_AMOUNT_ROUNDS_TO_ZERO: { status: 400 },
  MOVEMENT_EXISTS: { status: 409 },
  MOVEMENT_DELETE_BREAKS_SALE: { status: 400 },
  QUOTE_ONLY_STOCK_EXCHANGE: { status: 400 },
  // P49 ticket 15: the portfolio by person: the allocation plan by type, the yes/no questions and the notes of FIIs and
  // stocks (with the rules answered from public data), "Registrar compras" and the study list. PORTFOLIO_OWNER_ONLY: an
  // editor changing the plan or the data of another member; PORTFOLIO_OWNER_NOT_MEMBER: the person is not in the
  // household. RATING_RULE_INVALID is the one code of the three checks of a rule (fii-data.ts): the screen only offers
  // known indicators and comparisons, so none of them is a choice of the person.
  ALLOCATION_TYPE_NOT_PLANNABLE: { status: 400, params: ['assetClass'] },
  ALLOCATION_TYPE_REPEATED: { status: 400, params: ['assetClass'] },
  ALLOCATION_SHARE_OUT_OF_RANGE: { status: 400 },
  ALLOCATION_SHARE_TOO_MANY_DECIMALS: { status: 400 },
  ALLOCATION_SUM_NOT_100: { status: 400 },
  PORTFOLIO_OWNER_NOT_MEMBER: { status: 400 },
  PORTFOLIO_OWNER_ONLY: { status: 403 },
  RATING_QUESTIONS_TYPE_UNSUPPORTED: { status: 400 },
  RATING_QUESTIONS_TOO_MANY: { status: 400, params: ['max'] },
  RATING_QUESTION_EMPTY: { status: 400 },
  RATING_QUESTION_TOO_LONG: { status: 400, params: ['max'] },
  RATING_QUESTION_REPEATED: { status: 400, params: ['question'] },
  RATING_QUESTION_OTHER_TYPE: { status: 400 },
  RATING_RULE_TYPE_UNSUPPORTED: { status: 400 },
  RATING_RULE_INVALID: { status: 400 },
  RATING_ASSET_CLASS_UNSUPPORTED: { status: 400 },
  POSITION_ANALYSIS_TYPE_INVALID: { status: 400 },
  GORDON_PREMISES_INVALID: { status: 400 },
  RATING_OUT_OF_RANGE: { status: 400 },
  CONTRIBUTION_AMOUNT_INVALID: { status: 400 },
  CONTRIBUTION_PURCHASE_AMOUNT_INVALID: { status: 400 },
  CONTRIBUTION_PURCHASE_WHOLE_QUOTAS: { status: 400 },
  CONTRIBUTION_PURCHASE_REPEATED: { status: 400 },
  STUDY_TICKER_INVALID: { status: 400 },
  STUDY_TYPE_UNSUPPORTED: { status: 400 },
  STUDY_NAME_TOO_LONG: { status: 400, params: ['max'] },
  STUDY_NEEDS_INVESTMENT_ACCOUNT: { status: 400 },
  STUDY_CHOOSE_ACCOUNT: { status: 400 },
  STUDY_ALREADY_IN_LIST: { status: 409 },
  STUDY_ALREADY_HELD: { status: 409 },
  STUDY_LIST_FULL: { status: 400, params: ['max'] },
  STUDY_REMOVE_NOT_STUDY: { status: 400 },
  // P49 ticket 16: the Income screen (the job and its salary recurrence, payslip items and their values, vacations, 13th,
  // FGTS balance, withdrawals and mode, the salary simulator and the forecast). One code for each reason the person
  // understands: "the recurrence already feeds something" covers the salary and the benefits, checked or lost in a race
  // (PAYROLL_RECURRENCE_IN_USE); "a record already starts that day" covers the salary, the item value, the FGTS balance and
  // mode (PAYROLL_DATE_TAKEN); a row deleted while saving is PAYROLL_REMOVED_MEANWHILE. The owner is
  // EMPLOYMENT_OWNER_REQUIRED (ticket 08).
  PAYROLL_ACCOUNT_IS_CARD: { status: 400 },
  PAYROLL_RECURRENCE_NOT_INCOME: { status: 400 },
  PAYROLL_RECURRENCE_IN_USE: { status: 409 },
  PAYROLL_UF_INVALID: { status: 400 },
  PAYROLL_CITY_NEEDS_UF: { status: 400 },
  PAYROLL_END_BEFORE_ADMISSION: { status: 400 },
  PAYROLL_THIRTEENTH_ORDER: { status: 400 },
  PAYROLL_RECURRENCE_CREATE_OR_LINK: { status: 400 },
  PAYROLL_RECURRENCE_NEEDS_ACCOUNT: { status: 400 },
  PAYROLL_RECURRENCE_NEEDS_GROSS: { status: 400 },
  PAYROLL_SALARY_RECURRENCE_EXISTS: { status: 409 },
  PAYROLL_REMOVED_MEANWHILE: { status: 409 },
  PAYROLL_DATE_TAKEN: { status: 409 },
  PAYROLL_FGTS_BIRTHDAY_MONTH: { status: 400 },
  PAYROLL_FGTS_TERMINATION_EXTRAS: { status: 400 },
  PAYROLL_VACATION_CHOOSE_ONE: { status: 400 },
  PAYROLL_VACATION_OVER_30_DAYS: { status: 400, params: ['max'] },
  PAYROLL_CALC_ONLY_PER_DAY: { status: 400, params: ['fields'] },
  PAYROLL_PER_DAY_MUST_BE_EARNING: { status: 400 },
  PAYROLL_PER_DAY_OUTSIDE_BASES: { status: 400 },
  PAYROLL_PAY_DAY_REQUIRED: { status: 400 },
  PAYROLL_RECURRENCE_NOT_CASH: { status: 400 },
  PAYROLL_SIMULATION_OUT_OF_REACH: { status: 400 },
  PAYROLL_EVENTS_RANGE_INVALID: { status: 400 },
  PAYROLL_FORECAST_ONLY_CLT: { status: 400 },
  // P49 ticket 17: importing the card bill by OFX (preview, confirm), the review of the bill and the statement import
  // by OFX or CSV. What the confirm checks of the echo of the preview (month, lines, refs, groups, closing date) is
  // CARD_OFX_PREVIEW_STALE; marks that do not fit together are CARD_OFX_SELECTION_INVALID. Reused: ACCOUNT_NOT_CREDIT_CARD
  // and ACCOUNT_SOURCE_UNAVAILABLE/ACCOUNT_DESTINATION_UNAVAILABLE (ticket 10), INVOICE_PAY_FROM_CARD (ticket 09).
  // `count`/`max` are numbers of lines or actions; `name` is a person; `description` is the card's row and `block` why
  // its amount cannot change (split, installment, recurrence).
  IMPORT_FILE_MISSING: { status: 400 },
  IMPORT_FILE_NOT_OFX: { status: 400 },
  IMPORT_FILE_TYPE_UNSUPPORTED: { status: 400 },
  IMPORT_FILE_EMPTY: { status: 400 },
  IMPORT_FILE_NOT_CARD_OFX: { status: 400 },
  IMPORT_FILE_IS_CARD_INVOICE: { status: 400 },
  IMPORT_FILE_MIXED_OFX: { status: 400 },
  IMPORT_ALREADY_RUNNING: { status: 409 },
  IMPORT_CSV_MAPPING_INVALID: { status: 400 },
  IMPORT_CSV_COLUMNS_REPEATED: { status: 400 },
  IMPORT_CSV_HEADER_MISSING: { status: 400 },
  CARD_OFX_TOO_MANY_LINES: { status: 400, params: ['count', 'max'] },
  CARD_OFX_PREVIEW_STALE: { status: 400 },
  CARD_OFX_SELECTION_INVALID: { status: 400 },
  CARD_OFX_OTHER_PERSON_KIND: { status: 400 },
  CARD_OFX_PERSON_INACTIVE: { status: 400, params: ['name'] },
  CARD_OFX_PAYMENT_ACCOUNT_REQUIRED: { status: 400 },
  CARD_OFX_AMOUNT_UPDATE_BLOCKED: { status: 400, params: ['description', 'block'] },
  CARD_OFX_REVIEW_TOO_MANY: { status: 400, params: ['max'] },
  CARD_OFX_REVIEW_ACTION_REPEATED: { status: 400 },
  CARD_OFX_REVIEW_MOVE_NEEDS_ACCOUNT: { status: 400 },
  CARD_OFX_REVIEW_MOVE_TO_CARD: { status: 400 },
  // P49 ticket 18: the MaxFin importer (the monthly tab as .csv, the whole workbook as .xlsx, the confirm and the
  // realignment of shifted rows) and the .xlsx reader (shared/xlsx). What the confirm checks of the echo of the preview
  // (refs, blocks, dates, installments, realignment decisions) is MAXFIN_PREVIEW_STALE. A damaged archive or XML part is
  // XLSX_CORRUPT; too large once uncompressed, ZIP64 or too many internal pieces is XLSX_TOO_LARGE. Reused:
  // IMPORT_FILE_MISSING and IMPORT_FILE_EMPTY (ticket 17), REQUEST_INCOMPLETE (ticket 09) for a JSON field that does not
  // parse, ACCOUNT_DESTINATION_UNAVAILABLE (ticket 10). `sheet` is the name of a tab (the first one, in
  // MAXFIN_NO_MONTH_TAB) and `cell` a reference like B3, both as the workbook writes them; `months` lists months YYYY-MM;
  // `type` is EXPENSE or INCOME; `key` is the label of a category in the sheet.
  XLSX_NOT_A_WORKBOOK: { status: 400 },
  XLSX_CORRUPT: { status: 400 },
  XLSX_TOO_LARGE: { status: 400 },
  XLSX_TOO_MANY_SHEETS: { status: 400, params: ['max'] },
  XLSX_CELL_TOO_LONG: { status: 400, params: ['sheet', 'cell', 'max'] },
  XLSX_TOO_MUCH_TEXT: { status: 400, params: ['max'] },
  MAXFIN_FILE_NOT_CSV: { status: 400 },
  MAXFIN_ACCOUNTS_MIXED_HOUSEHOLDS: { status: 400 },
  MAXFIN_NOTHING_TO_IMPORT: { status: 400 },
  MAXFIN_PREVIEW_STALE: { status: 400 },
  MAXFIN_NO_MONTH_TAB: { status: 400, params: ['sheet'] },
  MAXFIN_MONTH_NOT_IN_WORKBOOK: { status: 400, params: ['months'] },
  MAXFIN_TOO_MANY_ROWS: { status: 400, params: ['count', 'max'] },
  MAXFIN_CATEGORY_INVALID: { status: 400, params: ['type'] },
  MAXFIN_CATEGORY_NAME_EMPTY: { status: 400, params: ['key'] },
  MAXFIN_REALIGN_TOO_MANY: { status: 400, params: ['max'] },
  // P49 ticket 19: the household and its members (a second shared household, invite, change a role, remove, transfer,
  // leave, the personal accounts a member shares), the invites (accept, reject, cancel), the local sign-up and the device
  // whose owner left the household. HOUSEHOLD_MEMBER_LIMIT keeps its Portuguese sentence (the contract) and sends the
  // numbers in params. INVITE_NOT_YOURS and INVITE_NOT_PENDING are the same reason in accept, reject and cancel.
  HOUSEHOLD_SHARED_LIMIT: { status: 400 },
  HOUSEHOLD_ALREADY_MEMBER: { status: 409 },
  HOUSEHOLD_INVITE_PENDING: { status: 409 },
  HOUSEHOLD_MEMBER_LIMIT: { status: 400, params: ['max', 'current'] },
  HOUSEHOLD_OWNER_ROLE_FIXED: { status: 400 },
  HOUSEHOLD_ROLE_OWNER_BY_TRANSFER: { status: 400 },
  HOUSEHOLD_MEMBER_SETTING_NOT_YOURS: { status: 400 },
  HOUSEHOLD_PERSONAL_MISSING: { status: 400 },
  HOUSEHOLD_SHARED_ACCOUNTS_INVALID: { status: 400 },
  HOUSEHOLD_OWNER_CANNOT_BE_REMOVED: { status: 400 },
  HOUSEHOLD_ALREADY_OWNER: { status: 400 },
  HOUSEHOLD_NOT_OWNER: { status: 400 },
  HOUSEHOLD_OWNER_CANNOT_LEAVE: { status: 400 },
  INVITE_NOT_YOURS: { status: 400 },
  INVITE_NOT_PENDING: { status: 400 },
  INVITE_EXPIRED: { status: 400 },
  AUTH_EMAIL_TAKEN: { status: 409 },
  DEVICE_OWNER_LEFT: { status: 403 },

  // Open Finance (Pluggy failures)
  OPEN_FINANCE_NOT_CONFIGURED: { status: 503 },
  OPEN_FINANCE_AUTH_FAILED: { status: 502 },
  OPEN_FINANCE_UNAVAILABLE: { status: 502 },

  // P49 ticket 20: Ajustes > Conexões (register and renew a Meu Pluggy connection, link its accounts to Prumo accounts,
  // the savings boxes). A connection that is gone is OPEN_FINANCE_ITEM_NOT_FOUND ("Open Finance item" in NOT_FOUND_RESOURCES).
  // Pluggy failures keep the three codes above (502/503: outside development the sentence is the generic one of a 5xx);
  // the errors of the spreadsheet mirror and of the jobs never reach a route (sheet-mirror-errors.test.ts).
  OPEN_FINANCE_LINK_TAKEN: { status: 409 },
  OPEN_FINANCE_LINK_REPEATED: { status: 400 },
  OPEN_FINANCE_SAVINGS_NAME_REPEATED: { status: 400, params: ['name'] },
  // A savings of a goal is kept apart from the account balance, and its estimate needs a balance to start from
  OPEN_FINANCE_SAVINGS_GOAL_IN_ACCOUNT: { status: 400, params: ['name'] },
  OPEN_FINANCE_SAVINGS_GOAL_NEEDS_BALANCE: { status: 400, params: ['name'] },
  OPEN_FINANCE_ITEM_NOT_FOUND: { status: 404 },
  // P49 ticket 21: why the last import could not read a connection, sent as items[].lastErrorCode in the 200 of
  // GET /open-finance/links (open-finance.links.ts › lastErrorCode), never thrown; the status is the one it would have.
  // A Pluggy failure kept by the import is OPEN_FINANCE_UNAVAILABLE.
  OPEN_FINANCE_AUTHORIZATION_EXPIRED: { status: 409 },
  OPEN_FINANCE_WAITING_USER_ACTION: { status: 409 },

  // Local login
  REGISTRATION_DISABLED: { status: 403 },
} as const satisfies Record<string, CatalogEntry>;

export type ErrorCode = keyof typeof ERROR_CODES;

/**
 * The `NotFoundError(resource)` labels (as they are written in the code) that name a resource the app knows. A label
 * outside the list keeps `NOT_FOUND`.
 */
export const NOT_FOUND_RESOURCES: Readonly<Record<string, ErrorCode>> = {
  Account: 'ACCOUNT_NOT_FOUND',
  'Source account': 'ACCOUNT_NOT_FOUND',
  'Destination account': 'ACCOUNT_NOT_FOUND',
  'Credit card account': 'ACCOUNT_NOT_FOUND',
  'Investment account': 'ACCOUNT_NOT_FOUND',
  Card: 'ACCOUNT_NOT_FOUND',
  Transaction: 'TRANSACTION_NOT_FOUND',
  Transactions: 'TRANSACTION_NOT_FOUND',
  'Payment transaction': 'TRANSACTION_NOT_FOUND',
  Installments: 'TRANSACTION_NOT_FOUND',
  'Recurring transaction': 'RECURRING_NOT_FOUND',
  'Skipped occurrence': 'RECURRING_NOT_FOUND',
  'Savings goal': 'SAVINGS_GOAL_NOT_FOUND',
  Person: 'PERSON_NOT_FOUND',
  User: 'USER_NOT_FOUND',
  Employment: 'EMPLOYMENT_NOT_FOUND',
  Category: 'CATEGORY_NOT_FOUND',
  'Target category': 'CATEGORY_NOT_FOUND',
  'Category group': 'CATEGORY_GROUP_NOT_FOUND',
  Position: 'POSITION_NOT_FOUND',
  Household: 'HOUSEHOLD_NOT_FOUND',
  Capture: 'CAPTURE_NOT_FOUND',
  Budget: 'BUDGET_NOT_FOUND',
  Member: 'MEMBER_NOT_FOUND',
  Membership: 'MEMBER_NOT_FOUND',
  Invite: 'INVITE_NOT_FOUND',
  Settlement: 'SETTLEMENT_NOT_FOUND',
  'Open Finance item': 'OPEN_FINANCE_ITEM_NOT_FOUND',
};

/** A refusal sent by hand (`reply.code(status).send(body)`) instead of thrown: the status comes from the catalog. */
export function errorReply<C extends ErrorCode>(code: C, message: string) {
  const status: (typeof ERROR_CODES)[C]['status'] = ERROR_CODES[code].status;
  return { status, body: { success: false as const, error: { code, message } } };
}

/** The code of `NotFoundError(resource)`: the resource's own, or NOT_FOUND. */
export function notFoundCode(resource: string): ErrorCode {
  return Object.prototype.hasOwnProperty.call(NOT_FOUND_RESOURCES, resource) ? NOT_FOUND_RESOURCES[resource] : 'NOT_FOUND';
}
