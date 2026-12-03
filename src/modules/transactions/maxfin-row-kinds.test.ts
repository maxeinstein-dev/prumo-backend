import { describe, expect, it } from 'vitest';
import { CategoryName } from '../../shared/enums/index.js';
import { buildMaxFinGrid, type MaxFinExportTransaction } from './maxfin-export.js';
import { classifyMaxFinRows, type MaxFinRowKind } from './maxfin-row-kinds.js';

// All data below is invented.
const H = ['', 'Descrição', 'Categoria', 'Entrada - Previsto', 'Recebido', 'À receber', 'Saída - Previsto', 'Realizado', 'Saldo', ''];
const r = (cells: Record<number, string>): string[] => {
  const out = Array.from({ length: 10 }, () => '');
  for (const [i, v] of Object.entries(cells)) out[Number(i)] = v;
  return out;
};
const E: string[] = [];

/** A monthly tab laid out like the user's: title block, header, Entradas, three blocks with Total, footer. */
const SHEET: string[][] = [
  r({ 0: 'Finanças Fulano' }), // 0 title
  E, // 1
  E, // 2
  E, // 3
  H, // 4
  r({ 1: 'Mês anterior', 2: 'Renda' }), // 5 income without amount
  r({ 1: 'Salário', 2: 'Renda', 3: 'R$ 1.000,00', 4: 'R$ 1.000,00' }), // 6
  r({ 1: 'Bico', 2: 'Renda', 3: 'R$ 50,00', 5: 'R$ 50,00' }), // 7
  E, // 8
  E, // 9
  r({ 1: 'Aluguel', 2: 'Moradia', 6: 'R$ 500,00', 7: 'R$ 500,00' }), // 10
  r({ 1: 'Água', 2: 'Moradia', 6: 'R$ 40,00' }), // 11
  r({ 1: 'Total', 6: 'R$ 540,00', 7: 'R$ 500,00' }), // 12
  E, // 13
  r({ 1: 'Mercado', 2: 'Alimentação', 6: 'R$ 30,00', 7: 'R$ 30,00' }), // 14
  r({ 1: 'Total:', 6: 'R$ 30,00', 7: 'R$ 30,00' }), // 15
  E, // 16
  r({ 1: 'Padaria', 2: 'Alimentação', 6: 'R$ 9,00', 7: 'R$ 9,00' }), // 17
  r({ 1: 'TOTAL', 6: 'R$ 9,00', 7: 'R$ 9,00' }), // 18
  E, // 19
  r({ 3: 'R$ 1.050,00', 6: 'R$ 579,00' }), // 20
  r({ 3: 'Economia Prevista', 6: 'R$ 471,00' }), // 21
  r({ 1: 'Conta Corrente', 8: 'R$ 10,00' }), // 22 account balance
];

describe('classifyMaxFinRows', () => {
  it('names the role of every row of a monthly tab, with the importer\'s rules', () => {
    const expected: MaxFinRowKind[] = [
      'title', 'title', 'title', 'title', 'header',
      'income', 'income', 'income', 'gap-income', 'gap-bills',
      'bills', 'bills', 'total-bills', 'gap-credit',
      'credit', 'total-credit', 'gap-debit',
      'debit', 'total-debit', 'gap-footer',
      'footer', 'footer', 'footer',
    ];
    expect(classifyMaxFinRows(SHEET)).toEqual(expected);
  });

  it('a block word inside a description ("Total Pass") is a row, not a Total', () => {
    const grid = [H, r({ 1: 'Salário', 3: 'R$ 1,00' }), E, r({ 1: 'Total Pass', 6: 'R$ 2,00' }), r({ 1: 'Total', 6: 'R$ 2,00' })];
    expect(classifyMaxFinRows(grid)).toEqual(['header', 'income', 'gap-income', 'bills', 'total-bills']);
  });

  it('an expense right after the incomes, with no blank row between, already starts the bills block', () => {
    const grid = [H, r({ 1: 'Salário', 3: 'R$ 1,00' }), r({ 1: 'Luz', 6: 'R$ 2,00' }), r({ 1: 'Total', 6: 'R$ 2,00' })];
    expect(classifyMaxFinRows(grid)).toEqual(['header', 'income', 'bills', 'total-bills']);
  });

  it('an empty row belongs to the group it sits in: a spare row before a Total is of that block', () => {
    const grid = [
      H, r({ 1: 'Salário', 3: 'R$ 1,00' }), E,
      r({ 1: 'Luz', 6: 'R$ 2,00' }), r({ 8: 'R$ 0,00' }), r({ 1: 'Total', 6: 'R$ 2,00' }), E,
      r({ 1: 'Mercado', 6: 'R$ 4,00' }), r({ 8: 'R$ 0,00' }), r({ 1: 'Total', 6: 'R$ 4,00' }),
    ];
    expect(classifyMaxFinRows(grid)).toEqual([
      'header', 'income', 'gap-income', 'bills', 'gap-bills', 'total-bills', 'gap-credit', 'credit', 'gap-credit', 'total-credit',
    ]);
  });

  it('a tab without the header row has no roles', () => {
    expect(classifyMaxFinRows([r({ 1: 'Salário', 3: 'R$ 1,00' })])).toBeNull();
  });

  it('agrees with the exporter: every row of the mirror grid gets the role it was written for', () => {
    let seq = 0;
    const tx = (over: Partial<MaxFinExportTransaction>): MaxFinExportTransaction => ({
      id: `t${++seq}`, type: 'EXPENSE', accountId: 'chk', categoryName: CategoryName.OTHER_EXPENSES, description: `Item ${seq}`,
      amount: 10, date: '2026-12-10', notes: null, paid: true, competenceMonth: null, isRefund: false, installmentNumber: null,
      totalInstallments: null, recurringTransactionId: null, sourceRef: null, isInvoicePayment: false, shares: [], plannedAmount: null, ...over,
    });
    const grid = buildMaxFinGrid({
      month: '2026-12',
      accounts: [{ id: 'chk', type: 'CHECKING', closingDay: null, dueDay: null }, { id: 'card', type: 'CREDIT', closingDay: 2, dueDay: 9 }],
      customCategories: [],
      transactions: [
        tx({ type: 'INCOME', categoryName: CategoryName.SALARY, description: 'Salário', amount: 1000 }),
        tx({ description: 'Aluguel', recurringTransactionId: 'rec-1', amount: 500 }),
        // Closing on the 2nd: a purchase on 20/11 is on the December invoice.
        tx({ description: 'Mercado', accountId: 'card', amount: 30, date: '2026-11-20' }),
        tx({ description: 'Padaria', amount: 9 }),
      ],
    }).rows;
    expect(classifyMaxFinRows(grid)).toEqual([
      'title', 'title', 'title', 'header',
      'income', 'gap-income', 'gap-bills',
      'bills', 'total-bills', 'gap-credit',
      'credit', 'total-credit', 'gap-debit',
      'debit', 'total-debit', 'gap-footer',
      'footer', 'footer', 'footer',
    ]);
  });
});
