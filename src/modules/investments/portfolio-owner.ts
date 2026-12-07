/**
 * Whose portfolio an investment account is in (carteira L2b). Pure: no database.
 *
 * Each person of the household sees the portfolio of their own investment accounts (decided by the user on 07/12/2026:
 * "separate per person for now"). The account stores its owner in accounts.investment_owner_user_id; an account with
 * no owner stored, or whose owner left the household, belongs to the owner of the household (the oldest OWNER
 * membership; with no OWNER, the oldest member). So the accounts that existed before this column keep being of who
 * created the household, with no backfill.
 */

export interface OwnerMember {
  userId: string;
  role: 'OWNER' | 'EDITOR' | 'VIEWER';
  /** What the selector shows. */
  name: string;
  /** When the membership was created. */
  createdAt: Date;
}

const oldestFirst = (a: OwnerMember, b: OwnerMember): number => a.createdAt.getTime() - b.createdAt.getTime() || (a.userId < b.userId ? -1 : 1);

export function resolveOwner(storedOwnerUserId: string | null | undefined, members: readonly OwnerMember[]): string | null {
  if (storedOwnerUserId && members.some((m) => m.userId === storedOwnerUserId)) return storedOwnerUserId;
  const ordered = [...members].sort(oldestFirst);
  return (ordered.find((m) => m.role === 'OWNER') ?? ordered[0])?.userId ?? null;
}

/** The people who own at least one of the accounts, oldest membership first, with how many accounts each has. */
export function ownersOf(accounts: ReadonlyArray<{ ownerUserId: string | null }>, members: readonly OwnerMember[]) {
  const counts = new Map<string, number>();
  for (const a of accounts) {
    const owner = resolveOwner(a.ownerUserId, members);
    if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1);
  }
  return [...members]
    .sort(oldestFirst)
    .filter((m) => counts.has(m.userId))
    .map((m) => ({ userId: m.userId, name: m.name, accountsCount: counts.get(m.userId)! }));
}
