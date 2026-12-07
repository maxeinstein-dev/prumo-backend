/**
 * Fixed income value from Open Finance (P29 "Renda fixa pelo Pluggy"; the one exception, decided by the user on
 * 07/12/2026, to P25's rule "Pluggy only warns, never writes"). Every day, after the import, the gross value Pluggy reads
 * at the broker becomes the anchor ("valor informado") of the matching fixed income position, so the estimate of
 * investments.value.ts starts from the broker's own number.
 *
 * - Match: an OPEN fixed income position of a Prumo investment account linked to a Pluggy item, against that item's
 *   fixed income titles not redeemed (status TOTAL_WITHDRAWAL), by maturity (`maturityDate` = Pluggy's `dueDate`).
 *   Several titles on the same day: the type (CDB, LCA, Tesouro...) and the issuer written in the position's name break
 *   the tie. No single title, or one title claimed by two positions: a warning, nothing written.
 * - Value: Pluggy's GROSS `amount` (Prumo values before taxes); never the net `balance`. No gross value: a warning.
 * - Date: the value's date at Pluggy, never after today. An anchor already equal, or one the user informed later than
 *   Pluggy's date, is kept.
 * - Writes ONLY the anchor fields of the position: no lançamento, no movement, no account balance. A Pluggy failure or a
 *   blocked connection is a warning and changes nothing.
 */
import { blockedText } from './open-finance.analyze.js';
import type { PluggyClient, PluggyInvestment } from './pluggy.client.js';

export interface FixedIncomePosition {
  id: string;
  kind: string;
  name: string;
  /** 'YYYY-MM-DD' */
  maturityDate: string | null;
  closedAt: string | null;
  anchor: { amountCents: number; date: string } | null;
}

export type FixedIncomeWarningReason = 'no_maturity' | 'no_match' | 'ambiguous' | 'no_gross_amount' | 'blocked' | 'pluggy_error';

export interface FixedIncomePlan {
  writes: Array<{ positionId: string; amountCents: number; date: string }>;
  unchanged: number;
  warnings: Array<{ positionId: string; reason: FixedIncomeWarningReason }>;
}

/** Upper case, no accents, words only. */
const words = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);

/** How the type of a title is written in a position's name. */
const TYPE_WORDS: Record<string, string[]> = {
  TREASURY: ['TESOURO'],
  DEBENTURES: ['DEBENTURE', 'DEBENTURES'],
  DEBENTURE: ['DEBENTURE', 'DEBENTURES'],
};

/** Words of an issuer's name that say nothing about which issuer it is. */
const ISSUER_NOISE = new Set([
  'BANCO',
  'BCO',
  'S',
  'A',
  'SA',
  'DE',
  'DO',
  'DA',
  'DOS',
  'DAS',
  'E',
  'FINANCEIRA',
  'CREDITO',
  'INVESTIMENTO',
  'INVESTIMENTOS',
  'MULTIPLO',
  'LTDA',
  'CFI',
  'SCFI',
]);

/** 0 to 2: the type and the issuer of the title written in the position's name. */
function nameScore(positionName: string, inv: PluggyInvestment): number {
  const name = new Set(words(positionName));
  const subtype = inv.subtype?.toUpperCase() ?? null;
  const typeHit = subtype !== null && (TYPE_WORDS[subtype] ?? [subtype]).some((w) => name.has(w));
  const issuerWords = words(inv.issuer ?? '').filter((w) => w.length >= 3 && !ISSUER_NOISE.has(w));
  const issuerHit = issuerWords.some((w) => name.has(w));
  return (typeHit ? 1 : 0) + (issuerHit ? 1 : 0);
}

function chooseTitle(position: FixedIncomePosition, titles: readonly PluggyInvestment[]): PluggyInvestment | 'no_match' | 'ambiguous' {
  const sameDay = titles.filter((t) => t.dueDate === position.maturityDate);
  if (sameDay.length === 0) return 'no_match';
  if (sameDay.length === 1) return sameDay[0];
  const scored = sameDay.map((t) => ({
    t,
    score: nameScore(position.name, t),
  }));
  const best = Math.max(...scored.map((s) => s.score));
  const top = scored.filter((s) => s.score === best);
  return best > 0 && top.length === 1 ? top[0].t : 'ambiguous';
}

/** The pure rule: which anchors to write for the positions of one account, given the titles Pluggy reads there. */
export function planFixedIncomeAnchors(input: {
  positions: readonly FixedIncomePosition[];
  bank: readonly PluggyInvestment[];
  today: string;
}): FixedIncomePlan {
  const titles = input.bank.filter((t) => t.type === 'FIXED_INCOME' && t.status !== 'TOTAL_WITHDRAWAL' && t.dueDate);
  const open = input.positions.filter((p) => p.kind === 'FIXED_INCOME' && p.closedAt === null);

  const warnings: FixedIncomePlan['warnings'] = [];
  const chosen: Array<{
    position: FixedIncomePosition;
    title: PluggyInvestment;
  }> = [];
  for (const position of open) {
    if (!position.maturityDate) {
      warnings.push({ positionId: position.id, reason: 'no_maturity' });
      continue;
    }
    const title = chooseTitle(position, titles);
    if (typeof title === 'string') warnings.push({ positionId: position.id, reason: title });
    else chosen.push({ position, title });
  }

  // One to one: a title claimed by two positions says nothing about either.
  const claims = new Map<string, number>();
  for (const c of chosen) claims.set(c.title.id, (claims.get(c.title.id) ?? 0) + 1);

  const plan: FixedIncomePlan = { writes: [], unchanged: 0, warnings: [] };
  const sorted: FixedIncomePlan['warnings'] = [...warnings];
  for (const { position, title } of chosen) {
    if (claims.get(title.id)! > 1) {
      sorted.push({ positionId: position.id, reason: 'ambiguous' });
      continue;
    }
    if (title.grossAmount === null) {
      sorted.push({ positionId: position.id, reason: 'no_gross_amount' });
      continue;
    }
    const amountCents = Math.round(title.grossAmount * 100);
    const date = title.date && title.date < input.today ? title.date : input.today;
    const anchor = position.anchor;
    if (anchor && (anchor.date > date || (anchor.date === date && anchor.amountCents === amountCents))) {
      plan.unchanged += 1;
      continue;
    }
    plan.writes.push({ positionId: position.id, amountCents, date });
  }
  const order = new Map(open.map((p, i) => [p.id, i]));
  plan.warnings = sorted.sort((a, b) => order.get(a.positionId)! - order.get(b.positionId)!);
  return plan;
}

// ------------------------------------------------------------------------------------------------------------- sync

type DecimalLike = { toString(): string } | number;

export interface FixedIncomeDb {
  openFinanceLink: {
    findMany(args: unknown): Promise<
      Array<{
        pluggyItemId: string;
        pluggyAccountId: string | null;
        accountId: string | null;
      }>
    >;
  };
  account: {
    findMany(args: unknown): Promise<Array<{ id: string; type: string }>>;
  };
  investmentPosition: {
    findMany(args: unknown): Promise<
      Array<{
        id: string;
        accountId: string;
        kind: string;
        name: string;
        maturityDate: Date | null;
        closedAt: Date | null;
        anchorAmount: DecimalLike | null;
        anchorDate: Date | null;
      }>
    >;
    update(args: { where: { id: string }; data: { anchorAmount: string; anchorDate: Date } }): Promise<unknown>;
  };
}

/** Counts only: never a value nor a name (the job prints it). */
export interface FixedIncomeSyncResult {
  accounts: number;
  positions: number;
  written: number;
  unchanged: number;
  warnings: Partial<Record<FixedIncomeWarningReason, number>>;
}

const dayOf = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);
const centsOf = (v: DecimalLike): number => Math.round(Number(v.toString()) * 100);
const reais = (cents: number): string =>
  `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, '0')}`;

/** Every investment account of the household linked to Pluggy: anchor its open fixed income positions. */
export async function syncFixedIncomeAnchors(input: {
  householdId: string;
  db: FixedIncomeDb;
  client: PluggyClient;
  today: string;
}): Promise<FixedIncomeSyncResult> {
  const { db, client, householdId, today } = input;
  const result: FixedIncomeSyncResult = {
    accounts: 0,
    positions: 0,
    written: 0,
    unchanged: 0,
    warnings: {},
  };
  const warn = (reason: FixedIncomeWarningReason, n = 1) => {
    if (n > 0) result.warnings[reason] = (result.warnings[reason] ?? 0) + n;
  };

  const links = (
    await db.openFinanceLink.findMany({
      where: {
        householdId,
        pluggyAccountId: { not: null },
        accountId: { not: null },
      },
      select: { pluggyItemId: true, pluggyAccountId: true, accountId: true },
      orderBy: { createdAt: 'asc' },
    })
  ).filter((l) => l.accountId);
  if (links.length === 0) return result;
  const accounts = await db.account.findMany({
    where: {
      id: { in: [...new Set(links.map((l) => l.accountId!))] },
      householdId,
      type: 'INVESTMENT',
    },
    select: { id: true, type: true },
  });
  const accountIds = accounts.filter((a) => a.type === 'INVESTMENT').map((a) => a.id);
  if (accountIds.length === 0) return result;
  result.accounts = accountIds.length;

  const rows = await db.investmentPosition.findMany({
    where: {
      householdId,
      accountId: { in: accountIds },
      kind: 'FIXED_INCOME',
      closedAt: null,
    },
    select: {
      id: true,
      accountId: true,
      kind: true,
      name: true,
      maturityDate: true,
      closedAt: true,
      anchorAmount: true,
      anchorDate: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  result.positions = rows.length;

  for (const accountId of accountIds) {
    const positions: FixedIncomePosition[] = rows
      .filter((r) => r.accountId === accountId)
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        name: r.name,
        maturityDate: dayOf(r.maturityDate),
        closedAt: dayOf(r.closedAt),
        anchor:
          r.anchorAmount !== null && r.anchorDate
            ? {
                amountCents: centsOf(r.anchorAmount),
                date: dayOf(r.anchorDate)!,
              }
            : null,
      }));
    if (positions.length === 0) continue;

    // The titles of every item linked to this account (normally one: the broker).
    const items = [...new Set(links.filter((l) => l.accountId === accountId).map((l) => l.pluggyItemId))];
    const bank: PluggyInvestment[] = [];
    let failed: FixedIncomeWarningReason | null = null;
    for (const itemId of items) {
      try {
        const item = await client.getItem(itemId);
        if (blockedText(item.status, item.executionStatus)) {
          failed = 'blocked';
          break;
        }
        bank.push(...(await client.listInvestments(itemId)));
      } catch {
        failed = 'pluggy_error';
        break;
      }
    }
    if (failed) {
      warn(failed);
      continue;
    }

    const plan = planFixedIncomeAnchors({ positions, bank, today });
    for (const w of plan.warnings) warn(w.reason);
    result.unchanged += plan.unchanged;
    for (const write of plan.writes) {
      await db.investmentPosition.update({
        where: { id: write.positionId },
        data: {
          anchorAmount: reais(write.amountCents),
          anchorDate: new Date(`${write.date}T00:00:00.000Z`),
        },
      });
      result.written += 1;
    }
  }
  return result;
}
