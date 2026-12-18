/**
 * Income checked against Open Finance (carteira L11). The income the broker paid, as the transactions of the linked
 * broker account in Pluggy show it ("RENDIMENTOS DE CLIENTES <TICKER> S/ N", "Pgto Juros ... | <title>"), against the
 * INCOME movements of the positions of that account, over the last 90 days:
 * - paid and not launched: a bank income with no INCOME of the same position within 3 days and 1 cent (or none launched
 *   from it, `sourceRef = pluggy:<transaction id>`);
 * - launched and not seen at the bank: an INCOME older than 7 days, inside the window, with no bank income (it may be a
 *   double launch). History settled outside the cash (`outsideCash`) never shows at the bank and is left out;
 * - unrecognized: an income text whose ticker or title is no position of the account (a new text from Pluggy is a
 *   warning, never a launch).
 *
 * Pluggy only warns (P25): nothing is written by the check. `launchIncomes` writes only what the user chose, after
 * reading Pluggy again, and the reference `pluggy:<id>` (unique per household) keeps the same income from being launched
 * twice, the same mechanism of the XP capture.
 */
import { blockedText } from '../open-finance/open-finance.analyze.js';
import type { PluggyClient, PluggyTransaction } from '../open-finance/pluggy.client.js';
import { NotFoundError } from '../../shared/errors/index.js';
import { createMovement, loadPosition } from './investments.service.js';
import type { AppLocale } from '../../shared/i18n/locale.js';

export const INCOME_WINDOW_DAYS = 90;
const DATE_TOLERANCE_DAYS = 3;
const CENTS_TOLERANCE = 1;
const UNSEEN_AFTER_DAYS = 7;
export const PLUGGY_REF_PREFIX = 'pluggy:';

export interface IncomePosition {
  id: string;
  kind: string;
  ticker: string | null;
  name: string;
  closedAt: string | null;
}

export interface IncomeMovement {
  id: string;
  positionId: string;
  /** 'YYYY-MM-DD' */
  date: string;
  amountCents: number;
  sourceRef: string | null;
  outsideCash: boolean;
}

export interface MissingIncome {
  transactionId: string;
  positionId: string;
  /** The ticker, or the name of a fixed income position. */
  label: string;
  date: string;
  amountCents: number;
}

export interface UnseenIncome {
  movementId: string;
  positionId: string;
  label: string;
  date: string;
  amountCents: number;
}

export interface UnrecognizedIncome {
  transactionId: string;
  date: string;
  amountCents: number;
  description: string;
}

const INCOME_TEXT = /\b(RENDIMENTOS?|DIVIDENDOS?|JUROS|JCP)\b/i;
const TICKER = /\b([A-Z]{4}\d{1,2}[A-Z]?)\b/gi;
const BUYS_AND_SALES = /\b(COMPRA|VENDA|LIQUIDA[CÇ][AÃ]O)\b/i;

const normalize = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

/**
 * The position a bank text pays: the ticker of an open exchange position, or the title after "|" of a fixed income
 * position (same name, ignoring case and accents). 'unrecognized' when the text is income but names no position; null
 * when it is no income at all.
 */
export function recognizeIncome(description: string, positions: readonly IncomePosition[]): { positionId: string } | 'unrecognized' | null {
  if (!INCOME_TEXT.test(description) || BUYS_AND_SALES.test(description)) return null;
  const bar = description.lastIndexOf('|');
  if (bar >= 0) {
    const title = normalize(description.slice(bar + 1));
    const fixed = title ? positions.find((p) => p.kind === 'FIXED_INCOME' && normalize(p.name) === title) : undefined;
    if (fixed) return { positionId: fixed.id };
  }
  const tickers = [...description.matchAll(TICKER)].map((m) => m[1].toUpperCase());
  const byTicker = (closed: boolean) =>
    positions.find((p) => p.kind === 'STOCK_EXCHANGE' && p.ticker && tickers.includes(p.ticker.toUpperCase()) && (p.closedAt !== null) === closed);
  const stock = byTicker(false) ?? byTicker(true);
  return stock ? { positionId: stock.id } : 'unrecognized';
}

const dayNumber = (day: string): number => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);
const dayString = (n: number): string => new Date(n * 86_400_000).toISOString().slice(0, 10);
const labelOf = (p: IncomePosition): string => p.ticker ?? p.name;

/** The bank income of the window against the INCOME movements of Prumo. Pure. */
export function matchIncomes(input: {
  bank: readonly PluggyTransaction[];
  positions: readonly IncomePosition[];
  movements: readonly IncomeMovement[];
  today: string;
  windowDays?: number;
}): { missing: MissingIncome[]; unseen: UnseenIncome[]; unrecognized: UnrecognizedIncome[] } {
  const today = dayNumber(input.today);
  const start = today - (input.windowDays ?? INCOME_WINDOW_DAYS);
  const byId = new Map(input.positions.map((p) => [p.id, p]));
  const used = new Set<string>();
  const missing: MissingIncome[] = [];
  const unrecognized: UnrecognizedIncome[] = [];

  const credits = input.bank
    .filter((t) => t.type === 'CREDIT' && t.amount > 0 && dayNumber(t.date) >= start && dayNumber(t.date) <= today)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  // Launched from the bank transaction itself: paired whatever the date or value.
  const launched = new Set<string>();
  for (const m of input.movements) {
    if (m.sourceRef?.startsWith(PLUGGY_REF_PREFIX)) {
      launched.add(m.sourceRef.slice(PLUGGY_REF_PREFIX.length));
      used.add(m.id);
    }
  }

  for (const t of credits) {
    const cents = Math.round(t.amount * 100);
    const found = recognizeIncome(t.description, input.positions);
    if (found === null) continue;
    if (found === 'unrecognized') {
      unrecognized.push({ transactionId: t.id, date: t.date, amountCents: cents, description: t.description });
      continue;
    }
    if (launched.has(t.id)) continue;
    const day = dayNumber(t.date);
    const pair = input.movements
      .filter((m) => !used.has(m.id) && m.positionId === found.positionId)
      .filter((m) => Math.abs(dayNumber(m.date) - day) <= DATE_TOLERANCE_DAYS && Math.abs(m.amountCents - cents) <= CENTS_TOLERANCE)
      .sort((a, b) => Math.abs(dayNumber(a.date) - day) - Math.abs(dayNumber(b.date) - day))[0];
    if (pair) {
      used.add(pair.id);
      continue;
    }
    missing.push({ transactionId: t.id, positionId: found.positionId, label: labelOf(byId.get(found.positionId)!), date: t.date, amountCents: cents });
  }

  const unseen: UnseenIncome[] = input.movements
    .filter((m) => !used.has(m.id) && !m.outsideCash && byId.has(m.positionId))
    .filter((m) => dayNumber(m.date) >= start && dayNumber(m.date) <= today - UNSEEN_AFTER_DAYS)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
    .map((m) => ({ movementId: m.id, positionId: m.positionId, label: labelOf(byId.get(m.positionId)!), date: m.date, amountCents: m.amountCents }));

  return { missing, unseen, unrecognized };
}

// ------------------------------------------------------------------------------------------------ reading

export interface IncomeCheckDb {
  openFinanceLink: { findMany(args: unknown): Promise<Array<{ pluggyItemId: string; pluggyAccountId: string | null; accountId: string | null }>> };
  account: { findMany(args: unknown): Promise<Array<{ id: string; name: string; type: string }>> };
  investmentPosition: {
    findMany(args: unknown): Promise<Array<{ id: string; kind: string; ticker: string | null; name: string; closedAt: Date | null }>>;
  };
  investmentMovement: {
    findMany(args: unknown): Promise<Array<{ id: string; positionId: string; date: Date; amount: unknown; sourceRef: string | null; outsideCash: boolean }>>;
  };
}

export type IncomeCheckAccount =
  | { prumoAccountId: string; accountName: string; blocked: string }
  | {
      prumoAccountId: string;
      accountName: string;
      blocked: null;
      missing: MissingIncome[];
      unseen: UnseenIncome[];
      unrecognized: UnrecognizedIncome[];
    };

type Client = Pick<PluggyClient, 'getItem' | 'listTransactions'>;

interface CheckInput {
  householdId: string;
  db: IncomeCheckDb;
  client: Client;
  /** 'YYYY-MM-DD' */
  today: string;
  /** Language of the account asking, for the "blocked" text; Portuguese when absent (the daily job). */
  locale?: AppLocale;
}

const toCents = (amount: unknown): number => Math.round(Number(amount) * 100);

/** Every link to an investment account: its bank income against its INCOME movements. Reads only. */
export async function checkIncomes(input: CheckInput): Promise<{ windowDays: number; accounts: IncomeCheckAccount[] }> {
  const accounts = await readAccounts(input);
  return { windowDays: INCOME_WINDOW_DAYS, accounts: accounts.map((a) => a.view) };
}

async function readAccounts(input: CheckInput) {
  const links = (
    await input.db.openFinanceLink.findMany({
      where: { householdId: input.householdId, pluggyAccountId: { not: null }, accountId: { not: null } },
      select: { pluggyItemId: true, pluggyAccountId: true, accountId: true },
      orderBy: { createdAt: 'asc' },
    })
  ).filter((l) => l.pluggyAccountId && l.accountId);
  if (links.length === 0) return [];
  const accounts = await input.db.account.findMany({
    where: { id: { in: links.map((l) => l.accountId!) }, householdId: input.householdId, type: 'INVESTMENT' },
    select: { id: true, name: true, type: true },
  });

  const today = dayNumber(input.today);
  const fetchFrom = dayString(today - INCOME_WINDOW_DAYS - DATE_TOLERANCE_DAYS);
  const read: Array<{ view: IncomeCheckAccount; positions: IncomePosition[] }> = [];
  for (const link of links) {
    const account = accounts.find((a) => a.id === link.accountId && a.type === 'INVESTMENT');
    if (!account) continue;
    const item = await input.client.getItem(link.pluggyItemId);
    const blocked = blockedText(item.status, item.executionStatus, input.locale);
    if (blocked) {
      read.push({ view: { prumoAccountId: account.id, accountName: account.name, blocked }, positions: [] });
      continue;
    }
    const positions = (
      await input.db.investmentPosition.findMany({
        where: { householdId: input.householdId, accountId: account.id, study: false }, // carteira L20: not held
        select: { id: true, kind: true, ticker: true, name: true, closedAt: true },
      })
    ).map((p) => ({ id: p.id, kind: p.kind, ticker: p.ticker, name: p.name, closedAt: p.closedAt ? p.closedAt.toISOString().slice(0, 10) : null }));
    const movements: IncomeMovement[] =
      positions.length === 0
        ? []
        : (
            await input.db.investmentMovement.findMany({
              where: {
                householdId: input.householdId,
                positionId: { in: positions.map((p) => p.id) },
                type: 'INCOME',
                date: { gte: new Date(`${fetchFrom}T00:00:00Z`) },
              },
              select: { id: true, positionId: true, date: true, amount: true, sourceRef: true, outsideCash: true },
            })
          ).map((m) => ({
            id: m.id,
            positionId: m.positionId,
            date: m.date.toISOString().slice(0, 10),
            amountCents: toCents(m.amount),
            sourceRef: m.sourceRef,
            outsideCash: m.outsideCash,
          }));
    const bank = await input.client.listTransactions(link.pluggyAccountId!, { from: fetchFrom, to: input.today });
    read.push({
      view: { prumoAccountId: account.id, accountName: account.name, blocked: null, ...matchIncomes({ bank, positions, movements, today: input.today }) },
      positions,
    });
  }
  return read;
}

// ------------------------------------------------------------------------------------------------ launching

export type CreateIncomeResult = 'created' | 'exists' | 'closed';
export type CreateIncome = (positionId: string, input: { date: string; amountCents: number; sourceRef: string }) => Promise<CreateIncomeResult>;

export interface LaunchResult {
  launched: MissingIncome[];
  /** changed: no longer paid and not launched when read again (launched by another path, or gone); already: the reference exists; closed: the position was closed. */
  skipped: Array<{ transactionId: string; reason: 'changed' | 'already' | 'closed' }>;
}

/**
 * Launches the chosen bank incomes ("Lançar" one, or "Lançar todos" after the confirmation list). Pluggy is read again:
 * only an income still paid and not launched is written, with the values read now; anything else is reported.
 */
export async function launchIncomes(input: CheckInput & { transactionIds: readonly string[]; createIncome: CreateIncome }): Promise<LaunchResult> {
  const accounts = await readAccounts(input);
  const missing = new Map<string, MissingIncome>();
  for (const { view } of accounts) {
    if (view.blocked === null) for (const m of view.missing) missing.set(m.transactionId, m);
  }
  const result: LaunchResult = { launched: [], skipped: [] };
  for (const id of [...new Set(input.transactionIds)]) {
    const item = missing.get(id);
    if (!item) {
      result.skipped.push({ transactionId: id, reason: 'changed' });
      continue;
    }
    const outcome = await input.createIncome(item.positionId, { date: item.date, amountCents: item.amountCents, sourceRef: `${PLUGGY_REF_PREFIX}${id}` });
    if (outcome === 'created') result.launched.push(item);
    else result.skipped.push({ transactionId: id, reason: outcome === 'exists' ? 'already' : 'closed' });
  }
  return result;
}

/** The writer of the routes: the service of the position screen (the same checks), never a Transaction or a balance. */
export function createIncomeMovement(householdId: string): CreateIncome {
  return async (positionId, input) => {
    const position = await loadPosition(positionId);
    if (position.householdId !== householdId) throw new NotFoundError('Position');
    try {
      await createMovement(position, {
        type: 'INCOME',
        date: input.date,
        amount: input.amountCents / 100,
        sourceRef: input.sourceRef,
        notes: 'Lançado pela conferência do Open Finance',
      });
      return 'created';
    } catch (e) {
      // AppError resets the prototype, so subclasses are told apart by status and code (P49 ticket 14), never by the sentence.
      const { statusCode: status, code } = (e ?? {}) as { statusCode?: number; code?: string };
      if (status === 409) return 'exists';
      if (code === 'POSITION_CLOSED') return 'closed';
      throw e;
    }
  };
}
