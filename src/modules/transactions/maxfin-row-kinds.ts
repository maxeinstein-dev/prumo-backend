/**
 * The role of each row of a monthly tab ("MaxFin" layout), with the importer's rules (parsers/maxfin.parser.ts): the
 * header is the row whose column B reads "Descrição"; the Entradas come first; a row that is only "Total" closes the
 * Contas fixas, Cartão and Débito/pix blocks, in that order; everything after the third Total is the footer.
 *
 * The spreadsheet mirror uses it on both sides, the user's tab and the mirror grid, so each mirror row can take the
 * formatting of the row with the same role (and the same position within it) in the user's tab.
 */
import { findMaxFinHeaderIndex, parseMoneyBR } from './parsers/maxfin.parser.js';

export type MaxFinRowKind =
  | 'title'
  | 'header'
  | 'income'
  | 'bills'
  | 'credit'
  | 'debit'
  | 'total-bills'
  | 'total-credit'
  | 'total-debit'
  | 'gap'
  | 'footer';

const EXPENSE_BLOCKS = ['bills', 'credit', 'debit'] as const;

function keyword(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

function cell(row: string[], index: number): string {
  return (row[index] ?? '').toString().trim();
}

function hasMoney(row: string[], ...columns: number[]): boolean {
  return columns.some((column) => parseMoneyBR(cell(row, column)) !== null);
}

/** One role per row, or null when the tab has no header row (it is not a monthly tab). */
export function classifyMaxFinRows(grid: string[][]): MaxFinRowKind[] | null {
  const header = findMaxFinHeaderIndex(grid);
  if (header < 0) return null;

  const kinds: MaxFinRowKind[] = [];
  let totals = 0;
  let inIncome = true;
  let sawIncome = false;
  grid.forEach((row, index) => {
    if (index < header) return kinds.push('title');
    if (index === header) return kinds.push('header');
    if (totals >= EXPENSE_BLOCKS.length) {
      return kinds.push(row.some((value) => (value ?? '').toString().trim() !== '') ? 'footer' : 'gap');
    }

    const description = cell(row, 1);
    if (/^total\s*:?$/.test(keyword(description))) {
      inIncome = false;
      kinds.push(`total-${EXPENSE_BLOCKS[totals]}`);
      totals += 1;
      return;
    }
    if (description === '') {
      if (sawIncome) inIncome = false;
      return kinds.push('gap');
    }
    // An expense amount with no income amount ends the Entradas even without a blank row between.
    if (inIncome && hasMoney(row, 6, 7) && !hasMoney(row, 3, 4, 5)) inIncome = false;
    if (inIncome) {
      sawIncome = true;
      return kinds.push('income');
    }
    kinds.push(EXPENSE_BLOCKS[totals]);
  });
  return kinds;
}
