/**
 * Card purchases from Open Finance (P50 02; replaces decision 3 of the P25, where the card was only checked). For each
 * Pluggy card account linked to a Prumo card, the purchases paid at once (DEBIT, no installment) are handled like the
 * lines of a bank account:
 *
 * - a line already referenced (`pluggy:<id>`) or already drafted (`of:<id>`) is left alone;
 * - a POSTED line whose purchase Prumo already has on the card (an expense of the same value up to 3 days away, not in
 *   installments and not referenced to another line) only gets the reference, whatever its day;
 * - else, only from the day the card import started (`import_from` of the link, written on the first run: the past is
 *   only referenced, never drafted) and when no notification of it is waiting in the box, it becomes a PENDING capture
 *   of the 'open-finance' package (`kind: 'CARD_PURCHASE'`, the Prumo card in `accountId`).
 *
 * PENDING lines are left for a later run (Pluggy may change their id or value when it posts them); credits (refunds,
 * "Pagamento recebido") and installments are other tickets (P50 07 and 03). A card that cannot be read is reported and
 * does not stop the import of the bank accounts. Plans only: the caller writes the rows.
 */
import type { AnalyzeLink } from './open-finance.analyze.js';
import { PluggyError, type PluggyClient } from './pluggy.client.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** How far the Prumo purchase may be from the bank's day (the notification, the OFX and the bank may disagree). */
export const CARD_MATCH_DAYS = 3;
const REF_PREFIX = 'pluggy:';

const SAO_PAULO_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

export interface CardImportDb {
  openFinanceLink: { update(args: unknown): Promise<unknown> };
  transaction: {
    findMany(args: unknown): Promise<
      Array<{ id: string; type: string; accountId: string | null; amount: unknown; date: Date; totalInstallments?: number | null }>
    >;
  };
}

export interface CardLine {
  id: string;
  /** Prumo card. */
  accountId: string;
  cents: number;
  /** Sao Paulo day of the purchase ('YYYY-MM-DD'). */
  day: string;
  description: string;
  posted: boolean;
  cardLast4: string | null;
}

export interface CardImportPlan {
  refRows: Array<{ householdId: string; transactionId: string; ref: string }>;
  captures: Array<{ dedupKey: string; text: string; postedAt: Date; parsed: Record<string, unknown> }>;
  /** Card links that could not be read, with the reason (a Pluggy failure; never a key). */
  failed: Array<{ linkId: string | undefined; itemId: string; reason: string }>;
}

const ymd = (date: Date): string => date.toISOString().slice(0, 10);
const daysApart = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS;
const shiftDay = (day: string, days: number) => ymd(new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS));
const isFatal = (e: unknown) => e instanceof PluggyError && (e.kind === 'auth' || e.kind === 'not_configured');

export async function planCardImport(input: {
  householdId: string;
  db: CardImportDb;
  client: PluggyClient;
  cardLinks: ReadonlyArray<AnalyzeLink & { pluggyAccountId: string; accountId: string }>;
  from: string;
  today: string;
  /** Line already referenced or drafted by an earlier run. */
  handled: (lineId: string) => boolean;
  /** Prumo transactions already referenced to a bank line: never offered to another one. */
  takenTransactionIds: ReadonlySet<string>;
  /** A notification of the same move is still waiting in the box (it takes the notification, once). */
  waitingInBox: (type: 'EXPENSE' | 'INCOME', cents: number, day: string) => boolean;
  /** The dedupKey of the capture of a bank line. */
  draftKey: (lineId: string) => string;
  /** The instant a capture of that day is posted at. */
  postedAt: (day: string) => Date;
}): Promise<CardImportPlan> {
  const { householdId, db, today } = input;
  const plan: CardImportPlan = { refRows: [], captures: [], failed: [] };
  const lines: CardLine[] = [];
  const startOf = new Map<string, string>();

  for (const link of input.cardLinks) {
    let rows;
    try {
      rows = await input.client.listTransactions(link.pluggyAccountId, { from: input.from, to: today });
    } catch (error) {
      if (isFatal(error) || !(error instanceof PluggyError)) throw error;
      plan.failed.push({ linkId: link.id, itemId: link.pluggyItemId, reason: error.message });
      continue;
    }
    let start = link.importFrom ? ymd(link.importFrom) : null;
    if (!start) {
      start = today;
      await db.openFinanceLink.update({ where: { id: link.id }, data: { importFrom: new Date(`${today}T00:00:00Z`) } });
    }
    startOf.set(link.accountId, start);
    for (const t of rows) {
      const cents = Math.abs(Math.round(t.amount * 100));
      if (t.type !== 'DEBIT' || t.installment || cents === 0 || input.handled(t.id)) continue;
      lines.push({
        id: t.id,
        accountId: link.accountId,
        cents,
        day: t.at ? SAO_PAULO_DAY.format(new Date(t.at)) : t.date,
        description: t.description.trim(),
        posted: t.status === 'POSTED',
        cardLast4: t.card?.cardLast4 ?? null,
      });
    }
  }
  if (lines.length === 0) return plan;

  const cards = [...startOf.keys()];
  const prumo = (
    await db.transaction.findMany({
      where: {
        householdId,
        accountId: { in: cards },
        type: 'EXPENSE',
        date: {
          gte: new Date(`${shiftDay(input.from, -CARD_MATCH_DAYS)}T00:00:00Z`),
          lte: new Date(`${shiftDay(today, CARD_MATCH_DAYS)}T00:00:00Z`),
        },
      },
      select: { id: true, type: true, accountId: true, amount: true, date: true, totalInstallments: true },
    })
  )
    .filter((r) => r.type === 'EXPENSE' && !!r.accountId && cards.includes(r.accountId) && !((r.totalInstallments ?? 1) > 1))
    .filter((r) => !input.takenTransactionIds.has(r.id))
    .map((r) => ({ id: r.id, accountId: r.accountId!, cents: Math.abs(Math.round(Number(r.amount) * 100)), day: ymd(r.date) }));
  const used = new Set<string>();

  const ordered = lines.filter((l) => l.posted).sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
  for (const line of ordered) {
    const pair = prumo
      .filter((p) => !used.has(p.id) && p.accountId === line.accountId && p.cents === line.cents && daysApart(p.day, line.day) <= CARD_MATCH_DAYS)
      .sort((a, b) => daysApart(a.day, line.day) - daysApart(b.day, line.day) || a.day.localeCompare(b.day) || a.id.localeCompare(b.id))[0];
    if (pair) {
      used.add(pair.id);
      plan.refRows.push({ householdId, transactionId: pair.id, ref: `${REF_PREFIX}${line.id}` });
      continue;
    }
    if (line.day < startOf.get(line.accountId)!) continue;
    if (input.waitingInBox('EXPENSE', line.cents, line.day)) continue;
    plan.captures.push({
      dedupKey: input.draftKey(line.id),
      text: line.description,
      postedAt: input.postedAt(line.day),
      parsed: {
        kind: 'CARD_PURCHASE',
        type: 'EXPENSE',
        method: 'CREDIT',
        amountCents: line.cents,
        amount: line.cents / 100,
        description: line.description,
        ...(line.description ? { merchant: line.description } : {}),
        accountId: line.accountId,
        source: 'open-finance',
        pluggyTransactionId: line.id,
        ...(line.cardLast4 ? { cardLast4: line.cardLast4 } : {}),
      },
    });
  }
  return plan;
}
