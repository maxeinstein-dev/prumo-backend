import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ownersOf, resolveOwner, type OwnerMember } from './portfolio-owner.js';

// Invented data only.
const ANA = 'u-ana';
const BIA = 'u-bia';
const member = (userId: string, role: OwnerMember['role'], createdAt: string, name = userId): OwnerMember => ({ userId, role, name, createdAt: new Date(createdAt) });
const couple = [member(BIA, 'EDITOR', '2026-02-01', 'Bia'), member(ANA, 'OWNER', '2026-01-01', 'Ana')];

describe('whose portfolio an investment account is in (carteira L2b)', () => {
  it('the stored owner, when still a member of the household', () => {
    expect(resolveOwner(BIA, couple)).toBe(BIA);
  });
  it('no stored owner: the owner of the household (who created it)', () => {
    expect(resolveOwner(null, couple)).toBe(ANA);
  });
  it('a stored owner who left the household falls back to the owner of the household', () => {
    expect(resolveOwner('u-gone', couple)).toBe(ANA);
  });
  it('two owners of the household: the oldest membership', () => {
    expect(resolveOwner(null, [member(BIA, 'OWNER', '2026-03-01'), member(ANA, 'OWNER', '2026-01-01')])).toBe(ANA);
  });
  it('no owner role at all: the oldest member; no member: nobody', () => {
    expect(resolveOwner(null, [member(BIA, 'EDITOR', '2026-03-01'), member(ANA, 'VIEWER', '2026-01-01')])).toBe(ANA);
    expect(resolveOwner(null, [])).toBeNull();
  });
});

describe('ownersOf: the people the selector lists', () => {
  it('only who has an account, oldest membership first, with the count', () => {
    const accounts = [{ ownerUserId: null }, { ownerUserId: BIA }, { ownerUserId: null }];
    expect(ownersOf(accounts, couple)).toEqual([
      { userId: ANA, name: 'Ana', accountsCount: 2 },
      { userId: BIA, name: 'Bia', accountsCount: 1 },
    ]);
  });
  it('one person owning everything is a list of one; no account is an empty list', () => {
    expect(ownersOf([{ ownerUserId: null }], couple)).toEqual([{ userId: ANA, name: 'Ana', accountsCount: 1 }]);
    expect(ownersOf([], couple)).toEqual([]);
  });
});

describe('the migration is additive', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'prisma');
  const folder = readdirSync(join(root, 'migrations')).find((d) => d.endsWith('_add_account_investment_owner'));
  it('adds one nullable column with a foreign key that only clears it when the user goes', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(join(root, 'migrations', folder!, 'migration.sql'), 'utf8');
    expect(sql).toMatch(/ALTER TABLE "accounts" ADD COLUMN\s+"investment_owner_user_id" UUID;/);
    expect(sql).toMatch(/FOREIGN KEY \("investment_owner_user_id"\) REFERENCES "users"\("id"\) ON DELETE SET NULL/);
    const statements = sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--')).join(' ');
    expect(statements).not.toMatch(/DROP |NOT NULL|UPDATE "|DELETE FROM|ALTER COLUMN|ON DELETE CASCADE/i);
  });
  it('the Prisma model maps the same nullable column', () => {
    const schema = readFileSync(join(root, 'schema.prisma'), 'utf8');
    expect(schema).toMatch(/investmentOwnerUserId\s+String\?\s+@map\("investment_owner_user_id"\) @db\.Uuid/);
  });
});
