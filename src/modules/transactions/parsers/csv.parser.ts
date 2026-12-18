import { CodedError } from '../../../shared/errors/app-error.js';
import {
  buildUtcDate,
  parseAmountText,
  toRow,
  type CsvMapping,
  type ParseResult,
  type ParsedRow,
  type SkipReason,
} from './statement.common.js';

export type { ParsedRow };

/** What a row without a description is called (an empty description is not accepted when the rows are confirmed). */
export const CSV_DEFAULT_DESCRIPTION = 'Importação CSV';

type Column = 'date' | 'description' | 'amount';

// Header names are compared lower-case and without accents.
const HEADER_ALIASES: Record<Column, string[]> = {
  date: ['date', 'data', 'dt', 'data lancamento', 'posted'],
  description: ['description', 'descricao', 'historico', 'memo', 'lancamento', 'details', 'detalhes'],
  amount: ['amount', 'valor', 'value', 'montante'],
};
const COLUMNS = Object.keys(HEADER_ALIASES) as Column[];
// Banks that print a credit column and a debit column instead of one signed amount.
const CREDIT_ALIASES = ['credito', 'credit', 'entrada', 'entradas'];
const DEBIT_ALIASES = ['debito', 'debit', 'saida', 'saidas'];
/** A cell with no value in it: empty, a dash or zero. */
const emptyCell = (cell: string) => /^[\s\-–R$.,0]*$/.test(cell);

const normalizeHeader = (cell: string) =>
  cell
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();

/** Splits one line, honouring double quotes so `"1.234,56"` or `"Smith, John"` stay in one cell. */
function splitLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i] as string;
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      cells.push(cell);
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells;
}

/** `dd/MM/yyyy`, `dd-MM-yyyy` or `yyyy-MM-dd`, optionally followed by a time that is ignored. */
function parseCsvDate(raw: string): Date | null {
  const value = raw.trim().replace(/[ T]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?Z?$/, '');
  const dayFirst = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(value);
  if (dayFirst) return buildUtcDate(Number(dayFirst[3]), Number(dayFirst[2]), Number(dayFirst[1]));
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return iso ? buildUtcDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null;
}

/** Looks like money, valid or not: used only to tell a header from a data line with a bad cell. */
const looksNumeric = (cell: string) => /\d/.test(cell) && /^[\s\-+()R$\d.,]+$/.test(cell);

/**
 * The rows of a bank statement CSV, with the lines that could not be read and why. The header, when there is one,
 * names the columns (any order, extra columns ignored); without it the file has exactly date, description and amount.
 * A header that does not name the three columns is not guessed by position: the result has no rows and `needsMapping`,
 * and the file is read again with `mapping` (the positions the user chose; the header line is skipped).
 * @throws IMPORT_CSV_COLUMNS_REPEATED or IMPORT_CSV_HEADER_MISSING (400) for a mapping that is not three different columns of the header.
 */
export function parseCsvStatement(text: string, mapping?: CsvMapping): ParseResult {
  const result: ParseResult = { rows: [], skipped: [] };
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim().length > 0);
  if (first < 0) return result;

  const delimiter = (lines[first] as string).includes(';') ? ';' : ',';
  const firstCells = splitLine(lines[first] as string, delimiter);

  // The header is optional: a first line that holds a date or a number is already data.
  const hasHeader = parseCsvDate(firstCells[0] ?? '') === null && !firstCells.some(looksNumeric);
  let columns: Record<Column, number> & { debit?: number } = { date: 0, description: 1, amount: 2 };
  let exactCells: number | null = 3;

  if (hasHeader) {
    const names = firstCells.map(normalizeHeader);
    const found = COLUMNS.map((column) => names.findIndex((name) => HEADER_ALIASES[column].includes(name)));
    if (mapping) {
      const chosen = [mapping.date, mapping.description, mapping.amount, ...(mapping.debit === undefined ? [] : [mapping.debit])];
      if (chosen.some((at) => !Number.isInteger(at) || at < 0 || at >= firstCells.length) || new Set(chosen).size !== chosen.length) {
        throw new CodedError('IMPORT_CSV_COLUMNS_REPEATED', 'The column mapping must pick different columns of the header (date, description and amount, and optionally a debit column).');
      }
      columns = { ...mapping };
      exactCells = null;
    } else if (found.every((index) => index >= 0)) {
      columns = { date: found[0] as number, description: found[1] as number, amount: found[2] as number };
      exactCells = null; // columns chosen by name: extra columns after the amount are not part of the value
    } else {
      const at = (index: number) => (index >= 0 ? index : null);
      const creditAt = names.findIndex((name) => CREDIT_ALIASES.includes(name));
      const debitAt = names.findIndex((name) => DEBIT_ALIASES.includes(name));
      const suggested = { date: at(found[0] as number), description: at(found[1] as number), amount: at(found[2] as number), debit: null as number | null };
      if (suggested.amount === null && creditAt >= 0 && debitAt >= 0) {
        suggested.amount = creditAt;
        suggested.debit = debitAt;
      } else if (firstCells.length === 3) {
        // Three columns and two of them recognised: the one left over is the one still missing.
        const missing = (['date', 'description', 'amount'] as const).filter((key) => suggested[key] === null);
        const taken = new Set([suggested.date, suggested.description, suggested.amount]);
        const leftover = [0, 1, 2].filter((index) => !taken.has(index));
        if (missing.length === 1 && leftover.length === 1) suggested[missing[0] as 'date'] = leftover[0] as number;
      }
      result.needsMapping = { headers: firstCells.map((cell) => cell.trim()), suggested };
      return result;
    }
  } else if (mapping) {
    throw new CodedError('IMPORT_CSV_HEADER_MISSING', 'The column mapping only applies to a CSV with a header line.');
  }

  const needed = Math.max(columns.date, columns.description, columns.amount, columns.debit ?? 0) + 1;

  for (let index = hasHeader ? first + 1 : first; index < lines.length; index++) {
    const line = (lines[index] as string).trim();
    if (line.length === 0) continue;
    const skip = (reason: SkipReason) => result.skipped.push({ line: index + 1, reason });

    const cells = splitLine(line, delimiter);
    if (cells.length < needed || (exactCells !== null && cells.length !== exactCells)) {
      skip('column-count');
      continue;
    }

    const date = parseCsvDate(cells[columns.date] as string);
    if (date === null) {
      skip('invalid-date');
      continue;
    }
    let cell = cells[columns.amount] as string;
    let negative: boolean | null = null; // null: the sign of the cell decides
    if (columns.debit !== undefined) {
      // Credit and debit columns: the value is in one of them, and the column says the direction.
      const debitCell = cells[columns.debit] as string;
      const hasCredit = !emptyCell(cell);
      const hasDebit = !emptyCell(debitCell);
      if (hasCredit === hasDebit) {
        skip('invalid-amount');
        continue;
      }
      negative = hasDebit;
      if (hasDebit) cell = debitCell;
    }
    const amount = parseAmountText(cell);
    if ('error' in amount) {
      skip(amount.error);
      continue;
    }
    result.rows.push(toRow(date, (cells[columns.description] ?? '').trim() || CSV_DEFAULT_DESCRIPTION, amount.cents, negative ?? amount.negative));
  }

  return result;
}

/** The rows alone, for callers that do not need the skipped lines. */
export function parseCsv(text: string): ParsedRow[] {
  return parseCsvStatement(text).rows;
}
