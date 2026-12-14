/**
 * Balance check (P25 L3): the bank balance saved by the last Open Finance import of each linked account against the
 * current balance of the Prumo account. Reads only the database (no Pluggy call), so the Início can ask it freely.
 *
 * Tolerance (decision of 27/11/2026): an exact bank balance warns from 1 cent of difference; one with an estimated part
 * (the savings of a wallet) only above R$ 5,00 (raised from R$ 1,00 on 14/12/2026: with 1 real it would diverge almost every day). The cards are left for a later lot.
 */
export const EXACT_TOLERANCE_CENTS = 0;
export const ESTIMATED_TOLERANCE_CENTS = 500;

export interface BalancesDb {
  openFinanceLink: {
    findMany(args: unknown): Promise<
      Array<{ accountId: string | null; bankBalance: unknown; bankBalanceAt: Date | null; bankBalanceEstimated: boolean }>
    >;
  };
  account: { findMany(args: unknown): Promise<Array<{ id: string; name: string; totalBalance: unknown }>> };
  capturedNotification: { findMany(args: unknown): Promise<Array<{ parsed: unknown }>> };
  transaction: {
    findMany(args: unknown): Promise<
      Array<{
        type: string;
        amount: unknown;
        paid: boolean | null;
        accountId: string | null;
        fromAccountId: string | null;
        toAccountId: string | null;
        isSplit: boolean | null;
        date: Date;
        createdAt: Date;
      }>
    >;
  };
}

export interface BalanceCheck {
  prumoAccountId: string;
  accountName: string;
  bankCents: number;
  /** Prumo's balance AT THE TIME OF THE READING (current balance minus what was entered after it). */
  prumoCents: number;
  /** Prumo's balance now. */
  currentCents: number;
  /** Entries that moved this account's balance and were created after the reading (not in the bank balance yet). */
  entriesAfterReading: number;
  /** bank - Prumo: positive = the bank has more than Prumo says. */
  diffCents: number;
  estimated: boolean;
  toleranceCents: number;
  alert: boolean;
  /** When the bank balance was read (ISO). */
  at: string | null;
  /** Open Finance drafts of this account still waiting in the captures box: income +, expense - (shown beside). */
  pendingCents: number;
}

/** The day (YYYY-MM-DD) of an instant in São Paulo, where the user lives and the entries' dates are chosen. */
function dayInSaoPaulo(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

const toCents = (value: unknown): number => Math.round(Number(value) * 100);

export async function balanceChecks(input: { db: BalancesDb; householdId: string }): Promise<BalanceCheck[]> {
  const links = (
    await input.db.openFinanceLink.findMany({
      where: { householdId: input.householdId, accountId: { not: null }, bankBalance: { not: null } },
      select: { accountId: true, bankBalance: true, bankBalanceAt: true, bankBalanceEstimated: true },
      orderBy: { createdAt: 'asc' },
    })
  ).filter((l) => l.accountId && l.bankBalance !== null && l.bankBalance !== undefined);
  if (links.length === 0) return [];

  const accounts = await input.db.account.findMany({
    where: { id: { in: links.map((l) => l.accountId!) }, householdId: input.householdId, isActive: true },
    select: { id: true, name: true, totalBalance: true },
  });

  // Drafts still waiting in the box: the bank already has them, Prumo not yet (decision of 27/11/2026: show both).
  const pending = new Map<string, number>();
  const drafts = await input.db.capturedNotification.findMany({
    where: { householdId: input.householdId, package: 'open-finance', status: 'PENDING' },
    select: { parsed: true },
  });
  for (const draft of drafts) {
    const parsed = (draft.parsed ?? {}) as Record<string, unknown>;
    const accountId = typeof parsed.accountId === 'string' ? parsed.accountId : null;
    const cents = typeof parsed.amountCents === 'number' ? parsed.amountCents : null;
    if (!accountId || cents === null || (parsed.type !== 'INCOME' && parsed.type !== 'EXPENSE')) continue;
    pending.set(accountId, (pending.get(accountId) ?? 0) + (parsed.type === 'INCOME' ? cents : -cents));
  }

  // Entries made after each reading are not in the bank balance of that reading: take their effect off the current
  // balance. An old entry imported later (date before the reading day) was already in the bank, so it still counts.
  const readings = links.filter((l) => l.bankBalanceAt).map((l) => l.bankBalanceAt!.getTime());
  const afterByAccount = new Map<string, { cents: number; count: number }>();
  if (readings.length > 0) {
    const first = new Date(Math.min(...readings));
    const rows = await input.db.transaction.findMany({
      where: {
        householdId: input.householdId,
        type: { in: ['INCOME', 'EXPENSE', 'TRANSFER'] },
        paid: true,
        isSplit: false,
        createdAt: { gt: first },
        date: { gte: new Date(`${dayInSaoPaulo(first)}T00:00:00.000Z`) },
        OR: [
          { accountId: { in: links.map((l) => l.accountId!) } },
          { fromAccountId: { in: links.map((l) => l.accountId!) } },
          { toAccountId: { in: links.map((l) => l.accountId!) } },
        ],
      },
      select: { type: true, amount: true, paid: true, accountId: true, fromAccountId: true, toAccountId: true, isSplit: true, date: true, createdAt: true },
    });
    for (const link of links) {
      if (!link.bankBalanceAt) continue;
      const day = dayInSaoPaulo(link.bankBalanceAt);
      let cents = 0;
      let count = 0;
      for (const row of rows) {
        if (row.paid === false || row.isSplit) continue;
        if (row.createdAt.getTime() <= link.bankBalanceAt.getTime() || row.date.toISOString().slice(0, 10) < day) continue;
        const amount = toCents(row.amount);
        let effect = 0;
        if (row.type === 'TRANSFER') {
          if (row.fromAccountId === link.accountId) effect -= amount;
          if (row.toAccountId === link.accountId) effect += amount;
        } else if (row.accountId === link.accountId) {
          effect = row.type === 'INCOME' ? amount : -amount;
        }
        if (effect !== 0) {
          cents += effect;
          count += 1;
        }
      }
      afterByAccount.set(link.accountId!, { cents, count });
    }
  }

  return links.flatMap((link) => {
    const account = accounts.find((a) => a.id === link.accountId);
    if (!account) return [];
    const bankCents = toCents(link.bankBalance);
    const currentCents = toCents(account.totalBalance);
    const after = afterByAccount.get(account.id) ?? { cents: 0, count: 0 };
    const prumoCents = currentCents - after.cents;
    const diffCents = bankCents - prumoCents;
    const toleranceCents = link.bankBalanceEstimated ? ESTIMATED_TOLERANCE_CENTS : EXACT_TOLERANCE_CENTS;
    return [
      {
        prumoAccountId: account.id,
        accountName: account.name,
        bankCents,
        prumoCents,
        currentCents,
        entriesAfterReading: after.count,
        diffCents,
        estimated: link.bankBalanceEstimated,
        toleranceCents,
        alert: Math.abs(diffCents) > toleranceCents,
        at: link.bankBalanceAt ? link.bankBalanceAt.toISOString() : null,
        pendingCents: pending.get(account.id) ?? 0,
      },
    ];
  });
}
