import { linkEntryToRecurrence, type LinkedRecurring } from '../recurring-transactions/recurring-link-entry.js';
import { linkLaunchedInTx, lockOccurrenceLaunchInTx, prepareOccurrenceLaunch } from '../recurring-transactions/recurring-occurrence.js';
import { asPayrollEventConflict, assertPlainIncomeForPayrollEvent, lockPayrollEventInTx, markPayrollEventInTx, payrollEventCleared, preparePayrollEventLaunch, type PayrollEventLaunch, type PayrollEventRefInput } from './payroll-event-link.js';
import { randomUUID } from 'node:crypto';
import { lockAccountsInOrder } from '../../shared/db/lock-accounts.js';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { NotFoundError, CodedError } from '../../shared/errors/index.js';
import {
  createPaginatedResponse,
  buildPaginationArgs,
  parseMonthFilter,
  utcDayString,
} from '../../shared/utils/pagination.js';
import { CategoryType, getCategoriesByType, getCategoryColor, AccountType, TransactionType, CATEGORY_NAME_DISPLAY } from '../../shared/enums/index.js';
import { CategoryName } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryId, toCustomCategoryName } from '../../shared/utils/categoryHelpers.js';
import { lockCustomCategory } from '../../shared/utils/categoryLock.js';
import { monthOrRangeWhere, effectiveMonthWhere, addMonths, competenceWithinRange } from '../../shared/utils/competence.js';
import { executeRecurringTransaction } from '../recurring-transactions/recurring-transactions.service.js';
import { invoicePaymentCardId, invoicePaymentColumnsFromTag, isInvoicePayment } from './invoice-payment-link.js';
import { reverseInvoicePayment, updateInvoicePayment, PAYMENT_ONLY_BY_PAY_ROUTE } from './credit-card-invoice.service.js';
import { isInvestmentContribution } from '../budgets/budget-spending.js';
import { SETTLEMENT_LINK, isPaidSettlement, isSettlement } from '../transactions/settlement-income.js';
import { applyTransfer, applyDeallocation, recalculateCreditCardLimit, updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import type {
  CreateTransactionInput,
  UpdateTransactionInput,
  ListTransactionsQuery,
  TransactionSummaryQuery,
  BatchCreateTransactionsInput,
  BatchDeleteTransactionsInput,
  CreateInstallmentPurchaseInput,
} from './transactions.schema.js';
import { PAGINATED_TRANSACTION_ORDER } from './transaction-order.js';
import { assertPayerExpenseCreate, assertPayerUsable, syncPayerShareInTx } from './payer-expense.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { installmentAmountsCents, installmentDates } from './installment-rule.js';

export { PAGINATED_TRANSACTION_ORDER };
export { utcToday } from '../../shared/utils/utc-today.js';
export {
  creditCardInvoiceWindow,
  invoiceOrdinal,
  parseInvoicePaymentOrdinal,
  loadInvoicePayments,
  statementOriginAmounts,
  statementInstallmentIds,
  calculateCreditCardInvoice,
  payCreditCardInvoice,
  undoCreditCardPayment,
} from './credit-card-invoice.service.js';
import { NOT_BALANCE_ADJUSTMENT_WHERE } from './balance-adjustment.js';
import {
  assertPurchaseKeepsRefundsInTx,
  assertRefundFitsInTx,
  assertRefundLinkShape,
  refundableOf,
  refundFactsByPurchase,
  refundsToDeleteWithPurchase,
  type RefundsOnDelete,
} from './refund-link.js';
export { refundDetailOf } from './refund-link.js';

/** A refund is an income row that cancels an expense: no other type carries the marker. */
export function assertValidRefund(isRefund: boolean, type: string): void {
  if (isRefund && type !== TransactionType.INCOME) {
    throw new CodedError('TRANSACTION_REFUND_ONLY_INCOME', 'Estorno só vale para receita. Lance como receita ou desmarque "É estorno".');
  }
}

/**
 * A reference month only makes sense on INCOME/EXPENSE rows (transfers and allocations are cash moves) and within
 * +-24 months of the transaction date (a typo like 2062-10 would hide the row from every month view).
 */
export function assertValidCompetence(competenceMonth: string | null, type: string, date: Date): void {
  if (competenceMonth === null) return;
  if (type !== TransactionType.INCOME && type !== TransactionType.EXPENSE) {
    throw new CodedError('TRANSACTION_COMPETENCE_TYPE', 'competenceMonth only applies to INCOME and EXPENSE transactions');
  }
  if (!competenceWithinRange(competenceMonth, date)) {
    throw new CodedError('TRANSACTION_COMPETENCE_OUT_OF_RANGE', 'competenceMonth must be within 24 months of the transaction date', { months: 24 });
  }
}

/**
 * Calculate balance change for a transaction based on account type and income/expense
 * @param amount Transaction amount (always positive)
 * @param isIncome True for INCOME, false for EXPENSE
 * @param accountType Account type (CREDIT for credit cards, others for bank accounts)
 * @returns Positive number to increment, negative number to decrement
 */
function calculateBalanceChange(amount: number, isIncome: boolean, accountType: string): number {
  const isCreditCard = accountType === AccountType.CREDIT;
  if (isCreditCard) {
    return isIncome ? -amount : amount;
  }
  return isIncome ? amount : -amount;
}

/**
 * The account a transaction of `householdId` may be written on: an active account of the household itself, or (when the
 * user is known) the user's own personal account, or a personal account of another member of the household who allowed
 * access. 404 when none, 403 when the owner did not allow it. Shared by createTransaction and the capture confirmed in
 * installments, so both accept exactly the same accounts.
 */
export async function resolveAccountForTransaction(householdId: string, accountId: string, userId?: string) {
  let account: Awaited<ReturnType<typeof prisma.account.findFirst>> = null;
  {
    // First, try to find account in the transaction's household
    account = await prisma.account.findFirst({
      where: { id: accountId, householdId, isActive: true },
    });

    // If not found and userId is provided, try to find in user's personal household or other members' personal households
    if (!account && userId) {
      // Get user's personal household (oldest household)
      const userMemberships = await prisma.householdMember.findMany({
        where: { userId },
        include: { household: true },
        orderBy: { createdAt: 'asc' },
        take: 1,
      });

      const personalHousehold = userMemberships[0]?.household;
      const isSharedHousehold = personalHousehold && personalHousehold.id !== householdId;

      // First, try user's own personal account
      if (personalHousehold) {
        account = await prisma.account.findFirst({
          where: { 
            id: accountId, 
            householdId: personalHousehold.id, 
            isActive: true 
          },
        });
      }

      // If not found and this is a shared household, try other members' personal accounts (if they allowed access)
      if (!account && isSharedHousehold) {
        // Find which member owns this account by checking all members' personal households
        const allHouseholdMembers = await prisma.householdMember.findMany({
          where: { householdId },
          select: { userId: true, allowPersonalAccountAccess: true },
        });

        // Get personal households of members who allowed access
        const allowedMemberIds = allHouseholdMembers
          .filter(m => m.userId !== userId && m.allowPersonalAccountAccess)
          .map(m => m.userId);

        if (allowedMemberIds.length > 0) {
          const allowedPersonalHouseholds = await prisma.householdMember.findMany({
            where: {
              userId: { in: allowedMemberIds },
            },
            include: { household: true },
            orderBy: { createdAt: 'asc' },
          });

          // Get unique personal households (oldest per user)
          const personalHouseholdMap = new Map<string, string>();
          for (const membership of allowedPersonalHouseholds) {
            if (!personalHouseholdMap.has(membership.userId)) {
              personalHouseholdMap.set(membership.userId, membership.household.id);
            }
          }

          // Try to find account in allowed personal households
          const allowedPersonalHouseholdIds = Array.from(personalHouseholdMap.values());
          if (allowedPersonalHouseholdIds.length > 0) {
            account = await prisma.account.findFirst({
              where: { 
                id: accountId, 
                householdId: { in: allowedPersonalHouseholdIds },
                isActive: true 
              },
            });

            if (account) {
              // Verify the account owner has allowed access
              const accountOwnerMembership = allowedPersonalHouseholds.find(
                m => m.household.id === account!.householdId
              );
              if (!accountOwnerMembership) {
                throw new CodedError('ACCOUNT_USE_NOT_ALLOWED', 'You do not have permission to use this account');
              }

              // Double-check that the owner has allowPersonalAccountAccess enabled
              const ownerMembershipInSharedHousehold = allHouseholdMembers.find(
                m => m.userId === accountOwnerMembership.userId && m.allowPersonalAccountAccess
              );
              if (!ownerMembershipInSharedHousehold) {
                throw new CodedError('ACCOUNT_OWNER_NOT_SHARING', 'The account owner has not allowed others to use their personal accounts');
              }
            }
          }
        }
      }
    }

    if (!account) {
      throw new NotFoundError('Account');
    }
  }
  return account;
}

/**
 * Create a new transaction and update account balance
 * @param input Transaction input data
 * @param userId Optional user ID - if provided, allows using personal accounts in shared household
 */
export async function createTransaction(
  input: CreateTransactionInput,
  userId?: string,
  hooks?: {
    /** Caller's checks or locks that must run first inside the transaction, before any row is written. */
    beforeWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
    inTransaction?: (tx: Prisma.TransactionClient, created: { id: string }) => Promise<void>;
    /** Prisma interactive transaction options (default 5 s / 2 s): for callers whose hook writes many rows. */
    transactionOptions?: { maxWait?: number; timeout?: number };
  }
) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new CodedError('HOUSEHOLD_REQUIRED', 'householdId is required');
  }
  const householdId = input.householdId;

  const { accountId, categoryName, amount, description, date, notes } = input;

  // Verify account belongs to household (if accountId is provided); a member's personal accounts too (see resolveAccountForTransaction)
  const account = accountId ? await resolveAccountForTransaction(householdId, accountId, userId) : null;

  // Resolve transaction type: from input, or infer from category (system or custom)
  let transactionType: TransactionType.INCOME | TransactionType.EXPENSE;
  if (input.type === TransactionType.INCOME || input.type === TransactionType.EXPENSE) {
    transactionType = input.type;
  } else if (isCustomCategoryName(categoryName!)) {
    const customId = toCustomCategoryId(categoryName!)!;
    const cat = await prisma.category.findFirst({ where: { id: customId, householdId } });
    if (!cat) throw new CodedError('CATEGORY_UNAVAILABLE', 'Custom category not found or does not belong to this household');
    transactionType = cat.type as TransactionType.INCOME | TransactionType.EXPENSE;
  } else {
    const isInc = getCategoriesByType(CategoryType.INCOME).includes(categoryName as any);
    transactionType = isInc ? TransactionType.INCOME : TransactionType.EXPENSE;
  }
  const isIncomeForBalance = (t: TransactionType) => t === TransactionType.INCOME;

  // A payment of a card invoice is created by the pay route only: a row with the mark made here would move no money on the card
  if (isInvoicePayment({ attachmentUrl: input.attachmentUrl })) {
    throw new CodedError('INVOICE_PAYMENT_BY_PAY_ROUTE', PAYMENT_ONLY_BY_PAY_ROUTE);
  }

  // Create transaction and update balance in a single transaction
  const isPaid = input.paid !== undefined ? input.paid : true;
  const competenceMonth = input.competenceMonth ?? null;
  assertValidCompetence(competenceMonth, transactionType, date);
  const isRefund = input.isRefund === true;
  assertValidRefund(isRefund, transactionType);
  // P48 01: a refund created from the purchase keeps it (refund-link.ts; the ceiling is checked under the lock below)
  const refundOfTransactionId = input.refundOfTransactionId ?? null;
  assertRefundLinkShape(refundOfTransactionId, transactionType, isRefund);
  const isSplit = input.isSplit === true && input.splits && input.splits.length > 0;
  // P44: an expense paid by another person leaves no account, is not split with others and has no installments
  const payerId = input.paidByPersonId ?? null;
  if (payerId) {
    assertPayerExpenseCreate({
      type: transactionType,
      accountId,
      isSplit: input.isSplit === true || (input.splits?.length ?? 0) > 0,
      installmentId: input.installmentId,
      installmentNumber: input.installmentNumber,
      totalInstallments: input.totalInstallments,
      attachmentUrl: input.attachmentUrl,
      isRefund,
    });
  }

  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (hooks?.beforeWrite) await hooks.beforeWrite(tx);
    // A custom category must still exist when the row is written (a merge/delete holds it FOR UPDATE), also with an explicit type.
    await lockCustomCategory(tx, householdId, categoryName);
    if (payerId) await assertPayerUsable(tx, householdId, payerId, userId);
    if (refundOfTransactionId) await assertRefundFitsInTx(tx, { householdId, purchaseId: refundOfTransactionId, amount });
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: transactionType,
        accountId,
        ...(payerId && { paidByPersonId: payerId }),
        categoryName,
        amount: new Prisma.Decimal(amount),
        description,
        date,
        notes,
        paid: isPaid,
        isSplit: isSplit,
        ...(input.recurringTransactionId && { recurringTransactionId: input.recurringTransactionId }),
        ...(input.installmentId && { installmentId: input.installmentId }),
        ...(input.installmentNumber && { installmentNumber: input.installmentNumber }),
        ...(input.totalInstallments && { totalInstallments: input.totalInstallments }),
        ...(input.sourceRef && { sourceRef: input.sourceRef }),
        ...(input.attachmentUrl && { attachmentUrl: input.attachmentUrl, ...invoicePaymentColumnsFromTag(input.attachmentUrl) }),
        ...(competenceMonth && { competenceMonth }),
        ...(isRefund && { isRefund }),
        ...(refundOfTransactionId && { refundOfTransactionId }),
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
        fromAccount: {
          select: { id: true, name: true, type: true },
        },
        toAccount: {
          select: { id: true, name: true, type: true },
        },
        paidByPerson: { select: { id: true, name: true } },
        relatedAccount: {
          select: { id: true, name: true, type: true },
        },
        splits: {
          include: {
            user: {
              select: { id: true, email: true, displayName: true },
            },
          },
        },
      },
    });

    // Create splits if provided (for expense sharing)
    if (isSplit && input.splits && input.splits.length > 0) {
      // Verify all split users are members of the household and have EDITOR or OWNER role
      const householdMembers = await tx.householdMember.findMany({
        where: { householdId },
        select: { userId: true, role: true, sharedAccountIds: true, allowPersonalAccountAccess: true },
      });
      
      const memberMap = new Map(householdMembers.map(m => [m.userId, m]));
      
      // Validate each split member
      for (const split of input.splits) {
        const member = memberMap.get(split.userId);
        if (!member) {
          throw new CodedError('SPLIT_USER_NOT_MEMBER', `User ${split.userId} is not a member of this household`, { userId: split.userId });
        }
        
        // Only EDITOR and OWNER can be part of splits
        if (member.role !== 'EDITOR' && member.role !== 'OWNER') {
          throw new CodedError('SPLIT_USER_ROLE', `User ${split.userId} must be an EDITOR or OWNER to participate in splits`, { userId: split.userId });
        }
        
        // Get user's personal household to check for shared accounts
        const userMemberships = await tx.householdMember.findMany({
          where: { userId: split.userId },
          include: { household: true },
          orderBy: { createdAt: 'asc' },
          take: 1,
        });
        
        const personalHousehold = userMemberships[0]?.household;
        if (!personalHousehold) {
          throw new CodedError('SPLIT_USER_NO_HOUSEHOLD', `User ${split.userId} does not have a personal household`, { userId: split.userId });
        }
        
        // Check if member has shared accounts available
        const sharedIds = member.sharedAccountIds;
        const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');
        
        let availableAccounts: Array<{ id: string }> = [];
        if (hasSpecificSharedAccounts) {
          // Check specific shared account IDs
          availableAccounts = await tx.account.findMany({
            where: {
              id: { in: sharedIds as string[] },
              householdId: personalHousehold.id,
              isActive: true,
              type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] }, // Only these types can be used for splits
            },
            select: { id: true },
          });
        } else if (member.allowPersonalAccountAccess) {
          // Check all personal accounts if allowPersonalAccountAccess is enabled
          availableAccounts = await tx.account.findMany({
            where: {
              householdId: personalHousehold.id,
              isActive: true,
              type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
            },
            select: { id: true },
          });
        }
        
        if (availableAccounts.length === 0) {
          throw new CodedError('SPLIT_USER_NO_SHARED_ACCOUNT', `User ${split.userId} must have at least one shared account or credit card to participate in splits. Please share an account in your account settings.`, { userId: split.userId });
        }
        
        await tx.transactionSplit.create({
          data: {
            transactionId: transaction.id,
            userId: split.userId,
            amount: new Prisma.Decimal(split.amount),
            paid: isPaid, // Mark as paid if transaction is paid
          },
        });
      }
    }

    // Update account balance only if transaction is paid
    // transactionType is always INCOME or EXPENSE here (createTransaction doesn't handle TRANSFER/ALLOCATION)
    if (isPaid && account && categoryName && accountId) {
      // If there are splits and transaction is paid, each member should pay from their own account
      if (isSplit && input.splits && input.splits.length > 0) {
        // For each split, create a transaction in the member's personal account
        for (const split of input.splits) {
          // Get member's personal household
          const userMemberships = await tx.householdMember.findMany({
            where: { userId: split.userId },
            include: { household: true },
            orderBy: { createdAt: 'asc' },
            take: 1,
          });
          
          const personalHousehold = userMemberships[0]?.household;
          if (!personalHousehold) continue;
          
          // If accountId is provided in the split, use it (validate it belongs to the member)
          let memberAccount = null;
          
          if (split.accountId) {
            // Verify that the provided account belongs to the member's personal household
            const providedAccount = await tx.account.findFirst({
              where: {
                id: split.accountId,
                householdId: personalHousehold.id,
                isActive: true,
                type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
              },
            });
            
            if (providedAccount) {
              // Verify that this account is accessible (either shared or member's own account)
              const member = await tx.householdMember.findFirst({
                where: { householdId, userId: split.userId },
                select: { sharedAccountIds: true, allowPersonalAccountAccess: true },
              });
              
              if (member) {
                const sharedIds = member.sharedAccountIds;
                const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');
                const isSharedAccount = hasSpecificSharedAccounts && (sharedIds as string[]).includes(split.accountId);
                const hasPersonalAccess = member.allowPersonalAccountAccess;
                
                // Account is valid if it's explicitly shared or if personal access is allowed
                if (isSharedAccount || hasPersonalAccess) {
                  memberAccount = providedAccount;
                }
              }
            }
          }
          
          // If no accountId provided or validation failed, use auto-selection logic
          if (!memberAccount) {
            // Get member info to find shared accounts
            const member = await tx.householdMember.findFirst({
              where: { householdId, userId: split.userId },
              select: { sharedAccountIds: true, allowPersonalAccountAccess: true },
            });
            
            if (!member) continue;
            
            // Find an available shared account for this member
            const sharedIds = member.sharedAccountIds;
            const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');
            
            if (hasSpecificSharedAccounts) {
              // Try to find a shared account (prefer CHECKING or SAVINGS, then CREDIT, then CASH)
              const accounts = await tx.account.findMany({
                where: {
                  id: { in: sharedIds as string[] },
                  householdId: personalHousehold.id,
                  isActive: true,
                  type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
                },
                orderBy: [
                  { type: 'asc' }, // CHECKING/SAVINGS first
                ],
              });
              memberAccount = accounts[0] || null;
            } else if (member.allowPersonalAccountAccess) {
              // Try to find any personal account
              const accounts = await tx.account.findMany({
                where: {
                  householdId: personalHousehold.id,
                  isActive: true,
                  type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
                },
                orderBy: [
                  { type: 'asc' }, // CHECKING/SAVINGS first
                ],
              });
              memberAccount = accounts[0] || null;
            }
          }
          
          if (memberAccount) {
            // Create transaction for this member's split
            const splitAmount = split.amount;
            const splitBalanceChange = calculateBalanceChange(splitAmount, isIncomeForBalance(transactionType), memberAccount.type);
            
            // Create the split transaction
            await tx.transaction.create({
              data: {
                householdId: personalHousehold.id,
                type: transactionType,
                accountId: memberAccount.id,
                categoryName,
                amount: new Prisma.Decimal(splitAmount),
                description: `${description || 'Despesa compartilhada'} (parte de ${amount})`,
                date,
                notes: notes ? `${notes} - Split da transação ${transaction.id}` : `Split da transação ${transaction.id}`,
                paid: true,
                isSplit: false, // This is the individual split transaction, not the main one
                ...(competenceMonth && { competenceMonth }),
              },
            });
            
            // Update member's account balance
            await updateBalanceForNormalTransaction(tx, memberAccount.id, splitBalanceChange);
            
            // Recalculate credit card limit if it's a credit card
            if (memberAccount.type === AccountType.CREDIT) {
              await recalculateCreditCardLimit(tx, memberAccount.id);
            }
          }
        }
        
        // Don't debit from the original account if splits are used - each member pays from their own account
        // The main transaction is just a record of the split
      } else {
        // Normal transaction without splits - debit from original account
        const balanceChange = calculateBalanceChange(amount, isIncomeForBalance(transactionType), account.type);
        
        // Use helper function to ensure totalBalance = availableBalance + allocatedBalance
        await updateBalanceForNormalTransaction(tx, accountId, balanceChange);

        // Recalculate credit card limit if it's a credit card
        if (account.type === AccountType.CREDIT && accountId) {
          await recalculateCreditCardLimit(tx, accountId);
        }
      }
    }

    // P44: the managed "I owe them" share of an expense paid by another person (none while it is pending)
    if (payerId) await syncPayerShareInTx(tx, transaction.id);

    // Caller's writes that must commit (or roll back) together with the transaction
    if (hooks?.inTransaction) await hooks.inTransaction(tx, transaction);

    return transaction;
  }, hooks?.transactionOptions);

  // Reload transaction with splits to ensure we have fresh data
  const transactionWithSplits = await prisma.transaction.findUnique({
    where: { id: result.id },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      paidByPerson: { select: { id: true, name: true } },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
    },
  });

  if (!transactionWithSplits) {
    throw new NotFoundError('Transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  const convertedResult = {
    ...transactionWithSplits,
    amount: transactionWithSplits.amount.toNumber(),
    splits: transactionWithSplits.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  };

  // Check budget thresholds and create notifications if needed (async, don't block)
  // Only check for expense transactions with a category
  if (transactionType === TransactionType.EXPENSE && categoryName && isPaid) {
    try {
      const { checkBudgetThresholds } = await import('../notifications/budget-notifications.service.js');
      await checkBudgetThresholds(
        householdId,
        categoryName,
        date,
        amount,
        transactionType,
        competenceMonth
      );
    } catch (error) {
      // Log error but don't fail transaction creation if notification fails
      console.error('[createTransaction] Error checking budget thresholds:', error);
    }
  }

  return convertedResult;
}

/** One installment (2..n) of a purchase on a credit card, as createInstallmentRowsInTx writes it. */
export interface InstallmentRowInput {
  installmentNumber: number;
  /** Integer cents: money is added up in cents, never as floats. */
  amountCents: number;
  date: Date;
  /** Null for the installments of a purchase typed by hand (P48 04): like the form's, they carry no reference. */
  sourceRef: string | null;
}

/**
 * Writes the further installments of a purchase on a credit card, INSIDE the caller's database transaction (the hook
 * of createTransaction, which wrote installment 1): P22, a capture confirmed in installments. Each row is a paid
 * expense like the ones POST /transactions/batch writes for the form's installments, and the card balance and limit
 * move through the same helpers (calculateBalanceChange, updateBalanceForNormalTransaction, recalculateCreditCardLimit),
 * once, by the sum of the rows in cents.
 * @returns the ids of the rows created, in the order of `rows`
 */
export async function createInstallmentRowsInTx(
  tx: Prisma.TransactionClient,
  input: {
    householdId: string;
    account: { id: string; type: string };
    categoryName: string;
    description?: string;
    notes?: string;
    installmentId: string;
    totalInstallments: number;
    rows: InstallmentRowInput[];
  },
): Promise<string[]> {
  // createTransaction (installment 1) already took this lock in the same transaction; taking it again is free and keeps
  // this writer safe on its own: a merge or delete of a custom category cannot leave an orphan reference.
  await lockCustomCategory(tx, input.householdId, input.categoryName);
  const ids: string[] = [];
  let totalCents = 0;
  for (const row of input.rows) {
    const created = await tx.transaction.create({
      data: {
        householdId: input.householdId,
        type: TransactionType.EXPENSE,
        accountId: input.account.id,
        categoryName: input.categoryName,
        amount: new Prisma.Decimal(row.amountCents).div(100),
        description: input.description,
        date: row.date,
        notes: input.notes,
        paid: true,
        ...(row.sourceRef && { sourceRef: row.sourceRef }),
        installmentId: input.installmentId,
        installmentNumber: row.installmentNumber,
        totalInstallments: input.totalInstallments,
      },
      select: { id: true },
    });
    ids.push(created.id);
    totalCents += row.amountCents;
  }
  if (totalCents > 0) {
    await updateBalanceForNormalTransaction(tx, input.account.id, calculateBalanceChange(totalCents / 100, false, input.account.type));
    if (input.account.type === AccountType.CREDIT) await recalculateCreditCardLimit(tx, input.account.id);
  }
  return ids;
}

/**
 * P31 L1: a purchase in installments, created by the server from the TOTAL, the number of installments and the purchase
 * date (the one rule in installment-rule.ts: integer cents, the cents that are left in the first installment, the first
 * dated on the purchase day and one per month after it). The invoice of each installment comes from the card's invoice
 * window over its date, the same as for a single purchase: the date is never pushed a month ahead here.
 * Every row, the balance and the credit limit are written in ONE database transaction: the card is charged once, by the
 * sum of the rows in cents. Only for a credit card (another account type is refused with 400): the rows are born paid, they take the limit,
 * whatever `paid` says.
 * @returns the plan id and the rows created, in order
 */
export async function createInstallmentPurchase(input: CreateInstallmentPurchaseInput) {
  if (!input.householdId) throw new CodedError('HOUSEHOLD_REQUIRED', 'householdId is required');
  const householdId = input.householdId;
  const { accountId, categoryName, installments } = input;

  const amounts = installmentAmountsCents(Math.round(input.amount * 100), installments);
  if (amounts.some((cents) => cents < 1)) throw new CodedError('INSTALLMENT_AMOUNT_TOO_SMALL', 'The amount is too small to be divided in that many installments');
  const installmentId = `inst:${randomUUID()}`;

  return prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      const account = await tx.account.findFirst({ where: { id: accountId, householdId, isActive: true }, select: { id: true, type: true, closingDay: true, dueDay: true } });
      if (!account) throw new NotFoundError('Account');
      // Decision 3 of P31: installments are for the credit card only (a bank account repeats, it does not split).
      if (account.type !== AccountType.CREDIT) throw new CodedError('INSTALLMENT_ONLY_CARD', 'Installments are only for a credit card account');
      await lockAccountsInOrder(tx, [account.id]);
      // The dates follow the invoice windows of THIS card (a closing day of 29 to 31 closes February on the 28th).
      const dates = installmentDates(input.date, installments, effectiveClosingDay(account));

      const customType = await lockCustomCategory(tx, householdId, categoryName);
      const isIncome = customType ? customType === CategoryType.INCOME : getCategoriesByType(CategoryType.INCOME).includes(categoryName as never);
      const paid = true; // a credit card installment is born paid: it takes the limit

      const ids: string[] = [];
      for (let i = 0; i < installments; i++) {
        const created = await tx.transaction.create({
          data: {
            householdId,
            type: isIncome ? TransactionType.INCOME : TransactionType.EXPENSE,
            accountId: account.id,
            categoryName,
            amount: new Prisma.Decimal(amounts[i]!).div(100),
            description: input.description,
            date: dates[i]!,
            notes: input.notes,
            paid,
            installmentId,
            installmentNumber: i + 1,
            totalInstallments: installments,
          },
          select: { id: true },
        });
        ids.push(created.id);
      }

      if (paid) {
        const totalCents = amounts.reduce((sum, cents) => sum + cents, 0);
        await updateBalanceForNormalTransaction(tx, account.id, calculateBalanceChange(totalCents / 100, isIncome, account.type));
        if (account.type === AccountType.CREDIT) await recalculateCreditCardLimit(tx, account.id);
      }

      return { installmentId, transactionIds: ids, amounts: amounts.map((cents) => cents / 100), dates: dates.map((d) => utcDayString(d)) };
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
}

/**
 * Get transaction by ID
 */
export async function getTransaction(transactionId: string) {
  const transaction = await prisma.transaction.findUnique({
    where: { id: transactionId },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      paidByPerson: { select: { id: true, name: true } },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    throw new NotFoundError('Transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...transaction,
    amount: transaction.amount.toNumber(),
    splits: transaction.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  };
}

/**
 * Get transaction with household verification
 */
export async function getTransactionWithHousehold(
  transactionId: string,
  householdId: string
) {
  const transaction = await prisma.transaction.findFirst({
    where: {
      id: transactionId,
      householdId,
    },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      paidByPerson: { select: { id: true, name: true } },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    throw new NotFoundError('Transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...transaction,
    amount: transaction.amount.toNumber(),
    splits: transaction.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  };
}

/**
 * Rows of the statement of an account: its own lines, plus the transfers it is the origin or the destination of.
 * The transfer branch only takes rows with no accountId: the older POST /accounts/transfer shape writes two rows, each
 * with accountId AND fromAccountId/toAccountId, and those are already found by the first branch (one per side).
 */
function accountStatementWhere(accountId: string): Prisma.TransactionWhereInput {
  return { OR: [{ accountId }, { type: TransactionType.TRANSFER, accountId: null, OR: [{ fromAccountId: accountId }, { toAccountId: accountId }] }] };
}

/**
 * What a transfer does to an account: negative when it is the origin, positive when it is the destination. The
 * older shape (one row per side, with accountId and a signed amount) keeps its own sign.
 */
function transferEffectOnAccount(
  t: { amount: Prisma.Decimal; accountId: string | null; fromAccountId: string | null; toAccountId: string | null },
  accountId: string
): number {
  const amount = t.amount.toNumber();
  if (t.accountId) return t.accountId === accountId ? amount : 0;
  if (t.fromAccountId === accountId) return -amount;
  if (t.toAccountId === accountId) return amount;
  return 0;
}

/**
 * List transactions with filters and cursor-based pagination
 */
export async function listTransactions(query: ListTransactionsQuery) {
  const {
    householdId,
    accountId,
    categoryName,
    type,
    month,
    monthFrom,
    monthTo,
    startDate,
    endDate,
    search,
    paid,
    cursor,
    limit,
  } = query;

  // A month means the planning month (reference month when set, else the month of the date); a range stays by date.
  const { AND: periodAndRaw, ...periodRest } = monthOrRangeWhere({ month, monthFrom, monthTo, startDate, endDate }) as { AND?: Prisma.TransactionWhereInput[] };
  const periodAnd = periodAndRaw ?? [];

  // Build where clause
  const where: Prisma.TransactionWhereInput = {
    householdId,
    // A transfer is stored once, with fromAccountId/toAccountId and no accountId: the statement of an account
    // includes it as the origin or as the destination (P36 L2). In an AND of its own so it never replaces the OR of
    // the search or the AND of the month filter.
    ...(accountId && { AND: [accountStatementWhere(accountId), ...periodAnd] }),
    ...(categoryName && { categoryName }),
    // Support TransactionType filter (TRANSFER, ALLOCATION, INCOME, EXPENSE)
    ...(type && {
      type: type as TransactionType,
    }),
    ...(!accountId && periodAnd.length > 0 && { AND: periodAnd }),
    ...periodRest,
    ...(paid !== undefined && { paid }),
    ...(search && {
      OR: [
        { description: { contains: search, mode: 'insensitive' } },
        { notes: { contains: search, mode: 'insensitive' } },
        // Busca por valor numérico
        ...(search.match(/[\d.,]/) ? (() => {
          // Remove caracteres não numéricos exceto ponto e vírgula
          const numericString = search.replace(/[^\d.,]/g, '');
          if (numericString) {
            // Normaliza vírgula para ponto
            const normalized = numericString.replace(',', '.');
            const parsed = parseFloat(normalized);
            if (!isNaN(parsed) && isFinite(parsed)) {
              const searchAmount = new Prisma.Decimal(parsed);
              // Busca tanto valores positivos quanto negativos (valor absoluto)
              return [
                { amount: { equals: searchAmount } },
                { amount: { equals: new Prisma.Decimal(-parsed) } },
              ];
            }
          }
          return [];
        })() : []),
      ],
    }),
  };

  // Get transactions with pagination
  const paginationArgs = buildPaginationArgs({ cursor, limit });
  const transactions = await prisma.transaction.findMany({
    where,
    ...paginationArgs,
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      paidByPerson: { select: { id: true, name: true } },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      // The statement still lists a settlement, marked so the screen can call it "Acerto recebido"
      settlement: { select: { id: true, personId: true, direction: true } },
    },
    orderBy: PAGINATED_TRANSACTION_ORDER,
  });

  // Get total count for the filters
  const total = await prisma.transaction.count({ where });
  // P48 01: how much of each purchase of the page was refunded (a few queries for the page, never one per row). P48 03:
  // an installment answers for the whole purchase (its series)
  const refunded = await refundFactsByPurchase(transactions.filter((t) => t.type === TransactionType.EXPENSE));

  // Convert Prisma.Decimal to number for JSON serialization
  const convertedTransactions = transactions.map(t => ({
    ...t,
    amount: t.amount.toNumber(),
    isSettlement: isSettlement(t),
    ...(t.type === TransactionType.EXPENSE && {
      refundedAmount: refunded.get(t.id)?.refunded ?? 0,
      refundableAmount: refundableOf(t, refunded.get(t.id)?.refunded ?? 0, refunded.get(t.id)?.total),
      purchaseTotal: refunded.get(t.id)?.total ?? t.amount.toNumber(),
    }),
    // Under an account filter a transfer row says what it did to that account (negative out, positive in)
    ...(accountId && t.type === TransactionType.TRANSFER ? { accountAmount: transferEffectOnAccount(t, accountId) } : {}),
    splits: t.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  }));

  return createPaginatedResponse(convertedTransactions, limit, total);
}

/**
 * Update transaction
 */
/** Server-side extras of an update (not part of the HTTP schema): the importer re-points the source of a row. */
export type InternalUpdateTransactionInput = UpdateTransactionInput & { sourceRef?: string | null };

/** Hooks of updateTransaction, both run inside the same database transaction as the update. */
export interface UpdateTransactionOptions {
  /**
   * Runs right after the row was locked and read again, before any balance is touched; throwing aborts the whole
   * update with nothing written (callers record external refs here).
   */
  beforeWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
  /** Runs after the row was written, still inside the transaction. */
  inTransaction?: (tx: Prisma.TransactionClient) => Promise<void>;
}
/** Kept for the callers that name the hooks type. */
export type UpdateTransactionHooks = UpdateTransactionOptions;

/** The row changed between the read and the lock in a way this update does not depend on: read again and retry. */
class StaleRowError extends Error {
  constructor() {
    super('The transaction changed meanwhile');
  }
}

const MAX_UPDATE_ATTEMPTS = 3;

/**
 * Postgres deadlock detected: two transactions locked rows (or accounts) in opposite orders; one was rolled back.
 * @prisma/adapter-pg 7.x raises a DriverAdapterError whose message is "deadlock detected" and whose SQLSTATE (40P01) is
 * in `cause.originalCode`; through a $queryRaw it is a P2010 with the same cause under `meta.driverAdapterError`. Older
 * layers put the code in `code`, `meta.code` or the message.
 */
export function isDeadlock(error: unknown): boolean {
  type Cause = { originalCode?: unknown; code?: unknown; originalMessage?: unknown };
  const e = (error ?? {}) as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: Cause } }; cause?: Cause; message?: unknown };
  const causes = [e.cause, e.meta?.driverAdapterError?.cause];
  const codes = [e.code, e.meta?.code, ...causes.flatMap((c) => [c?.originalCode, c?.code])];
  const texts = [e.message, ...causes.map((c) => c?.originalMessage)].filter((m): m is string => typeof m === 'string');
  return codes.includes('40P01') || texts.some((m) => m.includes('40P01') || m.includes('deadlock detected'));
}

/**
 * Update a transaction and adjust balances. The row is locked (SELECT ... FOR UPDATE) inside the database transaction
 * and read again: when it still is what this call read, the update goes on; when someone changed it, the update
 * answers 409 only if what changed is what this call intends to change or depends on to move money (the account, the
 * amount or the type when the request sets them); any other concurrent change (a description, a note, a paid flag
 * already set) just makes the call read the row again and apply its update on top, so independent PATCHes all apply.
 * A deadlock between two moves that cross (A to B and B to A) rolls one back: it is retried like a stale read.
 */
export async function updateTransaction(
  transactionId: string,
  householdId: string,
  input: InternalUpdateTransactionInput,
  options: UpdateTransactionOptions = {}
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await updateTransactionOnce(transactionId, householdId, input, options);
    } catch (error) {
      // P48 09: two "Já recebi" at once on the same event (unique index) is the same 409
      if (!(error instanceof StaleRowError) && !isDeadlock(error)) throw asPayrollEventConflict(error);
      if (attempt >= MAX_UPDATE_ATTEMPTS) {
        throw new CodedError('TRANSACTION_BUSY', 'A transação está sendo alterada por outra pessoa; tente de novo.');
      }
    }
  }
}

async function updateTransactionOnce(
  transactionId: string,
  householdId: string,
  input: InternalUpdateTransactionInput,
  options: UpdateTransactionOptions
) {
  const existingTransaction = await prisma.transaction.findFirst({
    where: { id: transactionId, householdId },
  });

  if (!existingTransaction) {
    throw new NotFoundError('Transaction');
  }

  // The payment of a card invoice is edited through the payment code (P30), never as a plain expense
  const editedPaymentCardId = isInvoicePayment(existingTransaction) ? invoicePaymentCardId(existingTransaction) : null;
  if (editedPaymentCardId && existingTransaction.accountId && existingTransaction.type !== TransactionType.TRANSFER) {
    const card = await prisma.account.findFirst({ where: { id: editedPaymentCardId, householdId, type: AccountType.CREDIT }, select: { id: true } });
    if (card) {
      return await updateInvoicePayment(transactionId, householdId, editedPaymentCardId, input, options);
    }
  }
  // Nor can a plain row become a payment here: that would move no money on the card
  if (input.attachmentUrl && isInvoicePayment({ attachmentUrl: input.attachmentUrl }) && input.attachmentUrl !== existingTransaction.attachmentUrl) {
    throw new CodedError('INVOICE_PAYMENT_BY_PAY_ROUTE', PAYMENT_ONLY_BY_PAY_ROUTE);
  }

  // Money moved to or from a savings of a goal: the amount and the account come from the bank line
  if (isSavingsTransfer(existingTransaction)) {
    const newAmount = input.amount !== undefined && input.amount !== existingTransaction.amount.toNumber();
    if (newAmount || input.accountId || input.paid === false) {
      throw new CodedError('TRANSACTION_SAVINGS_MOVE_LOCKED', 'The amount and the account of a savings move cannot be edited');
    }
  }

  // Validate new account if provided (and different from current)
  if (input.accountId && input.accountId !== existingTransaction.accountId) {
    const account = await prisma.account.findFirst({
      where: { id: input.accountId, householdId, isActive: true },
    });
    if (!account) {
      throw new NotFoundError('Account');
    }
  }
  // Note: If accountId is null (account was deleted), we allow it - transaction remains but won't affect any account balance

  // CategoryName is validated by Zod schema, no need to check in database

  // Validate type change: cannot change between TRANSFER/ALLOCATION and INCOME/EXPENSE
  if (input.type) {
    const existingType = existingTransaction.type;
    const isExistingInternal = existingType === TransactionType.TRANSFER || existingType === TransactionType.ALLOCATION;
    const isNewInternal = input.type === TransactionType.TRANSFER || input.type === TransactionType.ALLOCATION;
    
    if (isExistingInternal !== isNewInternal) {
      throw new CodedError('TRANSACTION_TYPE_CHANGE_NOT_ALLOWED', 'Cannot change transaction type between internal operations (TRANSFER/ALLOCATION) and income/expense (INCOME/EXPENSE)');
    }
  }

  // Reference month: only INCOME/EXPENSE rows carry one, and it stays within 24 months of the (new) date
  {
    const finalType = input.type ?? existingTransaction.type;
    const finalCompetence = input.competenceMonth !== undefined ? input.competenceMonth : existingTransaction.competenceMonth;
    assertValidCompetence(finalCompetence ?? null, finalType, input.date ?? existingTransaction.date);
  }

  // Refund marker: only INCOME rows carry it; turning the row into an expense takes it off
  const finalTypeForRefund = input.type ?? existingTransaction.type;
  const finalRefund = input.isRefund ?? (finalTypeForRefund === TransactionType.INCOME ? existingTransaction.isRefund : false);
  assertValidRefund(finalRefund, finalTypeForRefund);
  // P48 01: the purchase of a refund. A link sent on a row that will not be a refund is refused; a row that stops being a
  // refund without naming the link loses it (only a refund carries one). The ceiling is checked under the lock below.
  assertRefundLinkShape(input.refundOfTransactionId, finalTypeForRefund, finalRefund);
  const isStillRefund = finalTypeForRefund === TransactionType.INCOME && finalRefund;
  const finalRefundOf = !isStillRefund
    ? null
    : input.refundOfTransactionId !== undefined
      ? input.refundOfTransactionId
      : existingTransaction.refundOfTransactionId;
  const refundLinkChanged = finalRefundOf !== existingTransaction.refundOfTransactionId;

  // P48 09, "Já recebi": the row (as it will be) covers an event of an employment. Checked before the database transaction;
  // the event is locked and checked free inside it (payroll-event-link.ts)
  let payrollLaunch: PayrollEventLaunch | null = null;
  if (input.payrollEvent) {
    assertPlainIncomeForPayrollEvent({
      type: input.type ?? existingTransaction.type,
      isRefund: isStillRefund,
      recurringTransactionId: input.recurringTransactionId !== undefined ? input.recurringTransactionId : existingTransaction.recurringTransactionId,
    });
    payrollLaunch = await preparePayrollEventLaunch(householdId, input.payrollEvent);
  }

  // Calculate balance adjustments
  const oldAmount = existingTransaction.amount.toNumber();
  const newAmount = input.amount ?? oldAmount;
  const oldAccountId = existingTransaction.accountId;
  const newAccountId = input.accountId ?? oldAccountId;
  const oldPaid = existingTransaction.paid !== false; // undefined or true = paid
  const newPaid = input.paid !== undefined ? input.paid : oldPaid;
  const accountChanged = newAccountId !== oldAccountId;
  const amountChanged = newAmount !== oldAmount;
  const paidChanged = oldPaid !== newPaid;
  const oldCategoryName = input.categoryName ?? existingTransaction.categoryName ?? CategoryName.OTHER_EXPENSES;
  const newCategoryName = input.categoryName ?? oldCategoryName;
  const oldType = existingTransaction.type;
  const newType = input.type ?? oldType;
  const typeChanged = newType !== oldType;
  const oldIsIncome = oldType === TransactionType.INCOME;
  const newIsIncome = newType === TransactionType.INCOME;

  // Get account types for balance calculation
  let oldAccountType: string | null = null;
  let newAccountType: string | null = null;
  if (oldAccountId) {
    const oldAccount = await prisma.account.findUnique({ where: { id: oldAccountId }, select: { type: true } });
    oldAccountType = oldAccount?.type || null;
  }
  if (newAccountId && newAccountId !== oldAccountId) {
    const newAccount = await prisma.account.findUnique({ where: { id: newAccountId }, select: { type: true } });
    newAccountType = newAccount?.type || null;
  } else if (newAccountId) {
    newAccountType = oldAccountType;
  }

  // Update transaction and adjust balances
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (input.categoryName) await lockCustomCategory(tx, householdId, input.categoryName);
    // Lock the row and read it again: what the balance math below uses must be what is stored now.
    await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE`;
    const fresh = await tx.transaction.findFirst({ where: { id: transactionId, householdId } });
    if (!fresh) throw new NotFoundError('Transaction');
    const unchanged =
      fresh.accountId === existingTransaction.accountId &&
      fresh.type === existingTransaction.type &&
      fresh.paid === existingTransaction.paid &&
      fresh.categoryName === existingTransaction.categoryName &&
      fresh.amount.equals(existingTransaction.amount);
    if (!unchanged) {
      const intentChanged =
        (input.accountId !== undefined && fresh.accountId !== existingTransaction.accountId) ||
        (input.amount !== undefined && !fresh.amount.equals(existingTransaction.amount)) ||
        (input.type !== undefined && fresh.type !== existingTransaction.type);
      if (intentChanged) {
        throw new CodedError('TRANSACTION_CHANGED_ELSEWHERE', 'A transação foi alterada por outra pessoa; recarregue e tente de novo.');
      }
      throw new StaleRowError();
    }
    // Two moves that cross (A to B and B to A) would lock the two accounts in opposite orders: always take them by id.
    if (accountChanged && oldAccountId && newAccountId) {
      await lockAccountsInOrder(tx, [oldAccountId, newAccountId]);
    }
    await options.beforeWrite?.(tx);
    if (payrollLaunch) await lockPayrollEventInTx(tx, householdId, payrollLaunch, transactionId);
    if (finalRefundOf && (refundLinkChanged || amountChanged)) {
      await assertRefundFitsInTx(tx, { householdId, purchaseId: finalRefundOf, amount: newAmount, refundId: transactionId });
    }
    // P48 02: a purchase with linked refunds (its row is locked above) keeps being a purchase and keeps its amount at or
    // above what was refunded
    if (oldType === TransactionType.EXPENSE && (amountChanged || typeChanged)) {
      await assertPurchaseKeepsRefundsInTx(tx, { purchaseId: transactionId, amount: newAmount, staysPurchase: newType === TransactionType.EXPENSE });
    }

    // Case 1: Type changed (INCOME <-> EXPENSE) - need to reverse old balance and apply new balance
    // This handles type change alone or with other changes
    if (typeChanged && oldAccountId && oldAccountType && oldCategoryName) {
      // Reverse old balance if it was paid
      if (oldPaid) {
        const reverseChange = -calculateBalanceChange(oldAmount, oldIsIncome, oldAccountType);
        await updateBalanceForNormalTransaction(tx, oldAccountId, reverseChange);
      }
      
      // Apply new balance if it should be paid
      if (newPaid) {
        // Use new account if changed, otherwise use old account
        const finalAccountId = accountChanged ? (newAccountId || oldAccountId) : oldAccountId;
        const finalAccountType = accountChanged ? (newAccountType || oldAccountType) : oldAccountType;
        const finalAmount = amountChanged ? newAmount : oldAmount;
        if (finalAccountId && finalAccountType) {
          const balanceChange = calculateBalanceChange(finalAmount, newIsIncome, finalAccountType);
          await updateBalanceForNormalTransaction(tx, finalAccountId, balanceChange);
        }
      }
    }
    // Case 2: Only paid status changed (no amount, account, or type change)
    else if (paidChanged && !amountChanged && !accountChanged && !typeChanged && oldAccountId && oldAccountType && oldCategoryName) {
      if (oldPaid && !newPaid) {
        const reverseChange = -calculateBalanceChange(oldAmount, oldIsIncome, oldAccountType);
        await updateBalanceForNormalTransaction(tx, oldAccountId, reverseChange);
      } else if (!oldPaid && newPaid) {
        const balanceChange = calculateBalanceChange(oldAmount, oldIsIncome, oldAccountType);
        await updateBalanceForNormalTransaction(tx, oldAccountId, balanceChange);
      }
    }
    // Case 3: Account changed (no type change)
    else if (accountChanged && !typeChanged) {
      if (oldPaid && oldAccountId && oldAccountType && oldCategoryName) {
        const reverseChange = -calculateBalanceChange(oldAmount, oldIsIncome, oldAccountType);
        await updateBalanceForNormalTransaction(tx, oldAccountId, reverseChange);
      }
      if (newPaid && newAccountId && newAccountType && newCategoryName) {
        const balanceChange = calculateBalanceChange(newAmount, oldIsIncome, newAccountType);
        await updateBalanceForNormalTransaction(tx, newAccountId, balanceChange);
      }
    }
    // Case 4: Amount changed (no account or type change)
    else if (amountChanged && !accountChanged && !typeChanged && oldAccountId && oldAccountType && oldCategoryName) {
      if (oldPaid && newPaid) {
        const oldBalanceChange = calculateBalanceChange(oldAmount, oldIsIncome, oldAccountType);
        const newBalanceChange = calculateBalanceChange(newAmount, oldIsIncome, oldAccountType);
        const difference = newBalanceChange - oldBalanceChange;
        if (difference !== 0) {
          await updateBalanceForNormalTransaction(tx, oldAccountId, difference);
        }
      } else if (oldPaid && !newPaid) {
        const reverseChange = -calculateBalanceChange(oldAmount, oldIsIncome, oldAccountType);
        await updateBalanceForNormalTransaction(tx, oldAccountId, reverseChange);
      } else if (!oldPaid && newPaid) {
        const balanceChange = calculateBalanceChange(newAmount, oldIsIncome, oldAccountType);
        await updateBalanceForNormalTransaction(tx, oldAccountId, balanceChange);
      }
    }

    // Update transaction
    const transaction = await tx.transaction.update({
      where: { id: transactionId },
      data: {
        ...(input.accountId && { accountId: input.accountId }),
        ...(input.categoryName && { categoryName: input.categoryName }),
        ...(input.type && { type: input.type }), // Update type if provided
        ...(input.amount !== undefined && { amount: new Prisma.Decimal(input.amount) }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.date && { date: input.date }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.paid !== undefined && { paid: input.paid }),
        ...(input.recurringTransactionId !== undefined && { recurringTransactionId: input.recurringTransactionId }),
        ...(input.installmentId !== undefined && { installmentId: input.installmentId }),
        ...(input.installmentNumber !== undefined && { installmentNumber: input.installmentNumber }),
        ...(input.totalInstallments !== undefined && { totalInstallments: input.totalInstallments }),
        // The payment link follows the text: a changed or cleared attachment changes the columns with it
        ...(input.attachmentUrl !== undefined && { attachmentUrl: input.attachmentUrl, ...invoicePaymentColumnsFromTag(input.attachmentUrl) }),
        ...(input.sourceRef !== undefined && { sourceRef: input.sourceRef }),
        ...(input.competenceMonth !== undefined && { competenceMonth: input.competenceMonth }),
        ...(finalRefund !== existingTransaction.isRefund && { isRefund: finalRefund }),
        ...(refundLinkChanged && { refundOfTransactionId: finalRefundOf }),
        ...(input.payrollEvent === null && payrollEventCleared(existingTransaction)),
        ...(payrollLaunch && { payrollEmploymentId: payrollLaunch.employmentId, payrollEventKey: payrollLaunch.key, plannedAmount: new Prisma.Decimal(payrollLaunch.plannedCents).div(100) }),
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    if (options.inTransaction) await options.inTransaction(tx);

    // Recalculate credit card limit if transaction is on a credit card
    if (transaction.account?.type === AccountType.CREDIT) {
      await recalculateCreditCardLimit(tx, transaction.account.id);
    }
    // A row that left a credit card frees its limit there too.
    if (accountChanged && oldAccountId && oldAccountType === AccountType.CREDIT) {
      await recalculateCreditCardLimit(tx, oldAccountId);
    }

    return transaction;
  });

  // If transaction was marked as paid and it's from a recurring transaction on a credit card,
  // automatically process the recurring transaction for the next few months
  if (paidChanged && !oldPaid && newPaid && result.recurringTransactionId && result.account?.type === AccountType.CREDIT) {
    try {
      const recurring = await prisma.recurringTransaction.findUnique({
        where: { id: result.recurringTransactionId },
        include: { account: true },
      });

      if (recurring && recurring.isActive) {
        // Process recurring transactions for the next 6 months (or until endDate if sooner)
        const transactionDate = new Date(result.date);
        transactionDate.setHours(0, 0, 0, 0);
        const maxIterations = 6; // Process up to 6 future occurrences
        let iterationsProcessed = 0;
        
        // Start from the next occurrence after the current transaction date
        let currentDate = new Date(transactionDate);
        
        // Calculate next date based on frequency
        switch (recurring.frequency) {
          case 'DAILY':
            currentDate.setDate(currentDate.getDate() + 1);
            break;
          case 'WEEKLY':
            currentDate.setDate(currentDate.getDate() + 7);
            break;
          case 'BIWEEKLY':
            currentDate.setDate(currentDate.getDate() + 14);
            break;
          case 'MONTHLY':
            currentDate.setMonth(currentDate.getMonth() + 1);
            break;
          case 'YEARLY':
            currentDate.setFullYear(currentDate.getFullYear() + 1);
            break;
        }
        currentDate.setHours(0, 0, 0, 0);

        while (iterationsProcessed < maxIterations) {
          // Check if we've passed the end date
          if (recurring.endDate) {
            const endDate = new Date(recurring.endDate);
            endDate.setHours(0, 0, 0, 0);
            if (currentDate > endDate) {
              break;
            }
          }

          // Check if transaction for this date already exists
          const existingTransaction = await prisma.transaction.findFirst({
            where: {
              householdId,
              recurringTransactionId: recurring.id,
              date: currentDate,
            },
          });

          // Only process if transaction doesn't exist yet
          if (!existingTransaction) {
            try {
              await executeRecurringTransaction(recurring.id, householdId, { date: currentDate });
              iterationsProcessed++;
            } catch (error) {
              // If error occurs, stop processing (might be duplicate or other issue)
              break;
            }
          }

          // Calculate next date based on frequency
          switch (recurring.frequency) {
            case 'DAILY':
              currentDate.setDate(currentDate.getDate() + 1);
              break;
            case 'WEEKLY':
              currentDate.setDate(currentDate.getDate() + 7);
              break;
            case 'BIWEEKLY':
              currentDate.setDate(currentDate.getDate() + 14);
              break;
            case 'MONTHLY':
              currentDate.setMonth(currentDate.getMonth() + 1);
              break;
            case 'YEARLY':
              currentDate.setFullYear(currentDate.getFullYear() + 1);
              break;
          }
          currentDate.setHours(0, 0, 0, 0);
        }
      }
    } catch (error) {
      // Don't fail the transaction update if recurring processing fails
      // Log error but continue
      console.error('Error processing recurring transactions for credit card:', error);
    }
  }

  // Convert Prisma.Decimal to number for JSON serialization
  const convertedResult = {
    ...result,
    amount: result.amount.toNumber(),
  };

  // Check budget thresholds and create notifications if needed (async, don't block)
  // Only check for expense transactions with a category that are paid
  // The purchase left its old category, date or month, or got cheaper: the alerts of the old place follow
  await refreshAlertsFor(householdId, [existingTransaction]);
  const finalCategoryName = newCategoryName;
  const finalTransactionType = getCategoriesByType(CategoryType.INCOME).includes(finalCategoryName as any)
    ? TransactionType.INCOME
    : TransactionType.EXPENSE;
  
  if (finalTransactionType === TransactionType.EXPENSE && finalCategoryName && newPaid) {
    try {
      const { checkBudgetThresholds } = await import('../notifications/budget-notifications.service.js');
      const transactionDate = input.date ? new Date(input.date) : existingTransaction.date;
      await checkBudgetThresholds(
        householdId,
        finalCategoryName,
        transactionDate,
        newAmount,
        finalTransactionType,
        input.competenceMonth !== undefined ? input.competenceMonth : existingTransaction.competenceMonth
      );
    } catch (error) {
      // Log error but don't fail transaction update if notification fails
      console.error('[updateTransaction] Error checking budget thresholds:', error);
    }
  }
  // And the alerts of the place it is now in, when the amount went down
  await refreshAlertsFor(householdId, [{ type: finalTransactionType, categoryName: finalCategoryName, date: input.date ? new Date(input.date) : existingTransaction.date, competenceMonth: input.competenceMonth !== undefined ? input.competenceMonth : existingTransaction.competenceMonth }]);

  return convertedResult;
}

/**
 * Delete transaction and revert account balance
 */
export interface DeleteTransactionOptions {
  /**
   * Runs first inside the database transaction of a plain income/expense delete; throwing aborts the delete with
   * nothing written (used by callers that must recheck something under the same transaction, e.g. shares).
   */
  guard?: (tx: Prisma.TransactionClient) => Promise<void>;
  /**
   * Run inside this open database transaction instead of opening one (a caller that deletes several rows as one unit,
   * e.g. a whole series of installments). Reads go through it too, so the rows already deleted by the caller are gone.
   */
  tx?: Prisma.TransactionClient;
  /**
   * P48 02: what to do with the refunds linked to the row (a purchase). `ask` refuses when it has any (the single DELETE
   * route, so the screen asks); `delete` deletes them too, each through this same code (balance, limit, invoice);
   * `keep` (the default, as before ticket 02) leaves them as loose refunds (ON DELETE SET NULL).
   */
  refunds?: RefundsOnDelete;
}

/** The part of an expense row the budget alerts depend on: its category, date and planning month. */
type AlertSpot = { type?: string | null; categoryName?: string | null; date: Date; competenceMonth?: string | null };

/**
 * After a purchase is deleted, edited or moved to another category, brings the budget alerts of the places it left (and
 * the ones it reached) in line with the new spending. Never fails the operation: the alert is a courtesy.
 */
async function refreshAlertsFor(householdId: string, spots: AlertSpot[]): Promise<void> {
  const seen = new Set<string>();
  for (const spot of spots) {
    if (spot.type !== TransactionType.EXPENSE || !spot.categoryName) continue;
    const key = `${spot.categoryName}|${spot.competenceMonth ?? spot.date.toISOString().slice(0, 7)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const { refreshBudgetAlerts } = await import('../notifications/budget-notifications.service.js');
      await refreshBudgetAlerts(householdId, spot.categoryName, spot.date, spot.competenceMonth ?? null);
    } catch (error) {
      console.error('[refreshAlertsFor] Error refreshing budget alerts:', error);
    }
  }
}

export async function deleteTransaction(transactionId: string, householdId: string, options: DeleteTransactionOptions = {}) {
  try {
    // Inside the caller's database transaction the row is still there for a fresh read: the caller refreshes after it commits
    const spot = options.tx ? null : await prisma.transaction.findFirst({ where: { id: transactionId, householdId }, select: { type: true, categoryName: true, date: true, competenceMonth: true } });
    const result = await deleteTransactionRow(transactionId, householdId, options);
    if (spot) await refreshAlertsFor(householdId, [spot]);
    return result;
  } catch (error) {
    // The row was read, then deleted by someone else (a series delete, another tab) before this delete ran: Prisma's P2025
    // ("record to delete does not exist"). It is the same "not there" as the read finding nothing: 404, not a 500.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') throw new NotFoundError('Transaction');
    throw error;
  }
}

async function deleteTransactionRow(transactionId: string, householdId: string, options: DeleteTransactionOptions) {
  // Inside the caller's database transaction there is no retry: a deadlock aborts the caller's whole transaction
  if (options.tx) return deleteLockedRow(options.tx, transactionId, householdId, options);
  // A deadlock rolls this transaction back with nothing written: run it again, as updateTransaction does
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction((tx: Prisma.TransactionClient) => deleteLockedRow(tx, transactionId, householdId, options));
    } catch (error) {
      if (!isDeadlock(error)) throw error;
      if (attempt >= MAX_UPDATE_ATTEMPTS) {
        throw new CodedError('TRANSACTION_BUSY', 'A transação está sendo alterada por outra pessoa; tente de novo.');
      }
    }
  }
}

/** A transfer with only one account: the other side is a savings of the bank (captures.savings.ts), maybe already removed. */
function isSavingsTransfer(t: { type: string; fromAccountId: string | null; toAccountId: string | null }): boolean {
  return t.type === TransactionType.TRANSFER && !t.fromAccountId !== !t.toAccountId;
}

/**
 * The whole delete, in one database transaction. Same lock order as updateTransaction: the row first (SELECT ... FOR
 * UPDATE, then read under the lock, so the balance math uses what is stored now), then the accounts, several of them
 * in id order. A delete used to revert the account before touching the row, the opposite order of an update of the
 * same row, and two crossed transfers deleted together took their two accounts in opposite orders.
 */
async function deleteLockedRow(tx: Prisma.TransactionClient, transactionId: string, householdId: string, options: DeleteTransactionOptions) {
  await tx.$queryRaw`SELECT id FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE`;
  const transaction = await tx.transaction.findFirst({
    where: { id: transactionId, householdId },
    include: {
      account: {
        select: { type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    throw new NotFoundError('Transaction');
  }

  // P48 02: the refunds linked to this purchase go first when asked to (or the delete is refused when nobody said what to
  // do with them); kept ones become loose refunds through the foreign key
  const refundIds = await refundsToDeleteWithPurchase(tx, transactionId, householdId, options.refunds ?? 'keep');
  for (const refundId of refundIds) await deleteLockedRow(tx, refundId, householdId, {});

  // The payment of a card invoice is not a plain expense: deleting it is the same as undoing it (P30), so the money
  // also returns to the card and its limit, through the same code as the undo route.
  const paymentCardId = isInvoicePayment(transaction) ? invoicePaymentCardId(transaction) : null;
  if (paymentCardId && transaction.accountId && transaction.type !== TransactionType.TRANSFER) {
    // An inactive card too: the payment is taken back the same way, so the card and its limit get the money back
    const card = await tx.account.findFirst({ where: { id: paymentCardId, householdId, type: AccountType.CREDIT }, select: { id: true } });
    if (card) {
      await options.guard?.(tx);
      await reverseInvoicePayment(tx, transaction, paymentCardId);
      return;
    }
  }

  // Delete transaction and revert balance
  // For TRANSFER and ALLOCATION, use BalanceService to revert
  // For INCOME/EXPENSE, use calculateBalanceChange
  const wasPaid = transaction.paid !== false; // undefined or true = paid
  const transactionType = transaction.type || TransactionType.INCOME; // Default to INCOME for legacy transactions
  const isSplit = transaction.isSplit === true && transaction.splits && transaction.splits.length > 0;
  
  if (wasPaid) {
    if (isSavingsTransfer(transaction)) {
      // Money moved to or from a savings (captures.savings.ts): the account gets it back and the draft waits again
      const accountId = transaction.fromAccountId ?? transaction.toAccountId;
      if (accountId) {
        await lockAccountsInOrder(tx, [accountId]);
        await updateBalanceForNormalTransaction(tx, accountId, (transaction.fromAccountId ? 1 : -1) * transaction.amount.toNumber());
      }
      await tx.capturedNotification.updateMany({ where: { householdId, transactionId }, data: { status: 'PENDING', transactionId: null } });
      await tx.transaction.delete({ where: { id: transactionId } });
    } else if (transactionType === TransactionType.TRANSFER && transaction.fromAccountId && transaction.toAccountId) {
      // Reverse transfer: move balance back. Two crossed transfers deleted together: the two accounts in id order
      await lockAccountsInOrder(tx, [transaction.fromAccountId, transaction.toAccountId]);
      await applyTransfer(tx, transaction.toAccountId!, transaction.fromAccountId!, transaction.amount.toNumber());
      await tx.transaction.delete({ where: { id: transactionId } });
    } else if (transactionType === TransactionType.ALLOCATION && transaction.accountId && transaction.relatedEntityId) {
      // Reverse allocation: move from allocated back to available
      const amount = Math.abs(transaction.amount.toNumber()); // Allocation amount is positive
      await lockAccountsInOrder(tx, [transaction.accountId, transaction.relatedEntityId]);
      await applyDeallocation(tx, transaction.accountId!, transaction.relatedEntityId!, amount);
      await recalculateCreditCardLimit(tx, transaction.relatedEntityId!);
      await tx.transaction.delete({ where: { id: transactionId } });
    } else if (isSplit && transaction.categoryName) {
      // Split transaction: revert balances for each participant's personal account
      // Find individual split transactions in personal households
      // They have notes containing "Split da transação {transactionId}"
      const splitNotePattern = `Split da transação ${transactionId}`;
      const splitTransactions = await tx.transaction.findMany({
        where: {
          notes: {
            contains: splitNotePattern,
          },
        },
        include: {
          account: {
            select: { type: true },
          },
        },
      });

      await lockAccountsInOrder(tx, splitTransactions.flatMap((t) => (t.accountId ? [t.accountId] : [])));

      // Revert balance for each participant's account
      for (const splitTransaction of splitTransactions) {
        if (splitTransaction.accountId && splitTransaction.account && splitTransaction.categoryName) {
          const isInc = splitTransaction.type === TransactionType.INCOME;
          const reverseChange = -calculateBalanceChange(
            splitTransaction.amount.toNumber(),
            isInc,
            splitTransaction.account.type
          );
          
          // Revert the balance using the helper function
          await updateBalanceForNormalTransaction(tx, splitTransaction.accountId, reverseChange);
          
          // Recalculate credit card limit if it's a credit card
          if (splitTransaction.account.type === AccountType.CREDIT) {
            await recalculateCreditCardLimit(tx, splitTransaction.accountId);
          }
          
          // Delete the individual split transaction
          await tx.transaction.delete({ where: { id: splitTransaction.id } });
        }
      }

      // Delete TransactionSplit records
      await tx.transactionSplit.deleteMany({
        where: { transactionId },
      });

      // Delete the main transaction
      await tx.transaction.delete({ where: { id: transactionId } });
    } else if (transaction.accountId && transaction.account && transaction.categoryName) {
      // Regular INCOME/EXPENSE transaction
      const isInc = transaction.type === TransactionType.INCOME;
      const reverseChange = -calculateBalanceChange(
        transaction.amount.toNumber(),
        isInc,
        transaction.account.type
      );
      await options.guard?.(tx);
      if (transaction.accountId) {
        await updateBalanceForNormalTransaction(tx, transaction.accountId, reverseChange);
        if (transaction.account && transaction.account.type === AccountType.CREDIT) {
          await recalculateCreditCardLimit(tx, transaction.accountId);
        }
      }
      await tx.transaction.delete({ where: { id: transactionId } });
    } else {
      // Just delete if no account or category
      await options.guard?.(tx);
      // Delete TransactionSplit records if they exist
      if (isSplit) {
        await tx.transactionSplit.deleteMany({
          where: { transactionId },
        });
      }
      await tx.transaction.delete({ where: { id: transactionId } });
    }
  } else {
    // Just delete if it wasn't paid (no balance to revert)
    await options.guard?.(tx);
    // Delete TransactionSplit records if they exist
    if (isSplit) {
      await tx.transactionSplit.deleteMany({
        where: { transactionId },
      });
    }
    await tx.transaction.delete({ where: { id: transactionId } });
  }
}

/**
 * Delete a whole series of installments, or from installment number N on, in ONE database transaction (P31 L4b):
 * each row goes through the same code as the single delete (balance, limit, divisions between people, invoice
 * payments), so either every row is gone or none is. The card rows are locked first (in id order), like the purchase.
 * Answers 404 when the household has no such series (or no installment from that number on).
 * P48 03: the refunds linked to the installments that go follow `refunds`, like the single delete of ticket 02: `ask`
 * refuses (409 TRANSACTION_PURCHASE_HAS_REFUNDS with the count) when there are any, `delete` deletes them first in the
 * same database transaction, `keep` (the default of internal callers) leaves them as loose refunds.
 */
export async function deleteInstallmentSeries(
  installmentId: string,
  householdId: string,
  options: { fromNumber?: number; refunds?: RefundsOnDelete } = {},
) {
  let spots: AlertSpot[] = [];
  const result = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      const where = { householdId, installmentId, ...(options.fromNumber !== undefined ? { installmentNumber: { gte: options.fromNumber } } : {}) };
      const found = await tx.transaction.findMany({ where, select: { id: true } });
      // The same lock order as a single delete and an update: the rows first (in id order), then the accounts. Read
      // again under the lock: an installment deleted meanwhile by a single delete is no longer part of the series.
      const ids = found.map((r) => r.id).sort();
      if (ids.length > 0) await tx.$queryRaw`SELECT id FROM transactions WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
      const rows = await tx.transaction.findMany({
        where,
        select: { id: true, accountId: true, type: true, categoryName: true, date: true, competenceMonth: true },
        orderBy: [{ installmentNumber: 'asc' }, { id: 'asc' }],
      });
      if (rows.length === 0) throw new NotFoundError('Installments');
      await lockAccountsInOrder(tx, rows.flatMap((r) => (r.accountId ? [r.accountId] : [])));
      const refunds = await refundsOfSeriesToDelete(tx, rows.map((r) => r.id), householdId, options.refunds ?? 'keep');
      for (const refund of refunds) await deleteTransaction(refund.id, householdId, { tx });
      for (const row of rows) await deleteTransaction(row.id, householdId, { tx });
      spots = [...rows, ...refunds];
      return { installmentId, deletedIds: rows.map((r) => r.id), deletedRefundIds: refunds.map((r) => r.id) };
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  await refreshAlertsFor(householdId, spots);
  return result;
}

/** P48 03: the refunds linked to the installments of a series being deleted, by the choice of the caller (see above). */
async function refundsOfSeriesToDelete(tx: Prisma.TransactionClient, installmentIds: string[], householdId: string, choice: RefundsOnDelete) {
  if (choice === 'keep') return [];
  const refunds = await tx.transaction.findMany({
    where: { householdId, refundOfTransactionId: { in: installmentIds } },
    select: { id: true, accountId: true, type: true, categoryName: true, date: true, competenceMonth: true },
    orderBy: { id: 'asc' },
  });
  if (refunds.length > 0 && choice === 'ask') {
    throw new CodedError('TRANSACTION_PURCHASE_HAS_REFUNDS', 'This purchase has linked refunds: say whether to delete them too or keep them (refunds=delete|keep)', {
      count: refunds.length,
    });
  }
  return refunds;
}

/**
 * Batch create transactions
 */
export async function batchCreateTransactions(input: BatchCreateTransactionsInput) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new CodedError('HOUSEHOLD_REQUIRED', 'householdId is required');
  }
  const householdId = input.householdId;

  const { transactions: transactionsData } = input;

  // Verify all accounts
  const accountIds = [...new Set(transactionsData.map((t: { accountId: string }) => t.accountId))];

  const accounts = await prisma.account.findMany({
    where: { id: { in: accountIds }, householdId, isActive: true },
  });

  if (accounts.length !== accountIds.length) {
    throw new CodedError('TRANSACTION_BATCH_UNKNOWN_ACCOUNT', 'One or more accounts not found');
  }

  // Resolve type (and isIncome) for each row: from custom categories or system enum
  const customIds = transactionsData
    .map((t: { categoryName: string }) => t.categoryName)
    .filter((cn: string) => isCustomCategoryName(cn))
    .map((cn: string) => toCustomCategoryId(cn)!);
  const customCats = customIds.length
    ? await prisma.category.findMany({ where: { id: { in: customIds }, householdId }, select: { id: true, type: true } })
    : [];
  const customTypeMap = new Map(customCats.map((c) => [toCustomCategoryName(c.id), c.type]));

  function isIncomeForCategory(categoryName: string): boolean {
    const ct = customTypeMap.get(categoryName);
    if (ct) return ct === CategoryType.INCOME;
    return getCategoriesByType(CategoryType.INCOME).includes(categoryName as any);
  }

  // Calculate balance changes per account (only for paid transactions)
  const accountMap = new Map<string, string>();
  accounts.forEach((acc: { id: string; type: string }) => accountMap.set(acc.id, acc.type));

  const balanceChanges = new Map<string, number>();
  for (const t of transactionsData) {
    const isPaid = t.paid !== undefined ? t.paid : true;
    if (isPaid) {
      const accountType = accountMap.get(t.accountId);
      if (accountType) {
        const isInc = isIncomeForCategory(t.categoryName);
        const change = calculateBalanceChange(t.amount, isInc, accountType);
        const current = balanceChanges.get(t.accountId) || 0;
        balanceChanges.set(t.accountId, current + change);
      }
    }
  }

  // Execute batch creation
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Every distinct custom category is share-locked (ids sorted: a stable lock order) and must still exist.
    const customNames = [...new Set(transactionsData.map((t: { categoryName: string }) => t.categoryName).filter((n: string) => isCustomCategoryName(n)))].sort() as string[];
    for (const name of customNames) await lockCustomCategory(tx, householdId, name);
    const created = await tx.transaction.createMany({
      data: transactionsData.map((t: { accountId: string; categoryName: string; amount: number; description?: string; date: Date; notes?: string; paid: boolean; recurringTransactionId?: string; installmentId?: string; installmentNumber?: number; totalInstallments?: number; sourceRef?: string }) => {
        const isInc = isIncomeForCategory(t.categoryName);
        return {
          householdId,
          type: isInc ? TransactionType.INCOME : TransactionType.EXPENSE,
          accountId: t.accountId,
          categoryName: t.categoryName,
          amount: new Prisma.Decimal(t.amount),
          description: t.description,
          date: t.date,
          notes: t.notes,
          paid: t.paid !== undefined ? t.paid : true,
          ...(t.recurringTransactionId && { recurringTransactionId: t.recurringTransactionId }),
          ...(t.installmentId && { installmentId: t.installmentId }),
          ...(t.installmentNumber && { installmentNumber: t.installmentNumber }),
          ...(t.totalInstallments && { totalInstallments: t.totalInstallments }),
          ...(t.sourceRef && { sourceRef: t.sourceRef }),
        };
      }),
    });

    // Update all account balances (only for paid transactions)
    // Use centralized balance update function to ensure consistency
    if (balanceChanges.size > 0) {
      // Get account types for credit card limit recalculation
      const accountIds = Array.from(balanceChanges.keys());
      const accounts = await tx.account.findMany({
        where: { id: { in: accountIds } },
        select: { id: true, type: true },
      });
      const accountTypeMap = new Map(accounts.map(a => [a.id, a.type]));
      
      await Promise.all(
        Array.from(balanceChanges.entries()).map(async ([accountId, change]) => {
          await updateBalanceForNormalTransaction(tx, accountId, change);
          
          // Recalculate credit card limit if it's a credit card
          const accountType = accountTypeMap.get(accountId);
          if (accountType === AccountType.CREDIT) {
            await recalculateCreditCardLimit(tx, accountId);
          }
        })
      );
    }

    return { count: created.count };
  });

  return result;
}

/**
 * Batch delete transactions
 */
export async function batchDeleteTransactions(input: BatchDeleteTransactionsInput) {
  const { householdId, transactionIds } = input;

  // Get all transactions to calculate balance reversals
  const transactions = await prisma.transaction.findMany({
    where: {
      id: { in: transactionIds },
      householdId,
    },
    include: {
      account: {
        select: { type: true },
      },
    },
  });

  if (transactions.length === 0) {
    throw new NotFoundError('Transactions');
  }

  // Payments of a card invoice go through the same reversal as the undo (the money also returns to the card)
  const cardIds = new Set(
    (await prisma.account.findMany({ where: { householdId, type: AccountType.CREDIT }, select: { id: true } })).map((a: { id: string }) => a.id)
  );
  const paymentRows: Array<{ row: (typeof transactions)[number]; cardId: string }> = [];
  const plainRows: typeof transactions = [];
  for (const t of transactions) {
    const cardId = isInvoicePayment(t) ? invoicePaymentCardId(t) : null;
    if (cardId && t.accountId && cardIds.has(cardId) && t.type !== TransactionType.TRANSFER) paymentRows.push({ row: t, cardId });
    else plainRows.push(t);
  }

  // Calculate balance reversals per account (only for paid transactions)
  const balanceReversals = new Map<string, number>();
  for (const t of plainRows) {
    const wasPaid = t.paid !== false; // undefined or true = paid
      if (wasPaid && t.accountId && t.account && t.categoryName) {
      const isInc = t.type === TransactionType.INCOME;
      const reverseChange = -calculateBalanceChange(
        t.amount.toNumber(),
        isInc,
        t.account.type
      );
      const current = balanceReversals.get(t.accountId) || 0;
      balanceReversals.set(t.accountId, current + reverseChange);
    }
  }

  // Execute batch deletion
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Delete all transactions
    const deleted = await tx.transaction.deleteMany({
      where: {
        id: { in: plainRows.map((t: { id: string }) => t.id) },
      },
    });
    // Always in the same order (by card), so two bulk deletes never lock the cards crosswise
    paymentRows.sort((a, b) => a.cardId.localeCompare(b.cardId));
    for (const { row, cardId } of paymentRows) {
      await reverseInvoicePayment(tx, row, cardId);
      deleted.count += 1;
    }

    // Revert all account balances (only for paid transactions)
    // Use centralized balance update function to ensure consistency
    if (balanceReversals.size > 0) {
      // Get account types for credit card limit recalculation
      const accountIds = Array.from(balanceReversals.keys());
      const accounts = await tx.account.findMany({
        where: { id: { in: accountIds } },
        select: { id: true, type: true },
      });
      const accountTypeMap = new Map(accounts.map(a => [a.id, a.type]));
      
      await Promise.all(
        Array.from(balanceReversals.entries()).map(async ([accountId, change]) => {
          await updateBalanceForNormalTransaction(tx, accountId, change);
          
          // Recalculate credit card limit if it's a credit card
          const accountType = accountTypeMap.get(accountId);
          if (accountType === AccountType.CREDIT) {
            await recalculateCreditCardLimit(tx, accountId);
          }
        })
      );
    }

    return { count: deleted.count };
  });

  await refreshAlertsFor(householdId, transactions);
  return result;
}

/**
 * Get transaction summary (income, expenses, balance) for a period
 */
export async function getTransactionSummary(query: TransactionSummaryQuery) {
  const { householdId, month, startDate, endDate } = query;

  // A month means the planning month (reference month when set, else the month of the date); a range stays by date.
  const periodWhere = monthOrRangeWhere({ month, startDate, endDate });

  // Get transactions with account information to filter credit cards
  const transactions = await prisma.transaction.findMany({
    where: {
      householdId,
      ...periodWhere,
      ...NOT_BALANCE_ADJUSTMENT_WHERE, // a balance adjustment is not income or expense
    },
    include: {
      account: {
        select: { type: true },
      },
      // A settlement with a person is not income (P37 L1)
      ...SETTLEMENT_LINK,
    },
  });

  const incomeCategories = getCategoriesByType(CategoryType.INCOME);
  const expenseCategories = getCategoriesByType(CategoryType.EXPENSE);

  let income = 0;
  let expenses = 0;

  for (const t of transactions) {
    // Exclude transfers and allocations from income/expense calculations
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) {
      continue;
    }
    
    // Exclude credit card transactions from P&L calculations
    // Credit card expenses don't represent actual cash outflow until the invoice is paid
    // The real expense is recorded when paying the invoice via a bank account transaction
    if (t.account && t.account.type === AccountType.CREDIT) {
      continue;
    }
    
    const amount = t.amount.toNumber();
    // Check by transaction type first (new system)
    if (t.type === TransactionType.INCOME && t.isRefund) {
      expenses -= Math.abs(amount); // A refund cancels an expense: it is not income
    } else if (t.type === TransactionType.INCOME) {
      if (!isSettlement(t)) income += amount;
    } else if (t.type === TransactionType.EXPENSE) {
      // The Pix paid to a person to settle a debt is not spending: the bill it pays already counted (P44 L3)
      if (!isPaidSettlement(t)) expenses += Math.abs(amount);
    } else if (t.categoryName) {
      // Fallback to category-based detection (legacy)
      if (incomeCategories.includes(t.categoryName as any)) {
        income += amount;
      } else if (expenseCategories.includes(t.categoryName as any)) {
        expenses += Math.abs(amount);
      }
    }
  }

  // A refund of a purchase from an earlier month can leave the month's spending below zero: it is shown as 0.
  expenses = Math.max(0, expenses);

  return {
    income,
    expenses,
    balance: income - expenses,
    transactionCount: transactions.length,
  };
}

/**
 * Get spending by category for a period
 */
export async function getSpendingByCategory(query: TransactionSummaryQuery) {
  const { householdId, month, startDate, endDate } = query;

  // A month means the planning month (reference month when set, else the month of the date); a range stays by date.
  const periodWhere = monthOrRangeWhere({ month, startDate, endDate });

  const expenseSystem = getCategoriesByType(CategoryType.EXPENSE);
  const customExpense = await prisma.category.findMany({
    where: { householdId, type: CategoryType.EXPENSE },
    select: { id: true, color: true },
  });
  const expenseCategoryNames = [...expenseSystem, ...customExpense.map((c) => toCustomCategoryName(c.id))];
  const customColorMap = new Map(customExpense.map((c) => [toCustomCategoryName(c.id), c.color ?? '#64748B']));

  // A refund (income marked isRefund, in the category of the purchase) takes its amount off that category.
  const refunds = await prisma.transaction.groupBy({
    by: ['categoryName'],
    where: { householdId, ...periodWhere, categoryName: { in: expenseCategoryNames }, type: TransactionType.INCOME, isRefund: true, ...NOT_BALANCE_ADJUSTMENT_WHERE },
    _sum: { amount: true },
  });
  const refundOf = new Map(refunds.map((r) => [r.categoryName, r._sum?.amount?.toNumber() || 0]));

  const result = await prisma.transaction.groupBy({
    by: ['categoryName'],
    where: {
      householdId,
      ...periodWhere,
      categoryName: { in: expenseCategoryNames },
      ...NOT_BALANCE_ADJUSTMENT_WHERE,
      // Not the refunds (counted apart above) nor the Pix paid to a person to settle a debt (P44 L3); NOT keeps the period's own AND
      NOT: [{ type: TransactionType.INCOME, isRefund: true }, { type: TransactionType.EXPENSE, settlement: { isNot: null } }],
    },
    _sum: {
      amount: true,
    },
    _count: true,
  });

  // Net of the refunds; a category given back in full (or only refunded, which never gets a row here) is left out, and
  // the order is by the net total, highest first.
  return result.map((r) => {
    if (!r.categoryName) return null;
    const color = isCustomCategoryName(r.categoryName)
      ? (customColorMap.get(r.categoryName) ?? '#64748B')
      : getCategoryColor(r.categoryName as any);
    return {
      categoryName: r.categoryName,
      categoryColor: color,
      total: Math.abs(r._sum?.amount?.toNumber() || 0) - (refundOf.get(r.categoryName) ?? 0),
      count: r._count,
    };
  })
    .filter((r): r is { categoryName: string; categoryColor: string; total: number; count: number } => r !== null && r.total > 0)
    .sort((a, b) => b.total - a.total);
}

/**
 * Get monthly recap with insights and statistics
 */
export async function getMonthlyRecap(query: { householdId: string; month?: string }) {
  const { householdId, month } = query;

  // Determine month to analyze (default to current month)
  let targetMonth: string;
  if (month) {
    targetMonth = month;
  } else {
    const now = new Date();
    targetMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  // The recap is month planning: rows count in their reference month when set, else in the month of their date.
  const monthWhere = effectiveMonthWhere(targetMonth);
  const prevMonthWhere = effectiveMonthWhere(addMonths(targetMonth, -1));

  // Get all transactions for the month
  const transactions = await prisma.transaction.findMany({
    where: {
      householdId,
      AND: [monthWhere],
      ...NOT_BALANCE_ADJUSTMENT_WHERE,
    },
    include: {
      account: {
        select: { type: true },
      },
      ...SETTLEMENT_LINK,
    },
    orderBy: {
      date: 'desc',
    },
  });

  // Get previous month transactions for comparison
  const prevTransactions = await prisma.transaction.findMany({
    where: {
      householdId,
      AND: [prevMonthWhere],
      ...NOT_BALANCE_ADJUSTMENT_WHERE,
    },
    include: {
      account: {
        select: { type: true },
      },
      ...SETTLEMENT_LINK,
    },
  });

  const incomeCategories = getCategoriesByType(CategoryType.INCOME);
  const expenseCategories = getCategoriesByType(CategoryType.EXPENSE);

  // Calculate current month stats
  let income = 0;
  let expenses = 0;
  const categoryTotals = new Map<string, { total: number; count: number }>();
  let largestExpense: { amount: number; description: string | null; categoryName: string | null; date: Date } | null = null;

  for (const t of transactions) {
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) {
      continue;
    }
    
    if (t.account && t.account.type === AccountType.CREDIT) {
      continue;
    }
    
    const amount = t.amount.toNumber();
    
    if (t.type === TransactionType.INCOME && t.isRefund) {
      // A refund cancels an expense (its own category): it is not income
      const absAmount = Math.abs(amount);
      expenses -= absAmount;
      if (t.categoryName) {
        const current = categoryTotals.get(t.categoryName) || { total: 0, count: 0 };
        categoryTotals.set(t.categoryName, { total: current.total - absAmount, count: current.count });
      }
    } else if (t.type === TransactionType.INCOME) {
      if (!isSettlement(t)) income += amount;
    } else if (t.type === TransactionType.EXPENSE) {
      // The Pix paid to a person to settle a debt is not spending: the bill it pays already counted (P44 L3)
      if (isPaidSettlement(t)) continue;
      const absAmount = Math.abs(amount);
      expenses += absAmount;
      
      // Track largest expense
      if (!largestExpense || absAmount > largestExpense.amount) {
        largestExpense = {
          amount: absAmount,
          description: t.description,
          categoryName: t.categoryName,
          date: t.date,
        };
      }
      
      // Track category totals
      if (t.categoryName) {
        const current = categoryTotals.get(t.categoryName) || { total: 0, count: 0 };
        categoryTotals.set(t.categoryName, {
          total: current.total + absAmount,
          count: current.count + 1,
        });
      }
    }
  }

  // A refund of a purchase from an earlier month can leave the month's spending, and each category, below zero: shown as 0.
  expenses = Math.max(0, expenses);
  for (const [name, data] of categoryTotals.entries()) {
    if (data.total <= 0) categoryTotals.delete(name);
  }

  // Calculate previous month stats for comparison
  let prevIncome = 0;
  let prevExpenses = 0;
  for (const t of prevTransactions) {
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) {
      continue;
    }
    if (t.account && t.account.type === AccountType.CREDIT) {
      continue;
    }
    const amount = t.amount.toNumber();
    if (t.type === TransactionType.INCOME && t.isRefund) {
      prevExpenses -= Math.abs(amount);
    } else if (t.type === TransactionType.INCOME) {
      if (!isSettlement(t)) prevIncome += amount;
    } else if (t.type === TransactionType.EXPENSE) {
      if (!isPaidSettlement(t)) prevExpenses += Math.abs(amount);
    }
  }

  prevExpenses = Math.max(0, prevExpenses);

  // Get custom categories for color mapping
  const customExpense = await prisma.category.findMany({
    where: { householdId, type: CategoryType.EXPENSE },
    select: { id: true, name: true, color: true },
  });
  const customColorMap = new Map(customExpense.map((c) => [toCustomCategoryName(c.id), c.color ?? '#64748B']));
  const customNameMap = new Map(customExpense.map((c) => [toCustomCategoryName(c.id), c.name]));

  // Find top category
  let topCategory: { categoryName: string; categoryDisplayName: string; total: number; count: number; color: string } | null = null;
  for (const [categoryName, data] of categoryTotals.entries()) {
    if (!topCategory || data.total > topCategory.total) {
      const color = isCustomCategoryName(categoryName)
        ? (customColorMap.get(categoryName) ?? '#64748B')
        : getCategoryColor(categoryName as any);
      const displayName = isCustomCategoryName(categoryName)
        ? (customNameMap.get(categoryName) ?? categoryName)
        : (CATEGORY_NAME_DISPLAY[categoryName as CategoryName] || categoryName);
      
      topCategory = {
        categoryName,
        categoryDisplayName: displayName,
        total: data.total,
        count: data.count,
        color,
      };
    }
  }

  // Calculate insights
  const balance = income - expenses;
  const prevBalance = prevIncome - prevExpenses;
  const incomeChange = prevIncome > 0 ? ((income - prevIncome) / prevIncome) * 100 : 0;
  const expenseChange = prevExpenses > 0 ? ((expenses - prevExpenses) / prevExpenses) * 100 : 0;
  const balanceChange = prevBalance !== 0 ? ((balance - prevBalance) / Math.abs(prevBalance)) * 100 : 0;

  // Get category name for largest expense
  let largestExpenseCategoryName: string | null = null;
  if (largestExpense?.categoryName) {
    if (isCustomCategoryName(largestExpense.categoryName)) {
      largestExpenseCategoryName = customNameMap.get(largestExpense.categoryName) || largestExpense.categoryName;
    } else {
      largestExpenseCategoryName = CATEGORY_NAME_DISPLAY[largestExpense.categoryName as CategoryName] || largestExpense.categoryName;
    }
  }

  return {
    month: targetMonth,
    summary: {
      income,
      expenses,
      balance,
      transactionCount: transactions.length,
    },
    comparison: {
      incomeChange: Math.round(incomeChange * 100) / 100,
      expenseChange: Math.round(expenseChange * 100) / 100,
      balanceChange: Math.round(balanceChange * 100) / 100,
      prevIncome,
      prevExpenses,
      prevBalance,
    },
    topCategory: topCategory || null,
    largestExpense: largestExpense ? {
      amount: largestExpense.amount,
      description: largestExpense.description || 'Sem descrição',
      categoryName: largestExpenseCategoryName,
      date: largestExpense.date,
    } : null,
    categoryBreakdown: Array.from(categoryTotals.entries())
      .map(([categoryName, data]) => {
        const color = isCustomCategoryName(categoryName)
          ? (customColorMap.get(categoryName) ?? '#64748B')
          : getCategoryColor(categoryName as any);
        const displayName = isCustomCategoryName(categoryName)
          ? (customNameMap.get(categoryName) ?? categoryName)
          : (CATEGORY_NAME_DISPLAY[categoryName as CategoryName] || categoryName);
        
        return {
          categoryName,
          categoryDisplayName: displayName,
          total: data.total,
          count: data.count,
          color,
        };
      })
      .sort((a, b) => b.total - a.total)
      .slice(0, 5), // Top 5 categories
  };
}

/**
 * Get daily spending heatmap data for a month
 * Uses database aggregation for optimal performance
 */
export async function getSpendingHeatmap(householdId: string, month?: string) {
  // Default to current month if not provided
  const targetMonth = month || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
  
  // Parse month (YYYY-MM) to start and end dates
  const [year, monthNum] = targetMonth.split('-').map(Number);
  // First and last day as 'YYYY-MM-DD' text: a Date parameter is compared as an instant, so a local-time bound
  // counted the first day of the next month (and added it to day 1 of the heatmap).
  const { start: monthStart, end: monthEnd } = parseMonthFilter(targetMonth);

  // Get all credit card account IDs to exclude them
  const creditCardAccounts = await prisma.account.findMany({
    where: {
      householdId,
      type: AccountType.CREDIT,
      isActive: true,
    },
    select: { id: true },
  });
  const creditCardIds = creditCardAccounts.map(a => a.id);

  // Use raw SQL for efficient aggregation by day
  // This groups expenses by day of month and sums them
  const dailySpending = await prisma.$queryRaw<Array<{ day: number; amount: string }>>`
    SELECT 
      EXTRACT(DAY FROM date)::integer as day,
      SUM(ABS(amount))::text as amount
    FROM "transactions"
    WHERE "household_id" = ${householdId}::uuid
      AND date >= ${utcDayString(monthStart)}::date
      AND date <= ${utcDayString(monthEnd)}::date
      AND type = 'EXPENSE'
      AND "is_balance_adjustment" = false
      AND NOT EXISTS (SELECT 1 FROM "settlements" s WHERE s."transaction_id" = "transactions"."id")
      AND (
        "account_id" IS NULL 
        OR "account_id" NOT IN (SELECT unnest(${creditCardIds}::uuid[]))
      )
    GROUP BY EXTRACT(DAY FROM date)
    ORDER BY day
  `;

  // Convert to the expected format and fill in missing days
  const daysInMonth = new Date(year, monthNum, 0).getDate();
  const spendingMap = new Map<number, number>();
  
  for (const row of dailySpending) {
    spendingMap.set(row.day, parseFloat(row.amount));
  }

  // Build complete array with all days of the month
  const data: Array<{ day: number; amount: number }> = [];
  let total = 0;
  
  for (let day = 1; day <= daysInMonth; day++) {
    const amount = spendingMap.get(day) || 0;
    data.push({ day, amount });
    total += amount;
  }

  return {
    month: targetMonth,
    data,
    total,
    daysInMonth,
  };
}


/**
 * Create a transfer transaction between accounts
 * Transfer does not affect total balance (patrimony), only moves available balance
 */
export async function createTransfer(
  input: {
    householdId: string;
    fromAccountId: string;
    toAccountId: string;
    amount: number;
    description?: string;
    date: Date;
    notes?: string;
    /** Unique per household: a second transfer with the same reference fails with P2002 (used by the captures). */
    sourceRef?: string;
    /** TRANSFER when left out. An aporte counts in the budget of this category (P24, see budget-spending.ts). */
    categoryName?: string;
  },
  hooks: { inTransaction?: (tx: Prisma.TransactionClient, created: { id: string }) => Promise<void> } = {},
) {
  const { householdId, fromAccountId, toAccountId, amount, description, date, notes, sourceRef } = input;
  const categoryName = input.categoryName || CategoryName.TRANSFER;

  if (fromAccountId === toAccountId) {
    throw new CodedError('TRANSFER_SAME_ACCOUNT', 'Cannot transfer to the same account');
  }

  // Verify both accounts belong to household and are active
  const [fromAccount, toAccount] = await Promise.all([
    prisma.account.findFirst({
      where: { id: fromAccountId, householdId, isActive: true },
      select: { id: true, name: true, type: true },
    }),
    prisma.account.findFirst({
      where: { id: toAccountId, householdId, isActive: true },
      select: { id: true, name: true, type: true },
    }),
  ]);

  if (!fromAccount) {
    throw new NotFoundError('Source account');
  }

  if (!toAccount) {
    throw new NotFoundError('Destination account');
  }

  // Verify currencies match
  const [fromAccountFull, toAccountFull] = await Promise.all([
    prisma.account.findUnique({ where: { id: fromAccountId }, select: { currency: true } }),
    prisma.account.findUnique({ where: { id: toAccountId }, select: { currency: true } }),
  ]);

  if (fromAccountFull?.currency !== toAccountFull?.currency) {
    throw new CodedError('TRANSFER_CURRENCY_MISMATCH', 'Cannot transfer between accounts with different currencies');
  }

  // Create transfer transaction and update balances
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // A custom category must be one of the household's expense categories (an aporte is spending, not income)
    if ((await lockCustomCategory(tx, householdId, categoryName)) === 'INCOME') {
      throw new CodedError('TRANSFER_INCOME_CATEGORY', 'The category of a transfer must be an expense category');
    }
    // Apply transfer (updates available_balance only)
    await applyTransfer(tx, fromAccountId, toAccountId, amount);

    // Create transfer transaction record
    const transferDescription = description || `${fromAccount.name} → ${toAccount.name}`;
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: TransactionType.TRANSFER,
        categoryName,
        fromAccountId,
        toAccountId,
        amount: new Prisma.Decimal(amount),
        description: transferDescription,
        date,
        notes: notes || `Transfer from ${fromAccount.name} to ${toAccount.name}`,
        paid: true, // Transfers are always considered "paid"
        ...(sourceRef ? { sourceRef } : {}),
      },
      include: {
        fromAccount: {
          select: { id: true, name: true, type: true },
        },
        toAccount: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    // Written in the same database transaction (e.g. the captures this transfer confirms): a failure undoes it all.
    if (hooks.inTransaction) await hooks.inTransaction(tx, transaction);

    return transaction;
  });

  // An aporte is spending of its budgets (P24): the same alerts an expense gets, and never one for other transfers
  if (isInvestmentContribution({ type: TransactionType.TRANSFER, fromAccount, toAccount })) {
    try {
      const { checkBudgetThresholds } = await import('../notifications/budget-notifications.service.js');
      await checkBudgetThresholds(householdId, categoryName, date, amount, 'EXPENSE', null);
    } catch (error) {
      console.error('[createTransfer] Error checking budget thresholds:', error);
    }
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...result,
    amount: result.amount.toNumber(),
  };
}

/**
 * Creates a transaction typed by hand and, when it already is the occurrence of an active monthly recurrence of the
 * month (same rule as the job's adoption), links it to that recurrence (P34 L1, decision 1). The response carries
 * `linkedRecurring: { id, description, differentAccount } | null` for the "ligado a ... (recorrente)" notice; undoing is
 * PATCH /transactions/:id with `recurringTransactionId: null`. A failure to link never fails the creation.
 */
export async function createTransactionLinkingRecurrence(input: CreateTransactionInput, userId?: string) {
  // Without householdId the normal path below refuses it (createTransaction: householdId is required)
  if (input.occurrenceOf && input.householdId) return createTransactionAsOccurrence(input, input.householdId, input.occurrenceOf, userId);
  if (input.payrollEvent && input.householdId) return createTransactionCoveringPayrollEvent(input, input.householdId, input.payrollEvent, userId);
  const created = await createTransaction(input, userId);
  let linkedRecurring: LinkedRecurring | null = null;
  if (!input.recurringTransactionId && input.householdId) {
    try {
      linkedRecurring = await linkEntryToRecurrence(input.householdId, created.id);
    } catch (error) {
      console.error('[createTransaction] Error linking the entry to its recurrence:', error);
    }
  }
  return { ...created, ...(linkedRecurring && { recurringTransactionId: linkedRecurring.id }), linkedRecurring };
}

/**
 * P48 07: "Lançar a partir deste" on the next occurrence of a recurrence in the cash flow. The entry is created and made
 * that occurrence in ONE database transaction (recurring-occurrence.ts: prepare, lock, link): linked, planned amount = the
 * full forecast, recurrence moved on (the forecast leaves the cash flow, the job creates nothing for it). The similarity
 * link does not run. A refusal (409 the occurrence moved or the month is held, 400 inactive/ended or not the same kind,
 * 404 unknown) creates nothing. The response has the same `linkedRecurring` as the similarity link, for the notice with
 * "Desfazer" (POST /recurring-transactions/:id/unlink-transaction).
 */
async function createTransactionAsOccurrence(input: CreateTransactionInput, householdId: string, occurrenceOf: { recurringId: string; dueDate: string }, userId?: string) {
  const launch = await prepareOccurrenceLaunch(householdId, occurrenceOf);
  const created = await createTransaction(input, userId, {
    beforeWrite: (tx) => lockOccurrenceLaunchInTx(tx, householdId, launch),
    inTransaction: async (tx, row) => {
      await linkLaunchedInTx(tx, householdId, launch, row.id);
    },
  });
  const linkedRecurring: LinkedRecurring = {
    id: launch.recurring.id,
    description: launch.recurring.description,
    differentAccount: (created.accountId ?? null) !== launch.recurring.accountId,
  };
  return { ...created, recurringTransactionId: launch.recurring.id, plannedAmount: launch.full, linkedRecurring };
}

/**
 * P48 08: "Lançar a partir deste" on a 13th, vacation or FGTS birthday withdrawal of the Fluxo (payroll-event-link.ts).
 * The entry is created and marked as covering the event in ONE database transaction; the similarity link to a
 * recurrence does not run (the vacation is not the salary of the month). A refusal creates nothing.
 */
async function createTransactionCoveringPayrollEvent(input: CreateTransactionInput, householdId: string, ref: PayrollEventRefInput, userId?: string) {
  const launch = await preparePayrollEventLaunch(householdId, ref);
  try {
    const created = await createTransaction(input, userId, {
      beforeWrite: (tx) => lockPayrollEventInTx(tx, householdId, launch),
      inTransaction: (tx, row) => markPayrollEventInTx(tx, launch, row.id),
    });
    return { ...created, payrollEmploymentId: launch.employmentId, payrollEventKey: launch.key, plannedAmount: launch.plannedCents / 100, linkedRecurring: null };
  } catch (error) {
    throw asPayrollEventConflict(error);
  }
}
