import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    allocationTarget: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
    householdMember: { findFirst: vi.fn() },
  };
  d.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(d));
  return d;
});
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));

import { PLANNABLE_CLASSES, PLAN_CLASSES, aboveCents, getAllocation, planStatus, replaceAllocation, validatePlan } from './allocation.js';

// Invented data only.
const HH = '00000000-0000-4000-8000-0000000000f0';
const ANA = '00000000-0000-4000-8000-0000000000a1';
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const plan = (t: number, f: number, r: number, s: number) => [
  { assetClass: 'TREASURY' as const, percent: t },
  { assetClass: 'FIXED_INCOME' as const, percent: f },
  { assetClass: 'REAL_ESTATE_FUND' as const, percent: r },
  { assetClass: 'STOCK' as const, percent: s },
];

describe('validatePlan (carteira L4)', () => {
  it('the four classes of the two groups can be planned; "other" cannot', () => {
    expect([...PLANNABLE_CLASSES]).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
    expect(() => validatePlan([{ assetClass: 'OTHER' as never, percent: 100 }])).toThrow(/other/i);
  });
  it('the plan must add up to exactly 100', () => {
    expect(() => validatePlan(plan(20, 35, 25, 20))).not.toThrow();
    expect(() => validatePlan(plan(20, 35, 25, 19))).toThrow(/100/);
    expect(() => validatePlan(plan(20, 35, 25, 20.01))).toThrow(/100/);
    expect(() => validatePlan(plan(33.33, 33.33, 33.34, 0))).not.toThrow();
  });
  it('no class twice, no negative, at most two decimals', () => {
    expect(() => validatePlan([{ assetClass: 'STOCK', percent: 50 }, { assetClass: 'STOCK', percent: 50 }])).toThrow(/twice/);
    expect(() => validatePlan(plan(-10, 60, 30, 20))).toThrow();
    expect(() => validatePlan(plan(20.001, 34.999, 25, 20))).toThrow(/decimal/);
  });
  it('an empty plan is allowed: it clears the plan', () => {
    expect(() => validatePlan([])).not.toThrow();
  });
});

describe('planStatus: above, below or on the plan, with a tolerance of one point', () => {
  // total 10.000,00
  it('more than one point below: below, with what is missing to reach the plan', () => {
    expect(planStatus(180000, 1000000, 20)).toEqual({ status: 'BELOW', missingCents: 20000 });
  });
  it('within one point either way: on the plan', () => {
    expect(planStatus(191000, 1000000, 20)).toEqual({ status: 'ON', missingCents: 0 }); // 19,1%
    expect(planStatus(209000, 1000000, 20)).toEqual({ status: 'ON', missingCents: 0 }); // 20,9%
  });
  it('more than one point above: above', () => {
    expect(planStatus(211000, 1000000, 20)).toEqual({ status: 'ABOVE', missingCents: 0 });
  });
  it('a class planned and not held is below, missing its whole share', () => {
    expect(planStatus(0, 1000000, 20)).toEqual({ status: 'BELOW', missingCents: 200000 });
  });
  it('an empty portfolio has no status', () => {
    expect(planStatus(0, 0, 20)).toEqual({ status: null, missingCents: 0 });
  });
});

describe('getAllocation / replaceAllocation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.householdMember.findFirst.mockResolvedValue({ id: 'm1' });
    db.allocationTarget.findMany.mockResolvedValue([
      { assetClass: 'TREASURY', percent: dec(20) },
      { assetClass: 'STOCK', percent: dec(20) },
    ]);
  });

  it('reads the plan of one person of the household', async () => {
    const a = await getAllocation(HH, ANA);
    expect(db.allocationTarget.findMany.mock.calls[0]![0].where).toEqual({ householdId: HH, ownerUserId: ANA });
    expect(a).toEqual({ ownerUserId: ANA, targets: [{ assetClass: 'TREASURY', percent: 20 }, { assetClass: 'STOCK', percent: 20 }] });
  });

  it('the plan reads in the order of the screen, whatever order the database gives (rows written together)', async () => {
    db.allocationTarget.findMany.mockResolvedValue([
      { assetClass: 'STOCK', percent: dec(20) },
      { assetClass: 'FIXED_INCOME', percent: dec(35) },
      { assetClass: 'TREASURY', percent: dec(20) },
      { assetClass: 'REAL_ESTATE_FUND', percent: dec(25) },
    ]);
    const a = await getAllocation(HH, ANA);
    expect(a.targets.map((t) => t.assetClass)).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
  });

  it('replaces the whole plan in one transaction', async () => {
    await replaceAllocation(HH, ANA, plan(20, 35, 25, 20));
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.allocationTarget.deleteMany.mock.calls[0]![0].where).toEqual({ householdId: HH, ownerUserId: ANA });
    const rows = db.allocationTarget.createMany.mock.calls[0]![0].data as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r.assetClass, String(r.percent)])).toEqual([
      ['TREASURY', '20'],
      ['FIXED_INCOME', '35'],
      ['REAL_ESTATE_FUND', '25'],
      ['STOCK', '20'],
    ]);
    expect(rows.every((r) => r.householdId === HH && r.ownerUserId === ANA)).toBe(true);
  });

  it('an empty plan only deletes', async () => {
    await replaceAllocation(HH, ANA, []);
    expect(db.allocationTarget.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.allocationTarget.createMany).not.toHaveBeenCalled();
  });

  it('a plan that does not add up to 100, or for someone outside the household, writes nothing', async () => {
    await expect(replaceAllocation(HH, ANA, plan(20, 35, 25, 19))).rejects.toMatchObject({ statusCode: 400 });
    db.householdMember.findFirst.mockResolvedValue(null);
    await expect(replaceAllocation(HH, ANA, plan(20, 35, 25, 20))).rejects.toMatchObject({ statusCode: 400 });
    expect(db.allocationTarget.deleteMany).not.toHaveBeenCalled();
    expect(db.allocationTarget.createMany).not.toHaveBeenCalled();
  });
});

describe('the migration is additive', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'prisma');
  const folder = readdirSync(join(root, 'migrations')).find((d) => d.endsWith('_add_allocation_targets'));
  it('creates one table, unique per household, person and class, and changes nothing else', () => {
    expect(folder).toBeDefined();
    const sql = readFileSync(join(root, 'migrations', folder!, 'migration.sql'), 'utf8');
    expect(sql).toMatch(/CREATE TABLE "allocation_targets"/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX "allocation_targets_household_id_owner_user_id_asset_class_key"/);
    const statements = sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--')).join(' ');
    expect(statements).not.toMatch(/DROP |ALTER COLUMN|UPDATE "|DELETE FROM/i);
    expect(statements.match(/ALTER TABLE "(\w+)"/g)?.every((m) => m.includes('allocation_targets')) ?? true).toBe(true);
  });
});

describe('the plan with the new classes (P43 L1, decision 6)', () => {
  const all = (over: Record<string, number>) =>
    PLAN_CLASSES.map((assetClass) => ({ assetClass, percent: over[assetClass] ?? 0 }));

  it('ETF, BDR and crypto can be planned, after the four classes', () => {
    expect([...PLAN_CLASSES]).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK', 'ETF', 'BDR', 'CRYPTO']);
    // "Quanto comprar", the notes and the questions keep the four of before.
    expect([...PLANNABLE_CLASSES]).toEqual(['TREASURY', 'FIXED_INCOME', 'REAL_ESTATE_FUND', 'STOCK']);
  });
  it('0 is a valid plan for any class, the new ones included, and the plan still adds up to 100', () => {
    expect(() => validatePlan(all({ TREASURY: 20, FIXED_INCOME: 35, REAL_ESTATE_FUND: 25, STOCK: 20 }))).not.toThrow();
    expect(() => validatePlan(all({ FIXED_INCOME: 100 }))).not.toThrow();
    expect(() => validatePlan(all({ FIXED_INCOME: 90, CRYPTO: 5 }))).toThrow(/100/);
    expect(() => validatePlan([{ assetClass: 'OTHER' as never, percent: 100 }])).toThrow(/other/i);
  });
  it('the plan saves with crypto at 0 and reads back in the order of the screen', async () => {
    db.householdMember.findFirst.mockResolvedValue({ id: 'm' });
    const saved = await replaceAllocation(HH, ANA, [...all({ TREASURY: 20, FIXED_INCOME: 35, REAL_ESTATE_FUND: 25, STOCK: 20 })].reverse());
    expect(saved.targets.map((t) => t.assetClass)).toEqual([...PLAN_CLASSES]);
    const rows = db.allocationTarget.createMany.mock.calls.at(-1)![0].data;
    expect(rows.find((r: { assetClass: string }) => r.assetClass === 'CRYPTO').percent.toNumber()).toBe(0);
  });
  it('a class planned at 0 is never "below": at 0 with nothing in it it is on the plan', () => {
    expect(planStatus(0, 1_000_000, 0)).toEqual({ status: 'ON', missingCents: 0 });
  });
  it('money in a class planned at 0 is "above", and aboveCents says by how much', () => {
    expect(planStatus(300_000, 1_000_000, 0)).toEqual({ status: 'ABOVE', missingCents: 0 });
    expect(aboveCents(300_000, 1_000_000, 0)).toBe(300_000);
    expect(aboveCents(300_000, 1_000_000, 25)).toBe(50_000);
    expect(aboveCents(100_000, 1_000_000, 25)).toBe(0);
    expect(aboveCents(0, 0, 0)).toBe(0);
  });
});

describe('the schemas of the plan and of the questions (P43 L1)', () => {
  it('the plan body takes seven targets, crypto at 0 included', async () => {
    const { allocationBodySchema, ratingQuestionsBodySchema, registerContributionSchema } = await import('./investments.schema.js');
    const targets = PLAN_CLASSES.map((assetClass) => ({ assetClass, percent: assetClass === 'FIXED_INCOME' ? 100 : 0 }));
    expect(allocationBodySchema.parse({ targets }).targets).toHaveLength(7);
    // The questions and "Registrar compras" stay with the four classes of before.
    expect(() => ratingQuestionsBodySchema.parse({ assetClass: 'ETF', questions: [] })).toThrow();
    expect(() => registerContributionSchema.parse({ date: '2026-12-01', amountCents: 100, split: [{ assetClass: 'CRYPTO', amountCents: 100 }], purchases: [] })).toThrow();
  });
});
