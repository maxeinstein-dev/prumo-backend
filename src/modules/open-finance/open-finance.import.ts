/**
 * Open Finance import (P25 L2b2). Run daily by the job (L2c) or by hand (POST /open-finance/import). For every linked
 * bank account (decisions of 27/11/2026):
 *
 * - Lines Prumo already has get a reference (`TransactionExternalRef`, ref `pluggy:<id>`): nothing else is written.
 * - Lines missing in Prumo become drafts in the captures box (package 'open-finance', the Prumo account already in the
 *   reading), but only from the day the import started for that account (`import_from`, set on the first run): the
 *   past is only checked, never drafted.
 * - A move between two linked accounts becomes one transfer draft: two captures with the same pairKey (the box offers
 *   them together, see capture-transfer).
 * - The savings' yield becomes one income draft per day it comes in, with Prumo's share only (open-finance.savings),
 *   from the start of the import on; none when the share is unknown or rounds to zero.
 * - A move into (or out of) a savings of a goal becomes a draft of its own (kind SAVINGS_MOVE, captures.savings.ts), and
 *   each reading stores the estimate of every savings; a connection that is not read leaves the last one as it was.
 * - An item whose authorization expired is not read; its links keep the reason in `last_error`.
 *
 * - A Pix of a bank account whose notification (or Mercado Pago e-mail) is still waiting in the box completes that
 *   notification instead of becoming a draft (P50 05, the same rule as the card): the notification takes the bank data,
 *   the line becomes a hidden mark. Moves between own accounts, the savings and their yield stay as they were. A line
 *   whose notification has no known account is not drafted (the next run sees it again).
 * - The linked cards: their purchases paid at once become drafts too, from the start of the card import on, and the ones
 *   Prumo already has get the reference (P50 02, open-finance.card-import.ts). A card purchase whose notification still
 *   waits in the box completes that notification instead (P50 04, one capture per purchase).
 *
 * Idempotent: lines already referenced or drafted are left out, Prumo transactions already referenced are never offered
 * to another line, and every write skips duplicates (`dedupKey` and `ref` are unique per household).
 */
import { createHash } from 'node:crypto';

import { PARSER_VERSION } from '../captures/parsers/index.js';
import { OPEN_FINANCE_PACKAGE } from '../captures/open-finance-package.js';
import { analyzeOpenFinance, ymd, type AnalyzeDb } from './open-finance.analyze.js';
import type { BankLine } from './open-finance.classify.js';
import { planCardImport, type WaitingNotification } from './open-finance.card-import.js';
import { buildSuggestion, type SuggestionCardRule, type SuggestionRule } from '../captures/capture-suggestion.js';
import { effectiveAccountRules } from '../captures/capture-bank-accounts.js';
import { bankMergePairs, bankOf, mergedReading, outsideAccountMerge, type MergeBankLine } from '../captures/capture-bank-merge.js';
import { readingOf } from '../captures/capture-pairing.js';
import { adjustOf } from '../captures/capture-adjust.js';
import { ANCHOR_LAG_DAYS, estimatedSavingsBalance, savingsMovesOfGoals, splitYieldsByDay, type SavingsConfig } from './open-finance.savings.js';
import type { PluggyClient } from './pluggy.client.js';

export const IMPORT_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const REF_PREFIX = 'pluggy:';
const DRAFT_TITLE = 'Open Finance';

export interface ImportDb extends AnalyzeDb {
  openFinanceLink: AnalyzeDb['openFinanceLink'] & { update(args: unknown): Promise<unknown> };
  openFinanceSavings: AnalyzeDb['openFinanceSavings'] & { update(args: unknown): Promise<unknown> };
  transactionExternalRef: {
    findMany(args: unknown): Promise<Array<{ ref: string; transactionId: string }>>;
    createMany(args: { data: Array<Record<string, unknown>>; skipDuplicates?: boolean }): Promise<unknown>;
  };
  capturedNotification: {
    findMany(args: unknown): Promise<Array<{ id?: string; dedupKey: string; package?: string; status?: string; postedAt?: Date; transactionId?: string | null; parsed?: unknown }>>;
    createMany(args: { data: Array<Record<string, unknown>>; skipDuplicates?: boolean }): Promise<unknown>;
    /** P50 04: the bank data written into a notification (P50 15: a new line into its capture), only while still PENDING. */
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  /** P50 04: the card of a notification comes from the same rules as its suggestion. */
  captureAccountRule: { findMany(args: unknown): Promise<SuggestionRule[]> };
  captureCardRule: { findMany(args: unknown): Promise<SuggestionCardRule[]> };
  householdMember: { findFirst(args: unknown): Promise<{ userId: string } | null> };
}

export interface ImportResult {
  refs: number;
  drafts: number;
  transferDrafts: number;
  yieldDrafts: number;
  blocked: Array<{ itemId: string; reason: string }>;
  /** P50 02: captures of card purchases only the bank saw, and card purchases Prumo had that got the reference. */
  cardDrafts: number;
  cardRefs: number;
  /** P50 06: items "O banco mostra diferente" (a purchase Prumo has that the bank shows in installments or with another value). */
  cardAdjusts: number;
  /** P50 02: card accounts that could not be read (the bank accounts were imported anyway). */
  cardFailed: Array<{ itemId: string; reason: string }>;
  /** P50 04: card purchases whose notification, still waiting in the box, took the bank data (no second capture). */
  cardMerged: number;
  /** P50 05: Pix of a bank account whose notification, still waiting in the box, took the bank data. */
  accountMerged: number;
  /** P50 15: card lines the bank listed (every kind), not posted yet (open bill) and posted. */
  cardPending: number;
  cardPosted: number;
}

/** dedupKey of the draft of a bank line (VarChar(40)): 'of:' + the Pluggy id, or a hash of it when too long. */
export function draftKey(lineId: string): string {
  const key = `of:${lineId}`;
  return key.length <= 40 ? key : `of:${createHash('sha1').update(lineId).digest('hex').slice(0, 37)}`;
}

const foldName = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

const yieldKey = (prumoAccountId: string, date: string) => `of:y:${prumoAccountId.slice(0, 8)}:${date}`;
const postedAt = (date: string) => new Date(`${date}T15:00:00.000Z`); // noon in Brasília: the bank gives only the day

function previousMonthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
}

function reading(line: BankLine, extra: Record<string, unknown> = {}) {
  const cents = Math.abs(line.cents);
  return {
    kind: line.cents < 0 ? 'PIX_OUT' : 'PIX_IN',
    type: line.cents < 0 ? 'EXPENSE' : 'INCOME',
    amountCents: cents,
    amount: cents / 100,
    description: line.description,
    accountId: line.prumoAccountId,
    source: 'open-finance',
    pluggyTransactionId: line.id,
    ...(line.savingsName ? { savingsName: line.savingsName } : {}),
    ...extra,
  };
}

export async function importOpenFinance(input: {
  householdId: string;
  db: ImportDb;
  client: PluggyClient;
  now?: Date;
}): Promise<ImportResult> {
  const { householdId, db } = input;
  const now = input.now ?? new Date();
  const today = ymd(now);
  const thirtyDays = ymd(new Date(now.getTime() - IMPORT_DAYS * DAY_MS));
  // The whole previous month is read too, for its yield draft.
  const from = [thirtyDays, previousMonthStart(now)].sort()[0];

  const knownRefs = await db.transactionExternalRef.findMany({
    where: { householdId, ref: { startsWith: REF_PREFIX } },
    select: { ref: true, transactionId: true },
  });
  const referencedLines = new Set(knownRefs.map((r) => r.ref.slice(REF_PREFIX.length)));
  const drafted = await db.capturedNotification.findMany({ where: { householdId, package: OPEN_FINANCE_PACKAGE }, select: { id: true, dedupKey: true, status: true, postedAt: true, transactionId: true, parsed: true } });
  const bankLines = new Map<string, string[]>();
  for (const r of knownRefs) bankLines.set(r.transactionId, [...(bankLines.get(r.transactionId) ?? []), r.ref.slice(REF_PREFIX.length)]);
  const knownDrafts = new Set(drafted.map((c) => c.dedupKey));
  // P50 06: the purchases that already had an item "O banco mostra diferente" (pending, applied or kept).
  const adjustedTransactionIds = new Set(drafted.map((c) => adjustOf(c.parsed)?.transactionId).filter((id): id is string => !!id));

  const analysis = await analyzeOpenFinance({
    householdId,
    db,
    client: input.client,
    from,
    to: today,
    coverSavings: true,
    handled: (line) => referencedLines.has(line.id) || knownDrafts.has(draftKey(line.id)),
    takenTransactionIds: new Set(knownRefs.map((r) => r.transactionId)),
  });
  const { result, savings } = analysis;

  // Start of the drafts per account: today on the first run.
  const startOf = new Map<string, string>();
  for (const link of analysis.readLinks) {
    let start = link.importFrom ? ymd(link.importFrom) : null;
    if (!start) {
      start = today;
      await db.openFinanceLink.update({ where: { id: link.id }, data: { importFrom: new Date(`${today}T00:00:00Z`) } });
    }
    startOf.set(link.pluggyAccountId, start);
  }
  const draftable = (line: BankLine) => {
    const start = startOf.get(line.pluggyAccountId);
    return !!start && line.date >= start;
  };

  // References for what Prumo already has (any day of the period).
  const refRows = [
    ...result.matched.map((m) => ({ line: m.line, transactionId: m.transactionId })),
    ...result.matchedPassthrough.map((m) => ({ line: m.line, transactionId: m.transactionId })),
    ...result.matchedTransfers.flatMap((m) => [
      { line: m.transfer.out, transactionId: m.transactionId },
      { line: m.transfer.in, transactionId: m.transactionId },
    ]),
  ].map(({ line, transactionId }) => ({ householdId, transactionId, ref: `${REF_PREFIX}${line.id}` }));

  // Notifications still waiting in the box (not yet a transaction): the same move must not get a second draft. The line
  // is left for the next run, when the notification is either confirmed (then referenced) or dismissed (then drafted).
  const waiting = (
    await db.capturedNotification.findMany({
      where: {
        householdId,
        status: 'PENDING',
        postedAt: { gte: new Date(Date.parse(`${from}T00:00:00Z`) - DAY_MS), lte: new Date(Date.parse(`${today}T00:00:00Z`) + 2 * DAY_MS) },
      },
      select: { id: true, dedupKey: true, package: true, status: true, postedAt: true, parsed: true },
    })
  ).filter((c) => c.package !== OPEN_FINANCE_PACKAGE && c.status === 'PENDING' && c.postedAt);
  const usedWaiting = new Set<string>();
  // A notification a posted bank line already completed (P50 04) waits for nothing else.
  for (const c of waiting) {
    const bank = bankOf(c.parsed);
    if (bank && !bank.pending) usedWaiting.add(c.dedupKey);
  }
  const waitingInBox = (line: BankLine): boolean => waitingFor(line.cents < 0 ? 'EXPENSE' : 'INCOME', Math.abs(line.cents), line.date);
  const waitingFor = (type: 'EXPENSE' | 'INCOME', cents: number, date: string): boolean => {
    const hit = waiting.find((c) => {
      const parsed = (c.parsed ?? {}) as Record<string, unknown>;
      // The device's day in Brasília (UTC-3).
      const day = ymd(new Date(c.postedAt!.getTime() - 3 * 60 * 60 * 1000));
      return (
        !usedWaiting.has(c.dedupKey) &&
        parsed.type === type &&
        parsed.amountCents === cents &&
        Math.abs(Date.parse(`${day}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) <= DAY_MS
      );
    });
    if (hit) usedWaiting.add(hit.dedupKey);
    return !!hit;
  };

  // P50 05: a Pix whose notification waits in the box completes it (one capture per move), before any wait below.
  const accountLines = result.missing.filter((line) => draftable(line) && line.kind === 'candidate' && !line.savingsName);
  const notifications =
    accountLines.length > 0 || analysis.cardLinks.length > 0 ? await waitingNotifications(householdId, db, waiting.filter((c) => !usedWaiting.has(c.dedupKey))) : [];
  const outside = outsideAccountMerge(
    waiting.filter((c) => c.id).map((c) => ({ id: c.id!, package: c.package ?? '', status: c.status ?? '', postedAt: c.postedAt!, parsed: c.parsed })),
  );
  const asAccountLine = (line: BankLine): MergeBankLine => ({
    id: line.id,
    accountId: line.prumoAccountId,
    type: line.cents < 0 ? 'EXPENSE' : 'INCOME',
    cents: Math.abs(line.cents),
    day: line.date,
    place: line.description || null,
  });
  const byNotification = new Map(notifications.map((n) => [n.id, n]));
  const lineById = new Map(accountLines.map((line) => [line.id, line]));
  const merges: Array<{ notificationId: string; parsed: Record<string, unknown>; mark: Record<string, unknown>; account: boolean }> = [];
  for (const pair of bankMergePairs(notifications.filter((n) => !outside.has(n.id)), accountLines.map(asAccountLine))) {
    const line = lineById.get(pair.lineId)!;
    const notification = byNotification.get(pair.notificationId)!;
    merges.push({
      notificationId: notification.id,
      parsed: mergedReading(notification.parsed, { pluggyTransactionId: line.id, amountCents: Math.abs(line.cents), date: line.date }),
      mark: { dedupKey: draftKey(line.id), text: line.description, postedAt: postedAt(line.date), parsed: reading(line, { mergedInto: notification.id }), status: 'DISMISSED' },
      account: true,
    });
    usedWaiting.add(notification.dedupKey);
  }
  const mergedLines = new Set(merges.map((m) => (m.mark.parsed as { pluggyTransactionId: string }).pluggyTransactionId));

  // Drafts.
  const captures: Array<Record<string, unknown>> = [];
  let drafts = 0;
  let transferDrafts = 0;
  let yieldDrafts = 0;
  for (const line of result.missing) {
    if (!draftable(line) || mergedLines.has(line.id) || waitingInBox(line)) continue;
    captures.push({ dedupKey: draftKey(line.id), text: line.description, postedAt: postedAt(line.date), parsed: reading(line) });
    drafts++;
  }
  for (const transfer of result.missingTransfers) {
    if (!draftable(transfer.out) || !draftable(transfer.in)) continue;
    const pairKey = draftKey(transfer.out.id);
    const at = postedAt(transfer.out.date);
    captures.push({ dedupKey: draftKey(transfer.out.id), text: transfer.out.description, postedAt: at, parsed: reading(transfer.out, { pairKey }) });
    captures.push({
      dedupKey: draftKey(transfer.in.id),
      text: transfer.in.description,
      postedAt: at,
      parsed: reading(transfer.in, { pairKey, warning: 'POSSIBLE_OWN_TRANSFER' }),
    });
    transferDrafts++;
  }
  // Money put into, or taken out of, a savings of a goal: it changes the account and is neither spending nor income.
  for (const { line, savings: config } of savingsMovesOfGoals(analysis.lines, savings)) {
    if (!draftable(line) || referencedLines.has(line.id) || knownDrafts.has(draftKey(line.id))) continue;
    const description = `${line.cents < 0 ? 'Guardado em' : 'Retirado de'} ${config.name}`;
    captures.push({
      dedupKey: draftKey(line.id),
      text: line.description,
      postedAt: postedAt(line.date),
      parsed: reading(line, { kind: 'SAVINGS_MOVE', description, savingsName: config.name, savingsId: config.id }),
    });
    drafts++;
  }
  // The savings' yield: one income draft per day it comes in, with Prumo's share (decision of 27/11/2026), from the
  // start of the import on. None when the share is unknown or rounds to zero.
  for (const link of analysis.readLinks) {
    const start = startOf.get(link.pluggyAccountId)!;
    const mine = analysis.savingsLines.filter((l) => l.pluggyAccountId === link.pluggyAccountId);
    for (const day of splitYieldsByDay(mine, savings)) {
      if (day.date < start || day.date < from || !day.prumoCents || day.prumoCents <= 0) continue;
      const key = yieldKey(link.accountId, day.date);
      if (knownDrafts.has(key)) continue;
      const [y, m, d] = day.date.split('-');
      const description = `Rendimento dos cofrinhos em ${d}/${m}/${y}`;
      captures.push({
        dedupKey: key,
        text: description,
        postedAt: postedAt(day.date),
        parsed: {
          kind: 'PIX_IN',
          type: 'INCOME',
          amountCents: day.prumoCents,
          amount: day.prumoCents / 100,
          description,
          accountId: link.accountId,
          source: 'open-finance',
          yieldDate: day.date,
        },
      });
      yieldDrafts++;
    }
  }

  // The linked cards (P50 02): after the bank accounts, so a failure here never costs them their drafts. The notifications
  // waiting in the box may take the bank data of a card line (P50 04).
  // P50 07: a refund notification (an income of kind REFUND) also goes to the card, for a refund line of it.
  const cardNotifications = notifications.filter(
    (n) => (n.type === 'EXPENSE' || (n.type === 'INCOME' && (n.parsed as { kind?: unknown }).kind === 'REFUND')) && !usedWaiting.has(n.dedupKey),
  );
  const keyOf = new Map(cardNotifications.map((n) => [n.id, n.dedupKey]));
  const card = await planCardImport({
    householdId,
    db,
    client: input.client,
    cardLinks: analysis.cardLinks,
    from,
    today,
    handled: (lineId) => referencedLines.has(lineId) || knownDrafts.has(draftKey(lineId)),
    takenTransactionIds: new Set([...knownRefs.map((r) => r.transactionId), ...refRows.map((r) => r.transactionId)]),
    bankLines,
    drafts: drafted,
    adjustedTransactionIds,
    waitingInBox: waitingFor,
    notifications: cardNotifications,
    onMerge: (id) => usedWaiting.add(keyOf.get(id)!),
    draftKey,
    postedAt,
  });
  refRows.push(...card.refRows);
  captures.push(...card.captures, ...card.adjusts);
  merges.push(...card.merges.map((m) => ({ ...m, account: false })));
  for (const { captureId, capture } of card.moves) {
    // Confirmed or dismissed meanwhile: left as it is, the next run meets the new line with what it became.
    await db.capturedNotification.updateMany({
      where: { id: captureId, householdId, status: 'PENDING' },
      data: { ...capture, text: capture.text.slice(0, 2000) },
    });
  }
  let cardMerged = 0;
  let accountMerged = 0;
  for (const merge of merges) {
    // Confirmed or dismissed meanwhile: no mark, the line is seen again by the next run (then referenced, or drafted).
    const { count } = await db.capturedNotification.updateMany({
      where: { id: merge.notificationId, householdId, status: 'PENDING' },
      data: { parsed: merge.parsed },
    });
    if (count !== 1) continue;
    captures.push(merge.mark);
    if (merge.account) accountMerged++;
    else cardMerged++;
  }

  if (refRows.length > 0) await db.transactionExternalRef.createMany({ data: refRows, skipDuplicates: true });
  if (captures.length > 0) {
    const owner = await db.householdMember.findFirst({
      where: { householdId, role: 'OWNER' },
      orderBy: { createdAt: 'asc' },
      select: { userId: true },
    });
    if (!owner) throw new Error('The household has no owner to receive the Open Finance drafts');
    await db.capturedNotification.createMany({
      data: captures.map((c) => ({
        householdId,
        userId: owner.userId,
        package: OPEN_FINANCE_PACKAGE,
        title: DRAFT_TITLE,
        status: 'PENDING',
        parserVersion: PARSER_VERSION,
        ...c,
        text: String(c.text).slice(0, 2000),
      })),
      skipDuplicates: true,
    });
  }

  // The bank balance of each account read (L3): Pluggy's balance of the account plus, for the account the Prumo savings
  // live in, their estimate. A savings lives in the account whose lines name it; if no line names it, in the only
  // account that has savings moves at all.
  const bankBalances = new Map<string, { balance: number; estimated: boolean }>();
  const named = (config: SavingsConfig, pluggyAccountId: string) => {
    const names = new Set([config.name, ...config.aliases].map(foldName));
    return analysis.savingsLines.some((l) => l.pluggyAccountId === pluggyAccountId && l.kind === 'savings' && l.savingsName && names.has(foldName(l.savingsName)));
  };
  // (their yield counts as one: a savings nobody touches for weeks still yields)
  const withSavings = [...new Set(analysis.savingsLines.filter((l) => l.kind === 'savings' || l.kind === 'yield').map((l) => l.pluggyAccountId))];
  const livesIn = (config: SavingsConfig, pluggyAccountId: string): boolean =>
    named(config, pluggyAccountId) || (withSavings.length === 1 && withSavings[0] === pluggyAccountId && !analysis.readLinks.some((other) => named(config, other.pluggyAccountId)));

  // The estimate of each savings read now, and the support balance the next readings start from.
  const lagged = ymd(new Date(now.getTime() - ANCHOR_LAG_DAYS * DAY_MS));
  for (const config of savings) {
    const link = analysis.readLinks.find((l) => livesIn(config, l.pluggyAccountId));
    if (!config.id || !link) continue;
    const mine = analysis.savingsLines.filter((l) => l.pluggyAccountId === link.pluggyAccountId);
    const estimate = estimatedSavingsBalance(config, today, mine, savings);
    if (estimate === null) continue;
    const support = config.asOf && config.asOf < lagged ? estimatedSavingsBalance(config, lagged, mine, savings) : null;
    await db.openFinanceSavings.update({
      where: { id: config.id },
      data: { estimatedBalance: estimate / 100, estimatedAt: now, ...(support !== null && { anchorBalance: support / 100, anchorDate: new Date(`${lagged}T00:00:00Z`) }) },
    });
  }

  for (const link of analysis.readLinks) {
    const accountBalance = analysis.accountBalances.get(link.pluggyAccountId);
    if (accountBalance === null || accountBalance === undefined) continue;
    const mine = analysis.savingsLines.filter((l) => l.pluggyAccountId === link.pluggyAccountId);
    let cents = Math.round(accountBalance * 100);
    let estimated = false;
    for (const config of savings.filter((c) => c.inPrumo)) {
      if (!livesIn(config, link.pluggyAccountId)) continue;
      const estimate = estimatedSavingsBalance(config, today, mine, savings);
      if (estimate === null) continue;
      cents += estimate;
      estimated = true;
    }
    bankBalances.set(link.pluggyAccountId, { balance: cents / 100, estimated });
  }

  // Sync state of every link: the error of a blocked item, or a clean sync (with the bank balance, when read).
  const blocked = analysis.items.filter((i) => i.blocked).map((i) => ({ itemId: i.itemId, reason: i.blocked! }));
  for (const link of analysis.links) {
    const reason = blocked.find((b) => b.itemId === link.pluggyItemId)?.reason ?? card.failed.find((f) => f.linkId === link.id)?.reason ?? null;
    const bank = bankBalances.get(link.pluggyAccountId);
    // P50 08: the time of the bank data just read; the job skips the connection until it moves.
    const bankUpdatedAt = analysis.items.find((i) => i.itemId === link.pluggyItemId)?.bankUpdatedAt;
    const data = reason
      ? { lastError: reason }
      : {
          lastSyncAt: now,
          lastError: null,
          ...(bank ? { bankBalance: bank.balance, bankBalanceEstimated: bank.estimated, bankBalanceAt: now } : {}),
          bankUpdatedAt: bankUpdatedAt ? new Date(bankUpdatedAt) : null,
        };
    await db.openFinanceLink.update({ where: { id: link.id }, data });
  }

  return {
    refs: refRows.length - card.refRows.length,
    drafts,
    transferDrafts,
    yieldDrafts,
    blocked,
    cardDrafts: card.captures.length,
    cardRefs: card.refRows.length,
    cardAdjusts: card.adjusts.length,
    cardFailed: card.failed.map(({ itemId, reason }) => ({ itemId, reason })),
    cardMerged,
    accountMerged,
    cardPending: card.pendingLines,
    cardPosted: card.postedLines,
  };
}

/**
 * P50 04 and 05: the notifications still waiting in the box that a bank line may complete (a reading with a value, not
 * yet completed by a posted line), with the account their suggestion takes (the same rules the box uses) and their place.
 */
async function waitingNotifications(
  householdId: string,
  db: ImportDb,
  waiting: ReadonlyArray<{ id?: string; dedupKey: string; package?: string; postedAt?: Date; parsed?: unknown }>,
): Promise<Array<WaitingNotification & { dedupKey: string }>> {
  // P50 07: a refund notification (an income) may also take the bank data of a refund line of the card.
  const typeOf = (parsed: unknown) => (parsed as { type?: unknown }).type;
  const candidates = waiting.filter((c) => c.id && readingOf(c.parsed) && (typeOf(c.parsed) === 'EXPENSE' || typeOf(c.parsed) === 'INCOME'));
  if (candidates.length === 0) return [];
  const [own, cardRules, accounts] = await Promise.all([
    db.captureAccountRule.findMany({ where: { householdId }, select: { package: true, kind: true, accountId: true } }),
    db.captureCardRule.findMany({ where: { householdId }, select: { package: true, cardLast4: true, accountId: true } }),
    db.account.findMany({ where: { householdId, isActive: true }, select: { id: true, name: true, type: true } }) as Promise<Array<{ id: string; name?: string; type: string }>>,
  ]);
  const rules = effectiveAccountRules(own, accounts.map((a) => ({ id: a.id, name: a.name ?? '', type: a.type })));
  return candidates.map((c) => {
    const parsed = c.parsed as Record<string, unknown>;
    const place = [parsed.merchant, parsed.description].find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? null;
    return {
      id: c.id!,
      dedupKey: c.dedupKey,
      accountId: buildSuggestion({ package: c.package ?? '', postedAt: c.postedAt!, parsed }, rules, cardRules).accountId,
      type: typeOf(parsed) === 'INCOME' ? ('INCOME' as const) : ('EXPENSE' as const),
      cents: readingOf(parsed)!.cents,
      // The device's day in Brasília (UTC-3), as the wait above.
      day: ymd(new Date(c.postedAt!.getTime() - 3 * 60 * 60 * 1000)),
      place,
      parsed,
    };
  });
}
