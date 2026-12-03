import { describe, expect, it } from 'vitest';
import { CategoryName } from '../../shared/enums/index.js';
import { pendingRowsFromEvents, prismaMaxFinExportDb } from './maxfin-export.pending.js';

// The occurrences the recurrences have not generated yet (the cash-flow projection) as rows of the mirror. Invented data.
const event = (over: Record<string, unknown>) => ({
  date: '2026-12-10', description: 'Condomínio', amountCents: -30000, source: 'recurrence', certainty: 'estimated',
  sourceId: 'rec-1', accountId: 'chk', ...over,
}) as never;
const RECURRENCES = [
  { id: 'rec-1', categoryName: CategoryName.HOUSING, competenceOffsetMonths: null },
  { id: 'rec-2', categoryName: CategoryName.SALARY, competenceOffsetMonths: -1 },
];

describe('pendingRowsFromEvents', () => {
  it('an expense still to be generated is an open bill of its recurrence, its forecast as the planned amount', () => {
    expect(pendingRowsFromEvents([event({})], RECURRENCES)).toEqual([
      {
        id: 'pending:rec-1:2026-12-10', type: 'EXPENSE', accountId: 'chk', categoryName: CategoryName.HOUSING, description: 'Condomínio',
        amount: 300, plannedAmount: 300, date: '2026-12-10', notes: null, paid: false, competenceMonth: '2026-12', isRefund: false,
        installmentNumber: null, totalInstallments: null, recurringTransactionId: 'rec-1', sourceRef: null, isInvoicePayment: false, shares: [],
      },
    ]);
  });

  it('an income still to be received counts for its reference month (paid in January for December)', () => {
    const [row] = pendingRowsFromEvents([event({ sourceId: 'rec-2', description: 'Salário', amountCents: 123456, date: '2027-01-05' })], RECURRENCES);
    expect(row).toMatchObject({ type: 'INCOME', amount: 1234.56, plannedAmount: 1234.56, competenceMonth: '2026-12', paid: false });
  });

  it('a bill with an early-payment discount still to be had is forecast at its full amount, like the sheet', () => {
    const discounted = event({
      amountCents: -31000,
      earlyDiscount: { limitDate: '2026-12-08', fullAmount: 350, discountedAmount: 310, savings: 40, recurringId: 'rec-1', occurrenceDate: '2026-12-10', canPayNow: true },
    });
    expect(pendingRowsFromEvents([discounted], RECURRENCES)[0]).toMatchObject({ amount: 350, plannedAmount: 350 });
  });

  it('only recurrence events of known recurrences with an amount become rows', () => {
    const rows = pendingRowsFromEvents(
      [event({ source: 'pending' }), event({ sourceId: 'rec-unknown' }), event({ amountCents: 0 }), event({ date: '2026-12-11' })],
      RECURRENCES,
    );
    expect(rows.map((r) => r.id)).toEqual(['pending:rec-1:2026-12-11']);
  });

  it('an income the payroll still forecasts (13th, vacation, FGTS) is an income to receive in its month', () => {
    const thirteenth = event({ source: 'payroll', sourceId: 'emp-1', description: '13º salário (2ª parcela)', amountCents: 150000, date: '2026-12-20' });
    expect(pendingRowsFromEvents([thirteenth], RECURRENCES)).toEqual([
      {
        id: 'payroll:emp-1:2026-12-20:13º salário (2ª parcela)', type: 'INCOME', accountId: 'chk', categoryName: CategoryName.SALARY,
        description: '13º salário (2ª parcela)', amount: 1500, plannedAmount: 1500, date: '2026-12-20', notes: null, paid: false,
        competenceMonth: '2026-12', isRefund: false, installmentNumber: null, totalInstallments: null, recurringTransactionId: null,
        sourceRef: null, isInvoicePayment: false, shares: [],
      },
    ]);
  });

  it('a payroll event with no amount is left out', () => {
    expect(pendingRowsFromEvents([event({ source: 'payroll', sourceId: 'emp-1', amountCents: 0 })], RECURRENCES)).toEqual([]);
  });
});

describe('prismaMaxFinExportDb', () => {
  it('Economia Prevista follows the tab (income forecast minus expense forecast): no app forecast is read', () => {
    expect((prismaMaxFinExportDb() as unknown as Record<string, unknown>).projectedSavings).toBeUndefined();
  });
});
