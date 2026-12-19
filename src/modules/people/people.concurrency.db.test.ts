import { execSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Races of the people module against a real PostgreSQL. A fake database cannot tell a lock from no lock, so these are
 * the proof that "change the amount (or the type) of a transaction" and "write its shares / link it to a settlement"
 * never leave the data inconsistent when they coincide.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (any database of it). The test creates its own scratch
 * database, applies the migrations, runs the scenarios and drops it. Never point it at a server that holds real data.
 *   TEST_DATABASE_ADMIN_URL=postgresql://user:password@localhost:5432/postgres npx vitest run src/modules/people/people.concurrency.db.test.ts
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const ROUNDS = 60;

// Same client as the app, over a pool the test can end, so the scratch database can be dropped quietly.
vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  // The scratch database is dropped WITH (FORCE) at the end: the server ends the pool's connections (57P01), which
  // is expected there and must not surface as an unhandled error of the run.
  pool.on('error', () => undefined);
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!adminUrl)('people shares and settlements against a real database', { timeout: 180_000 }, () => {
  const scratch = `prumo_test_people_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: any;
  let testPool: pg.Pool;
  let sharesSvc: typeof import('./shares.service.js');
  let settlementsSvc: typeof import('./settlements.service.js');
  let peopleSvc: typeof import('./people.service.js');
  let txSvc: typeof import('../transactions/transactions.service.js');
  let householdId: string;
  let accountId: string;

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: url.toString() } });
    process.env.DATABASE_URL = url.toString();
    const mod = await import('../../shared/db/prisma.js');
    prisma = mod.prisma;
    testPool = (mod as unknown as { testPool: pg.Pool }).testPool;
    sharesSvc = await import('./shares.service.js');
    settlementsSvc = await import('./settlements.service.js');
    peopleSvc = await import('./people.service.js');
    txSvc = await import('../transactions/transactions.service.js');
    householdId = (await prisma.household.create({ data: { name: 'People test' } })).id;
    accountId = (await prisma.account.create({ data: { householdId, name: 'Banco Teste', type: 'CHECKING', balance: 0 } })).id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await testPool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }, 60_000);

  const newTransaction = (type: 'INCOME' | 'EXPENSE', amount: number, description: string) =>
    txSvc.createTransaction({
      householdId,
      accountId,
      type: type as never,
      categoryName: type === 'INCOME' ? 'OTHER_INCOME' : 'OTHER_EXPENSES',
      amount,
      description,
      date: new Date(2026, 9, 5),
      paid: true,
      isSplit: false,
    });

  /** What PATCH /transactions/:id does with the guard (see transactions.routes.ts): it runs in beforeWrite, under the row lock. */
  const patch = (id: string, current: { type: string }, change: { amount?: number; type?: 'INCOME' | 'EXPENSE'; categoryName?: string }) =>
    txSvc.updateTransaction(id, householdId, change as never, {
      beforeWrite: (tx) => sharesSvc.assertUpdateKeepsShares(householdId, id, current, change, tx),
    });

  it('lowering the amount while shares are written never leaves shares above the amount', async () => {
    const bia = await peopleSvc.createPerson({ householdId, name: 'Bia' });
    let violations = 0;
    const outcomes = { amountLowered: 0, sharesKept: 0 };

    for (let round = 0; round < ROUNDS; round += 1) {
      const tx = await newTransaction('EXPENSE', 100, `Race ${round}`);
      // Alternate which request starts first, and by how much, so both orders and the overlaps in between happen
      const patchFirst = round % 2 === 0;
      const lag = (round % 9) * 5;
      const update = pause(patchFirst ? 0 : lag).then(() => patch(tx.id, { type: 'EXPENSE' }, { amount: 30 }));
      const put = pause(patchFirst ? lag : 0).then(() =>
        sharesSvc.putTransactionShares(householdId, tx.id, {
          direction: 'THEY_OWE_ME',
          strategy: 'exact',
          entries: [{ personId: bia.id, amount: 80 }],
        }),
      );
      await Promise.allSettled([update, put]);

      const row = await prisma.transaction.findUniqueOrThrow({ where: { id: tx.id } });
      const shares = await prisma.transactionShare.findMany({ where: { transactionId: tx.id } });
      const sum = shares.reduce((total: number, share: { amount: { toNumber(): number } }) => total + share.amount.toNumber(), 0);
      if (sum > row.amount.toNumber()) violations += 1;
      if (row.amount.toNumber() === 30) outcomes.amountLowered += 1;
      else outcomes.sharesKept += 1;
    }

    expect(violations).toBe(0);
    // Both orders happen, so the test did exercise the two sides of the race
    expect(outcomes.amountLowered, JSON.stringify(outcomes)).toBeGreaterThan(0);
    expect(outcomes.sharesKept, JSON.stringify(outcomes)).toBeGreaterThan(0);
  });

  it('linking a transaction to a settlement while its type changes never leaves a received settlement on an expense', async () => {
    const fay = await peopleSvc.createPerson({ householdId, name: 'Fay' });
    let violations = 0;
    const outcomes = { linked: 0, retyped: 0 };

    for (let round = 0; round < ROUNDS; round += 1) {
      const income = await newTransaction('INCOME', 40, `Link race ${round}`);
      const linkFirst = round % 2 === 0;
      const lag = (round % 10) * 4;
      const link = pause(linkFirst ? 0 : lag).then(() =>
        settlementsSvc.createSettlement(householdId, fay.id, {
          householdId,
          direction: 'RECEIVED',
          amount: 40,
          date: '2026-10-07',
          transactionId: income.id,
        }),
      );
      const retype = pause(linkFirst ? lag : 0).then(() =>
        patch(income.id, { type: 'INCOME' }, { type: 'EXPENSE', categoryName: 'OTHER_EXPENSES' }),
      );
      await Promise.allSettled([link, retype]);

      const row = await prisma.transaction.findUniqueOrThrow({ where: { id: income.id } });
      const settlement = await prisma.settlement.findFirst({ where: { transactionId: income.id } });
      if (settlement && row.type !== 'INCOME') violations += 1;
      if (settlement) outcomes.linked += 1;
      else outcomes.retyped += 1;
    }

    expect(violations).toBe(0);
    expect(outcomes.linked, JSON.stringify(outcomes)).toBeGreaterThan(0);
    expect(outcomes.retyped, JSON.stringify(outcomes)).toBeGreaterThan(0);
  });

  it('renaming a person many times keeps at most 20 aliases, the most recent ones, in order', async () => {
    const person = await peopleSvc.createPerson({ householdId, name: 'Rename 0' });
    let last = person;
    for (let i = 1; i <= 25; i += 1) last = await peopleSvc.updatePerson(householdId, person.id, { name: `Rename ${i}` });
    expect(last.aliases).toEqual(Array.from({ length: 20 }, (_, i) => `Rename ${i + 5}`));
    // and the person can still be edited: the update body accepts at most 20 aliases
    await expect(peopleSvc.updatePerson(householdId, person.id, { aliases: last.aliases })).resolves.toBeTruthy();
  });
});
