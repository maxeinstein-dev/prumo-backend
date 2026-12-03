import { dayString } from '../recurring-transactions/recurring-dates.js';
import { COMPETENCE_MONTH_RE } from '../../shared/utils/competence.js';
import { isInvoicePayment } from './invoice-payment-link.js';
import { buildMaxFinGrid, type MaxFinExportResult, type MaxFinExportTransaction } from './maxfin-export.js';

type DecimalLike = { toNumber(): number };

interface StoredTransaction {
  id: string;
  type: string;
  accountId: string | null;
  categoryName: string | null;
  description: string | null;
  amount: DecimalLike;
  date: Date;
  notes: string | null;
  paid: boolean;
  competenceMonth: string | null;
  isRefund: boolean;
  installmentNumber: number | null;
  totalInstallments: number | null;
  recurringTransactionId: string | null;
  sourceRef: string | null;
  attachmentUrl: string | null;
  invoicePaymentAccountId: string | null;
  plannedAmount: DecimalLike | null;
  shares: Array<{ amount: DecimalLike; direction: 'THEY_OWE_ME' | 'I_OWE_THEM'; person: { name: string } }>;
}

/** The three reads the export needs (the shape of the Prisma client for them), so it can be tested without a database. */
export interface MaxFinExportDb {
  account: {
    findMany(args: {
      where: { householdId: string };
      select: { id: true; type: true; closingDay: true; dueDay: true };
    }): Promise<Array<{ id: string; type: string; closingDay: number | null; dueDay: number | null }>>;
  };
  category: {
    findMany(args: { where: { householdId: string }; select: { id: true; name: true } }): Promise<Array<{ id: string; name: string }>>;
  };
  transaction: {
    findMany(args: Record<string, unknown>): Promise<StoredTransaction[]>;
  };
  /**
   * The occurrences the recurrences have not generated yet (maxfin-export.pending.ts), so a bill due later in the month
   * already shows as forecast. Optional: without it the grid has only the stored rows.
   */
  pendingOccurrences?(args: { householdId: string; month: string }): Promise<MaxFinExportTransaction[]>;
  /** The app forecast of the month in cents, for "Economia Prevista" (maxfin-export.savings.ts). Optional. */
  projectedSavings?(args: { householdId: string; month: string }): Promise<number>;
}

const TRANSACTION_SELECT = {
  id: true,
  type: true,
  accountId: true,
  categoryName: true,
  description: true,
  amount: true,
  date: true,
  notes: true,
  paid: true,
  competenceMonth: true,
  isRefund: true,
  installmentNumber: true,
  totalInstallments: true,
  recurringTransactionId: true,
  sourceRef: true,
  attachmentUrl: true,
  invoicePaymentAccountId: true,
  plannedAmount: true,
  shares: { select: { amount: true, direction: true, person: { select: { name: true } } } },
} as const;

/**
 * The grid of the monthly tab of a household (read only). The query returns a superset of the month (rows referenced
 * to it, plus every date from the start of the previous month to its end, which covers any card invoice window);
 * buildMaxFinGrid decides what belongs.
 */
export async function loadMaxFinExport(db: MaxFinExportDb, args: { householdId: string; month: string }): Promise<MaxFinExportResult> {
  const { householdId, month } = args;
  if (!COMPETENCE_MONTH_RE.test(month)) throw new Error(`Invalid month "${month}" (expected YYYY-MM)`);
  const year = Number(month.slice(0, 4));
  const monthIndex = Number(month.slice(5, 7)) - 1;

  const [accounts, categories, stored] = await Promise.all([
    db.account.findMany({ where: { householdId }, select: { id: true, type: true, closingDay: true, dueDay: true } }),
    db.category.findMany({ where: { householdId }, select: { id: true, name: true } }),
    db.transaction.findMany({
      where: {
        householdId,
        type: { in: ['INCOME', 'EXPENSE'] },
        OR: [
          { competenceMonth: month },
          { date: { gte: new Date(Date.UTC(year, monthIndex - 1, 1)), lte: new Date(Date.UTC(year, monthIndex + 1, 0)) } },
        ],
      },
      select: TRANSACTION_SELECT,
    }),
  ]);

  const transactions: MaxFinExportTransaction[] = stored.map((t) => ({
    id: t.id,
    type: t.type,
    accountId: t.accountId,
    categoryName: t.categoryName,
    description: t.description,
    amount: t.amount.toNumber(),
    date: dayString(t.date),
    notes: t.notes,
    paid: t.paid,
    competenceMonth: t.competenceMonth,
    isRefund: t.isRefund,
    installmentNumber: t.installmentNumber,
    totalInstallments: t.totalInstallments,
    recurringTransactionId: t.recurringTransactionId,
    sourceRef: t.sourceRef,
    isInvoicePayment: isInvoicePayment({ attachmentUrl: t.attachmentUrl, invoicePaymentAccountId: t.invoicePaymentAccountId }),
    shares: t.shares.map((s) => ({ personName: s.person.name, amount: s.amount.toNumber(), direction: s.direction })),
    plannedAmount: t.plannedAmount ? t.plannedAmount.toNumber() : null,
  }));

  const pending = db.pendingOccurrences ? await db.pendingOccurrences({ householdId, month }) : [];
  const projectedSavingsCents = db.projectedSavings ? await db.projectedSavings({ householdId, month }) : null;
  return buildMaxFinGrid({ month, accounts, transactions: [...transactions, ...pending], customCategories: categories, projectedSavingsCents });
}
