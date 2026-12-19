import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * Lock order of updateTransaction and deleteTransaction against a real PostgreSQL. The unit tests mock the database, so
 * they cannot see a deadlock: updates locked the row and then the accounts, deletes reverted the account and then
 * removed the row (opposite orders), the retry did not recognise the error the driver really raises, and two crossing
 * transfers deleted together locked their accounts in opposite orders.
 *
 * Opt-in: set TEST_DATABASE_ADMIN_URL to a throwaway server (any database of it). The test creates its own scratch
 * database, applies the migrations, runs the scenarios and drops it. Never point it at a server that holds real data.
 *   TZ=America/Sao_Paulo TEST_DATABASE_ADMIN_URL=... npx vitest run src/modules/transactions/transactions.write-lock.db.test.ts
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
  // The scratch database is dropped WITH (FORCE) at the end: the server ends the pool's connections (57P01), which
  // is expected there and must not surface as an unhandled error of the run.
  pool.on('error', () => undefined);
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

const DAY = new Date('2025-11-10T00:00:00Z');

describe.skipIf(!adminUrl)('transaction write locks on a real database', { timeout: 120_000 }, () => {
  const scratch = `prumo_test_writelock_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let svc: typeof import('./transactions.service.js');
  let householdId: string;

  const newAccount = async (name: string) => (await prisma.account.create({ data: { householdId, name, type: 'CHECKING' } })).id;
  const balance = async (id: string) => (await prisma.account.findUniqueOrThrow({ where: { id } })).balance.toNumber();
  const expense = (accountId: string, extra: Record<string, unknown> = {}) =>
    svc.createTransaction({ householdId, accountId, categoryName: 'OTHER_EXPENSES', amount: 10, date: DAY, ...extra } as never);
  const status = (e: unknown) => (e as { statusCode?: number }).statusCode ?? 0;
  /** Messages of the rejected calls that are neither "gone" (404) nor "changed meanwhile" (409). */
  const unexpected = (results: PromiseSettledResult<unknown>[]) =>
    results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason as Error)
      .filter((e) => ![404, 409].includes(status(e)))
      .map((e) => e.message);

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const scratchUrl = new URL(adminUrl!);
    scratchUrl.pathname = `/${scratch}`;
    execSync('npx prisma migrate deploy', { stdio: 'pipe', env: { ...process.env, DATABASE_URL: scratchUrl.toString() } });
    process.env.DATABASE_URL = scratchUrl.toString();
    const db = (await import('../../shared/db/prisma.js')) as unknown as { prisma: typeof prisma; testPool: pg.Pool };
    prisma = db.prisma;
    pool = db.testPool;
    svc = await import('./transactions.service.js');
    householdId = (await prisma.household.create({ data: { name: 'Write lock test' } })).id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    await admin.end();
  });

  /** Both callers hold their first lock before either asks for the second: a deadlock for sure. */
  const barrier = (parties: number) => {
    let waiting = 0;
    let release!: () => void;
    const opened = new Promise<void>((resolve) => (release = resolve));
    return () => {
      waiting += 1;
      if (waiting >= parties) release();
      return opened;
    };
  };
  type Tx = {
    $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    account: { update: (args: { where: { id: string }; data: { name: string } }) => Promise<unknown> };
  };
  const lockAccount = (tx: Tx, id: string) => tx.$queryRaw`SELECT id FROM accounts WHERE id = ${id}::uuid FOR UPDATE`;
  const failures = (results: PromiseSettledResult<unknown>[]) => results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

  describe('isDeadlock', () => {
    it('recognises the error a model write raises for a real deadlock (P2034, code in meta.driverAdapterError.cause)', async () => {
      const a = await newAccount('raw a');
      const b = await newAccount('raw b');
      const meet = barrier(2);
      const take = (first: string, second: string) =>
        prisma.$transaction(async (tx) => {
          await lockAccount(tx, first);
          await meet();
          await tx.account.update({ where: { id: second }, data: { name: 'touched' } });
        });

      const failed = failures(await Promise.allSettled([take(a, b), take(b, a)]));

      expect(failed).toHaveLength(1);
      const raw = failed[0]!.reason as { code?: string; meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } };
      expect(raw.code).toBe('P2034');
      expect(raw.meta?.driverAdapterError?.cause?.originalCode).toBe('40P01');
      expect(svc.isDeadlock(raw)).toBe(true);
    });

    it('recognises the error of a deadlock raised by a $queryRaw (P2010)', async () => {
      const a = await newAccount('p2010 a');
      const b = await newAccount('p2010 b');
      const meet = barrier(2);
      const take = (first: string, second: string) =>
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${first}::uuid FOR UPDATE`;
          await meet();
          await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${second}::uuid FOR UPDATE`;
        });

      const failed = failures(await Promise.allSettled([take(a, b), take(b, a)]));

      expect(failed).toHaveLength(1);
      expect(svc.isDeadlock(failed[0]!.reason)).toBe(true);
    });

    it('does not take other errors for a deadlock', () => {
      expect(svc.isDeadlock(new Error('boom'))).toBe(false);
      expect(svc.isDeadlock(null)).toBe(false);
      expect(svc.isDeadlock({ code: 'P2002' })).toBe(false);
    });
  });

  describe('updateTransaction retry', () => {
    it('retries the update that Postgres chose as the deadlock victim, and both succeed', async () => {
      const a = await newAccount('dead a');
      const b = await newAccount('dead b');
      const rowA = await expense(a);
      const rowB = await expense(b);
      const meet = barrier(2);
      const attempts = { a: 0, b: 0 };
      // The hooks take the two accounts in opposite orders, but only on the first attempt of each call.
      const crossing = (key: 'a' | 'b', first: string, second: string) => async (tx: Tx) => {
        attempts[key] += 1;
        if (attempts[key] > 1) return;
        await lockAccount(tx, first);
        await meet();
        // A model write, so the deadlock reaches the retry as the driver's own error (DriverAdapterError)
        await tx.account.update({ where: { id: second }, data: { name: 'touched' } });
      };

      const results = await Promise.allSettled([
        svc.updateTransaction(rowA.id, householdId, { description: 'a' }, { beforeWrite: crossing('a', a, b) }),
        svc.updateTransaction(rowB.id, householdId, { description: 'b' }, { beforeWrite: crossing('b', b, a) }),
      ]);

      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      // The victim ran its hook twice: the retry is real.
      expect(attempts.a + attempts.b).toBe(3);
    });
  });

  describe('update x delete', () => {
    it('4 pairs of update x delete of the same rows, on one account, 40 rounds: no deadlock, balance right', async () => {
      const accountId = await newAccount('stress same');
      let bad: string[] = [];
      for (let round = 0; round < 40; round++) {
        const rows = await Promise.all([1, 2, 3, 4].map(() => expense(accountId)));
        const results = await Promise.allSettled(
          rows.flatMap((row) => [svc.updateTransaction(row.id, householdId, { amount: 30 }), svc.deleteTransaction(row.id, householdId)]),
        );
        bad = bad.concat(unexpected(results));
        for (const row of rows) await svc.deleteTransaction(row.id, householdId).catch(() => undefined);
      }

      expect(bad).toEqual([]);
      expect(await prisma.transaction.count({ where: { accountId } })).toBe(0);
      expect(await balance(accountId)).toBe(0);
    });

    it('4 pairs of update (moving the row to the other account) x delete, on crossed accounts, 40 rounds', async () => {
      const a = await newAccount('stress cross a');
      const b = await newAccount('stress cross b');
      let bad: string[] = [];
      for (let round = 0; round < 40; round++) {
        const rows = await Promise.all([a, b, a, b].map((acc) => expense(acc)));
        const results = await Promise.allSettled(
          rows.flatMap((row, i) => [
            svc.updateTransaction(row.id, householdId, { accountId: i % 2 === 0 ? b : a }),
            svc.deleteTransaction(row.id, householdId),
          ]),
        );
        bad = bad.concat(unexpected(results));
        for (const row of rows) await svc.deleteTransaction(row.id, householdId).catch(() => undefined);
      }

      expect(bad).toEqual([]);
      expect(await prisma.transaction.count({ where: { accountId: { in: [a, b] } } })).toBe(0);
      expect([await balance(a), await balance(b)]).toEqual([0, 0]);
    });

    it('a delete that races an update of the same row ends with the row gone and the balance at zero', async () => {
      for (let i = 0; i < 10; i++) {
        const accountId = await newAccount(`race ${i}`);
        const row = await expense(accountId);

        const results = await Promise.allSettled([svc.updateTransaction(row.id, householdId, { amount: 40 }), svc.deleteTransaction(row.id, householdId)]);

        expect(await prisma.transaction.findUnique({ where: { id: row.id } })).toBeNull();
        expect(await balance(accountId)).toBe(0);
        expect(unexpected(results)).toEqual([]);
        expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
      }
    });
  });

  describe('crossed transfers deleted together', () => {
    it('two transfers A to B and B to A deleted at the same time, 20 rounds: no deadlock, both deleted', async () => {
      const a = await newAccount('xfer a');
      const b = await newAccount('xfer b');
      for (const id of [a, b]) await prisma.account.update({ where: { id }, data: { balance: 100, totalBalance: 100, availableBalance: 100 } });
      for (let round = 0; round < 20; round++) {
        const t1 = await prisma.transaction.create({ data: { householdId, type: 'TRANSFER', fromAccountId: a, toAccountId: b, amount: 5, date: DAY, paid: true, categoryName: 'TRANSFER' } });
        const t2 = await prisma.transaction.create({ data: { householdId, type: 'TRANSFER', fromAccountId: b, toAccountId: a, amount: 7, date: DAY, paid: true, categoryName: 'TRANSFER' } });

        const results = await Promise.allSettled([svc.deleteTransaction(t1.id, householdId), svc.deleteTransaction(t2.id, householdId)]);

        expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
        expect(await prisma.transaction.count({ where: { type: 'TRANSFER', householdId } })).toBe(0);
      }
    });
  });

  describe('delete guard', () => {
    it('runs on the row this transaction has locked and re-read; a paid transfer has its own path and skips it', async () => {
      const a = await newAccount('guard a');
      const b = await newAccount('guard b');
      await prisma.account.update({ where: { id: b }, data: { balance: 10, totalBalance: 10, availableBalance: 10 } });
      const transfer = await prisma.transaction.create({
        data: { householdId, type: 'TRANSFER', fromAccountId: a, toAccountId: b, amount: 5, date: DAY, paid: true, categoryName: 'TRANSFER' },
      });
      let ran = 0;
      await svc.deleteTransaction(transfer.id, householdId, { guard: async () => void (ran += 1) });
      expect(ran).toBe(0);

      const accountId = await newAccount('guard locked');
      const row = await expense(accountId);
      let locked: boolean | undefined;
      await svc.deleteTransaction(row.id, householdId, {
        guard: async () => {
          // Another connection cannot take the row meanwhile: the guard runs on the locked row.
          const other = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM transactions WHERE id = ${row.id}::uuid FOR UPDATE SKIP LOCKED`;
          locked = other.length === 0;
        },
      });
      expect(locked).toBe(true);
    });

    it('an update that commits between the delete read and its lock makes the delete read again (the balance reverts the new amount)', async () => {
      const accountId = await newAccount('guard stale');
      const row = await expense(accountId);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let holding!: () => void;
      const hold = new Promise<void>((resolve) => (holding = resolve));
      // An update holds the row lock (inside its beforeWrite) while the delete reads and then waits for the lock.
      const update = svc.updateTransaction(row.id, householdId, { amount: 30 }, { beforeWrite: async () => { holding(); await held; } });
      await hold;
      const del = svc.deleteTransaction(row.id, householdId);
      await new Promise((r) => setTimeout(r, 300));
      release();

      await Promise.all([update, del]);

      expect(await prisma.transaction.count({ where: { id: row.id } })).toBe(0);
      expect(await balance(accountId)).toBe(0);
    });
  });
});
