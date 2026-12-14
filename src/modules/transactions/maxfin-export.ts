/**
 * Mirror of the app in the monthly-sheet ("MaxFin") format: the inverse of parsers/maxfin.parser.ts. Pure functions
 * only (no I/O, no prisma); maxfin-export.loader.ts reads the database and calls buildMaxFinGrid.
 *
 * Grid (10 columns, like the user's monthly tab; every cell is a string):
 *   rows 1-2  title cell "Espelho do Prumo\nMês de <mês> de <ano>" and a blank row
 *   header    "", Descrição, Categoria, Entrada - Previsto, Recebido, À receber, Saída - Previsto, Realizado, Saldo, ""
 *   block 1   Entradas (no Total row), then two blank rows
 *   block 2   Contas fixas, "Total"
 *   block 3   Cartão (the invoice of the month), "Total"
 *   block 4   Débito/pix, "Total"
 *   footer    grand totals, "Economia Prevista", "Saldo" (the importer ignores everything after the third Total)
 *
 * Money is written as the sheet shows it, "R$ 1.300,00" / "-R$ 156,00" (what parseMoneyBR reads; a Google Sheet in
 * pt-BR keeps such a string as a number when written as user-entered). The sheet has no date column, so the day of a
 * row is not part of the mirror (the importer dates every row on day 01 as well).
 */
import { CATEGORY_NAME_DISPLAY, CategoryName } from '../../shared/enums/index.js';
import { COMPETENCE_MONTH_RE, effectiveMonth } from '../../shared/utils/competence.js';
import { isCustomCategoryName, toCustomCategoryId } from '../../shared/utils/categoryHelpers.js';
import { effectiveClosingDay } from '../accounts/closing-day.js';
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';
import { parseInstallment, parseMoneyBR } from './parsers/maxfin.parser.js';
import type { MaxFinSectionKey } from './parsers/maxfin.types.js';

export interface MaxFinExportAccount {
  id: string;
  type: string;
  closingDay: number | null;
  dueDay: number | null;
}

export interface MaxFinExportShare {
  personName: string;
  amount: number;
  direction: 'THEY_OWE_ME' | 'I_OWE_THEM';
}

export interface MaxFinExportTransaction {
  id: string;
  /** INCOME | EXPENSE enter the sheet; TRANSFER and ALLOCATION never do. */
  type: string;
  accountId: string | null;
  /** System enum value or "CUSTOM:<id>". */
  categoryName: string | null;
  description: string | null;
  /** Absolute value. */
  amount: number;
  /** 'YYYY-MM-DD' (the stored day, not shifted by any time zone). */
  date: string;
  notes: string | null;
  paid: boolean;
  competenceMonth: string | null;
  isRefund: boolean;
  installmentNumber: number | null;
  totalInstallments: number | null;
  recurringTransactionId: string | null;
  sourceRef: string | null;
  /** The payment of a card invoice: the purchases are already rows of the card block, so it is not one. */
  isInvoicePayment: boolean;
  shares: MaxFinExportShare[];
  /**
   * Name of the person who paid the expense out of their own pocket (P44; the row has no account then). The row stays in
   * the sheet, in the debit block (the fixed bills when it is a recurrence), with "Pagar a X" in the note column.
   */
  paidByPersonName?: string | null;
  /** Forecast kept when a recurrence generated (or took over) the row; null for any other row. */
  plannedAmount: number | null;
}

export interface MaxFinExportInput {
  /** 'YYYY-MM' */
  month: string;
  accounts: MaxFinExportAccount[];
  /** A superset is fine: the month membership is decided here. */
  transactions: MaxFinExportTransaction[];
  customCategories: Array<{ id: string; name: string }>;
}

export interface MaxFinExportResult {
  month: string;
  tabName: string;
  rows: string[][];
}

const TAB_ABBREVIATIONS = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'] as const;
const MONTH_NAMES = [
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho',
  'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
] as const;
/** The app writes only to tabs that end like this. */
export const MAXFIN_MIRROR_TAB_SUFFIX = ' (Prumo)';

const COLUMNS = 10;
const HEADER = ['', 'Descrição', 'Categoria', 'Entrada - Previsto', 'Recebido', 'À receber', 'Saída - Previsto', 'Realizado', 'Saldo', ''];
const MAX_DESCRIPTION_LENGTH = 255;

function assertMonth(month: string): void {
  if (!COMPETENCE_MONTH_RE.test(month)) throw new Error(`Invalid month "${month}" (expected YYYY-MM)`);
}

/** "2026-12" -> "DEZ (Prumo)". */
export function maxfinTabName(month: string): string {
  assertMonth(month);
  return `${TAB_ABBREVIATIONS[Number(month.slice(5, 7)) - 1]}${MAXFIN_MIRROR_TAB_SUFFIX}`;
}

// Money (integer cents, so sums never drift)

function toCents(amount: number): number {
  return Math.round(amount * 100 + (amount < 0 ? -1e-6 : 1e-6));
}

/** 130000 -> "R$ 1.300,00"; -15600 -> "-R$ 156,00". */
function formatCents(cents: number): string {
  const abs = Math.abs(cents);
  const integer = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cents < 0 ? '-' : ''}R$ ${integer},${String(abs % 100).padStart(2, '0')}`;
}

// Row decisions

function normalizeText(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

function categoryLabel(tx: MaxFinExportTransaction, section: MaxFinSectionKey, customs: Map<string, string>): string {
  const name = tx.categoryName;
  if (name && isCustomCategoryName(name)) {
    const label = customs.get(toCustomCategoryId(name) ?? '');
    if (label) return label;
  } else if (name && name in CATEGORY_NAME_DISPLAY) {
    return CATEGORY_NAME_DISPLAY[name as CategoryName];
  }
  // Income rows need a label: with an empty category the importer would take the description as the category.
  return CATEGORY_NAME_DISPLAY[section === 'income' ? CategoryName.OTHER_INCOME : CategoryName.OTHER_EXPENSES];
}

/** Notes the importer generates itself; they are not the user's text and must not pile up on every round. */
const GENERATED_NOTE = /^(previsto R\$|antecipou \d+ parcelas?|valor negativo na planilha|parcela futura gerada)/;

function userNote(notes: string | null): string | null {
  const kept = (notes ?? '')
    .split(' · ')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !GENERATED_NOTE.test(part));
  return kept.length > 0 ? kept.join(' · ') : null;
}

function shareHint(tx: MaxFinExportTransaction): string | null {
  const [share, ...others] = tx.shares;
  // Open and not confirmed yet, the part of the person does not exist, but the sheet already says who pays
  if (!share && tx.paidByPersonName) return `Pagar a ${tx.paidByPersonName}`;
  if (!share || others.length > 0) return null;
  if (share.direction === 'I_OWE_THEM') return `Pagar a ${share.personName}`;
  const part = toCents(share.amount);
  const total = toCents(tx.amount);
  if (part === total) return `*${share.personName}`;
  if (Math.abs(part * 2 - total) <= 1) return `*Dividir com ${share.personName}`;
  return null;
}

function noteCell(tx: MaxFinExportTransaction): string {
  const note = userNote(tx.notes);
  if (note !== null) return note;
  return shareHint(tx) ?? '';
}

/** Description as the sheet writes it: the plan "N/M" and the anticipation "+K" ride in the text. */
function descriptionCell(tx: MaxFinExportTransaction, category: string): string {
  let text = (tx.description ?? '').replace(/\s+/g, ' ').trim();
  if (text.length === 0) text = category;

  if (tx.installmentNumber && tx.totalInstallments && !parseInstallment(text)) {
    text = `${text} ${tx.installmentNumber}/${tx.totalInstallments}`;
  }
  const installment = parseInstallment(text);
  if (installment && installment.prepaid === 0) {
    const prepaid = /antecipou (\d+) parcelas?/.exec(tx.notes ?? '');
    const k = prepaid ? Number(prepaid[1]) : 0;
    if (k > 0 && installment.number + k <= installment.total) text = `${text} +${k}`;
  }

  // A description the importer would read as a block delimiter or as the carry-over line stays a row.
  const keyword = normalizeText(text);
  if (/^total\s*:?$/.test(keyword) || keyword === 'mes anterior') text = `${text}.`;
  return text.length > MAX_DESCRIPTION_LENGTH ? text.slice(0, MAX_DESCRIPTION_LENGTH) : text;
}

const IMPORTED_SECTION = /^maxfin:\d{4}-\d{2}:(income|bills|debit):/;

function sectionOf(tx: MaxFinExportTransaction, isCard: boolean): MaxFinSectionKey {
  if (isCard) return 'credit';
  const imported = IMPORTED_SECTION.exec(tx.sourceRef ?? '')?.[1] as MaxFinSectionKey | undefined;
  if (imported && !(imported === 'income' && tx.isRefund)) return imported;
  if (tx.type === 'INCOME' && !tx.isRefund) return 'income';
  return tx.recurringTransactionId ? 'bills' : 'debit';
}

/** Does the row belong to the tab of `month`? Cards follow the invoice window of the date; the rest, the reference month. */
function belongsTo(tx: MaxFinExportTransaction, month: string, account: MaxFinExportAccount): boolean {
  if (account.type === 'CREDIT') {
    const window = creditCardInvoiceWindow(Number(month.slice(0, 4)), Number(month.slice(5, 7)), effectiveClosingDay(account));
    return tx.date >= window.start.toISOString().slice(0, 10) && tx.date <= window.end.toISOString().slice(0, 10);
  }
  return effectiveMonth({ date: new Date(`${tx.date}T00:00:00.000Z`), competenceMonth: tx.competenceMonth }) === month;
}

/** Stands for the account of an expense a person paid: not a card, so it follows the reference month. */
const PERSON_PAID_ACCOUNT: MaxFinExportAccount = { id: '', type: 'CHECKING', closingDay: null, dueDay: null };

interface Entry {
  tx: MaxFinExportTransaction;
  /** Signed value of the block: negative when the row is of the opposite type of its block (refund, credit). */
  cents: number;
  /** Signed forecast ("Previsto"), same sign as `cents`. */
  plannedCents: number;
  cells: string[];
}

/** The forecast the sheet importer kept in the note ("previsto R$ 120,00"), or null. */
function noteForecast(notes: string | null): number | null {
  for (const part of (notes ?? '').split(' · ')) {
    const match = /^previsto (.+)$/.exec(part.trim());
    if (match) return parseMoneyBR(match[1]);
  }
  return null;
}

/**
 * "Previsto" of a row, signed like its value. Once paid, the forecast kept apart from the paid amount: the recurrence's
 * (`plannedAmount`) or the one the sheet importer wrote in the note; without one, the amount itself. While open, the
 * current amount is the expectation (a bill corrected before paying shows the corrected value).
 */
function plannedCentsOf(tx: MaxFinExportTransaction, cents: number): number {
  if (!tx.paid) return cents;
  const forecast = tx.plannedAmount ?? noteForecast(tx.notes);
  if (forecast === null) return cents;
  const magnitude = toCents(Math.abs(forecast));
  return cents < 0 ? -magnitude : magnitude;
}

function byDateThenDescription(a: Entry, b: Entry): number {
  if (a.tx.date !== b.tx.date) return a.tx.date < b.tx.date ? -1 : 1;
  const da = a.cells[1] ?? '';
  const db = b.cells[1] ?? '';
  if (da !== db) return da < db ? -1 : 1;
  return a.tx.id < b.tx.id ? -1 : a.tx.id > b.tx.id ? 1 : 0;
}

function blank(): string[] {
  return Array.from({ length: COLUMNS }, () => '');
}

function row(cells: Partial<Record<number, string>>): string[] {
  const out = blank();
  for (const [index, value] of Object.entries(cells)) out[Number(index)] = value ?? '';
  return out;
}

function sum(values: number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

export function buildMaxFinGrid(input: MaxFinExportInput): MaxFinExportResult {
  assertMonth(input.month);
  const accounts = new Map(input.accounts.map((account) => [account.id, account]));
  const customs = new Map(input.customCategories.map((c) => [c.id, c.name]));

  const sections: Record<MaxFinSectionKey, Entry[]> = { income: [], bills: [], credit: [], debit: [] };
  for (const tx of input.transactions) {
    if (tx.type !== 'INCOME' && tx.type !== 'EXPENSE') continue;
    if (tx.isInvoicePayment) continue;
    // A row with no account is out of the sheet, except the expense a person paid (P44): it counts as the user's own
    // spending and the sheet shows it like the user's tab does, "Pagar a X" in the note column.
    const paidByPerson = !tx.accountId && !!tx.paidByPersonName;
    if (!tx.accountId && !paidByPerson) continue;
    const account = tx.accountId ? accounts.get(tx.accountId) : PERSON_PAID_ACCOUNT;
    if (!account || !belongsTo(tx, input.month, account)) continue;

    const section = sectionOf(tx, account.type === 'CREDIT');
    const blockType = section === 'income' ? 'INCOME' : 'EXPENSE';
    const magnitude = toCents(tx.amount);
    const cents = tx.type === blockType ? magnitude : -magnitude;
    const category = categoryLabel(tx, section, customs);
    const value = formatCents(cents);
    const plannedCents = plannedCentsOf(tx, cents);
    const planned = formatCents(plannedCents);
    const note = noteCell(tx);
    const base = { 1: descriptionCell(tx, category), 2: category, 9: note };
    // Like the user's tab: Previsto, Realizado (only once paid) and what is left of the forecast (Saldo / À receber)
    const cells =
      section === 'income'
        ? row({ ...base, 3: planned, ...(tx.paid ? { 4: value } : {}), 5: formatCents(plannedCents - (tx.paid ? cents : 0)) })
        : row({ ...base, 6: planned, ...(tx.paid ? { 7: value } : {}), 8: formatCents(plannedCents - (tx.paid ? cents : 0)) });
    sections[section].push({ tx, cents, plannedCents, cells });
  }
  for (const entries of Object.values(sections)) entries.sort(byDateThenDescription);

  const planned = (entries: Entry[]) => sum(entries.map((e) => e.plannedCents));
  const realized = (entries: Entry[]) => sum(entries.filter((e) => e.tx.paid).map((e) => e.cents));

  const grid: string[][] = [];
  const year = input.month.slice(0, 4);
  grid.push(row({ 0: `Espelho do Prumo\nMês de ${MONTH_NAMES[Number(input.month.slice(5, 7)) - 1]} de ${year}` }));
  grid.push(blank(), blank(), HEADER.slice());

  for (const entry of sections.income) grid.push(entry.cells);
  grid.push(blank(), blank());

  const expenseBlocks: MaxFinSectionKey[] = ['bills', 'credit', 'debit'];
  expenseBlocks.forEach((key, index) => {
    const entries = sections[key];
    for (const entry of entries) grid.push(entry.cells);
    grid.push(row({
      1: 'Total',
      6: formatCents(planned(entries)),
      7: formatCents(realized(entries)),
      8: formatCents(planned(entries) - realized(entries)),
    }));
    if (index < expenseBlocks.length - 1) grid.push(blank());
  });
  grid.push(blank());

  const expenses = expenseBlocks.flatMap((key) => sections[key]);
  const inPlanned = planned(sections.income);
  const inRealized = realized(sections.income);
  const outPlanned = planned(expenses);
  const outRealized = realized(expenses);
  grid.push(
    row({
      3: formatCents(inPlanned),
      4: formatCents(inRealized),
      5: formatCents(inPlanned - inRealized),
      6: formatCents(outPlanned),
      7: formatCents(outRealized),
      8: formatCents(inRealized - outRealized),
    }),
  );
  // The tab's own formula, so the cell closes with its rows (the app forecasts go in as rows, maxfin-export.pending.ts)
  grid.push(row({ 3: 'Economia Prevista', 6: formatCents(inPlanned - outPlanned) }));
  grid.push(row({ 3: 'Saldo', 6: formatCents(inRealized - outRealized) }));

  return { month: input.month, tabName: maxfinTabName(input.month), rows: grid };
}
