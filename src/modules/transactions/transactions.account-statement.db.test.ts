import { execSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

/**
 * P36 L2 against a real PostgreSQL (invented data): the statement of an account lists the transfers it takes part in.
 * A transfer is stored once, with fromAccountId/toAccountId (accountId empty), so a filter on accountId alone never
 * found it and the sum of the lines did not close with the balance.
 *
 * Opt-in like the other *.db.test.ts: TEST_DATABASE_ADMIN_URL must point at a throwaway server.
 *   TZ=America/Sao_Paulo node ../tools/with-smoke-pg.mjs npx vitest run src/modules/transactions/transactions.account-statement.db.test.ts
 */
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
if (process.env.CI && !adminUrl) throw new Error('TEST_DATABASE_ADMIN_URL is required in CI (see .github/workflows/ci.yml)');

vi.mock('../../shared/db/prisma.js', async () => {
  const { PrismaClient } = await import('../../generated/prisma/client.js');
  const { PrismaPg } = await import('@prisma/adapter-pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  return { prisma: new PrismaClient({ adapter: new PrismaPg(pool) }), testPool: pool };
});

describe.skipIf(!adminUrl)('account statement with transfers on a real database', () => {
  const scratch = `prumo_test_statement_${Date.now()}`;
  const admin = new pg.Client({ connectionString: adminUrl });

  let prisma: typeof import('../../shared/db/prisma.js').prisma;
  let pool: pg.Pool;
  let tx: typeof import('./transactions.service.js');
  let householdId: string;
  let azulId: string;
  let verdeId: string;
  let brokerId: string;
  let cardId: string;
  let antigaId: string;
  let antigaDestinoId: string;
  const ids: Record<string, string> = {};

  const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
  const keyOf = (id: string) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? id;
  const money = (v: unknown) => Math.round(Number(v) * 100) / 100;

  type Row = Awaited<ReturnType<typeof import('./transactions.service.js').listTransactions>>['data'][number];
  /** What a line does to the account, computed from the stored columns (not from any field of the response). */
  function effect(row: Row, accountId: string): number {
    const amount = money(row.amount);
    if (row.type === 'INCOME') return amount;
    if (row.type === 'EXPENSE') return -amount;
    if (row.type === 'TRANSFER') return row.fromAccountId === accountId ? -amount : row.toAccountId === accountId ? amount : 0;
    return 0;
  }

  async function allRows(accountId: string, extra: Record<string, unknown> = {}) {
    const out: Row[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await tx.listTransactions({ householdId, accountId, limit: 2, cursor, ...extra } as never);
      out.push(...res.data);
      if (!res.pagination.hasMore) break;
      cursor = res.pagination.nextCursor ?? undefined;
    }
    return out;
  }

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
    tx = await import('./transactions.service.js');
    const invoice = await import('./credit-card-invoice.service.js');

    householdId = (await prisma.household.create({ data: { name: 'Test household' } })).id;
    const mk = async (name: string, type: 'CHECKING' | 'INVESTMENT' | 'CREDIT', extra: Record<string, unknown> = {}) =>
      (await prisma.account.create({ data: { householdId, name, type, ...extra } as never })).id;
    azulId = await mk('Banco Azul', 'CHECKING');
    verdeId = await mk('Banco Verde', 'CHECKING');
    brokerId = await mk('Corretora Lua', 'INVESTMENT');
    cardId = await mk('Cartao Sol', 'CREDIT', { closingDay: 5, dueDay: 12, creditLimit: 5000, totalLimit: 5000, availableLimit: 5000 });

    antigaId = await mk('Banco Antigo', 'CHECKING');
    antigaDestinoId = await mk('Banco Antigo Destino', 'CHECKING');

    const mkTx = async (key: string, input: Record<string, unknown>) => {
      ids[key] = (await tx.createTransaction({ householdId, isSplit: false, paid: true, ...input } as never)).id;
    };
    await mkTx('salary', { accountId: azulId, type: 'INCOME', categoryName: 'SALARY', amount: 1000, description: 'salary', date: utc(2026, 10, 3) });
    await mkTx('market', { accountId: azulId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 30, description: 'market', date: utc(2026, 10, 10) });
    ids.out100 = (await tx.createTransfer({ householdId, fromAccountId: azulId, toAccountId: verdeId, amount: 100, description: 'out100', date: utc(2026, 10, 12) })).id;
    ids.aporte = (await tx.createTransfer({ householdId, fromAccountId: azulId, toAccountId: brokerId, amount: 40, description: 'aporte', date: utc(2026, 10, 12), categoryName: 'GENERAL' } as never)).id;
    ids.in25 = (await tx.createTransfer({ householdId, fromAccountId: verdeId, toAccountId: azulId, amount: 25, description: 'in25', date: utc(2026, 11, 2) })).id;
    await mkTx('antiga-salary', { accountId: antigaId, type: 'INCOME', categoryName: 'SALARY', amount: 500, description: 'salary', date: utc(2026, 10, 3) });
    const accounts = await import('../accounts/accounts.service.js');
    // POST /accounts/transfer shape: two rows, each with accountId AND fromAccountId/toAccountId
    ids.antiga = (await accounts.transferBetweenAccounts(householdId, { fromAccountId: antigaId, toAccountId: antigaDestinoId, amount: 100 } as never)).transactions[0]!.id;
    await mkTx('card-buy', { accountId: cardId, type: 'EXPENSE', categoryName: 'GROCERIES', amount: 80, description: 'card-buy', date: utc(2026, 10, 8) });
    ids.invoicePay = (await invoice.payCreditCardInvoice({ accountId: cardId, householdId, sourceAccountId: azulId, month: '2026-10', amount: 80, paymentDate: utc(2026, 10, 20) } as never) as never as { paymentTransaction: { id: string } }).paymentTransaction.id;
  }, 120_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pool?.end();
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  });

  it('the statement of Banco Azul lists the outgoing transfer of 100 as -100', async () => {
    const rows = await allRows(azulId);
    const line = rows.find((r) => r.id === ids.out100);
    expect(line, `lines: ${rows.map((r) => keyOf(r.id)).join(', ')}`).toBeDefined();
    expect(effect(line!, azulId)).toBe(-100);
  });

  it('the sum of the lines closes with the balance of the account', async () => {
    const rows = await allRows(azulId);
    const sum = rows.reduce((s, r) => s + effect(r, azulId), 0);
    const balance = money((await prisma.account.findUniqueOrThrow({ where: { id: azulId } })).balance);
    // 1000 salary - 30 market - 100 - 40 aporte + 25 incoming - 80 invoice payment
    expect(balance).toBe(775);
    expect(money(sum)).toBe(balance);
  });

  it('the destination shows the same transfer as +100, and the incoming one as +25 on Banco Azul', async () => {
    const verde = await allRows(verdeId);
    expect(verde.map((r) => keyOf(r.id)).sort()).toEqual(['in25', 'out100']);
    expect(effect(verde.find((r) => r.id === ids.out100)!, verdeId)).toBe(100);
    expect(effect(verde.find((r) => r.id === ids.in25)!, verdeId)).toBe(-25);
    const azul = await allRows(azulId);
    expect(effect(azul.find((r) => r.id === ids.in25)!, azulId)).toBe(25);
    const verdeBalance = money((await prisma.account.findUniqueOrThrow({ where: { id: verdeId } })).balance);
    expect(money(verde.reduce((s, r) => s + effect(r, verdeId), 0))).toBe(verdeBalance);
  });

  it('an aporte shows on the bank (-40) and on the investment account (+40), once each', async () => {
    const azul = await allRows(azulId);
    expect(azul.filter((r) => r.id === ids.aporte)).toHaveLength(1);
    expect(effect(azul.find((r) => r.id === ids.aporte)!, azulId)).toBe(-40);
    const broker = await allRows(brokerId);
    expect(broker.map((r) => keyOf(r.id))).toEqual(['aporte']);
    expect(effect(broker[0]!, brokerId)).toBe(40);
  });

  it('the payment of an invoice is one line, on the paying account only, and the card statement is unchanged', async () => {
    const azul = await allRows(azulId);
    expect(azul.filter((r) => r.id === ids.invoicePay)).toHaveLength(1);
    const card = await allRows(cardId);
    expect(card.map((r) => keyOf(r.id))).toEqual(['card-buy']);
  });

  it('paginating with a cursor repeats no line and skips none, and the total counts the transfers', async () => {
    const rows = await allRows(azulId); // pages of 2
    const keys = rows.map((r) => keyOf(r.id));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual(['aporte', 'in25', 'invoicePay', 'market', 'out100', 'salary']);
    const first = await tx.listTransactions({ householdId, accountId: azulId, limit: 2 } as never);
    expect(first.pagination.total).toBe(6);
  });

  it('the month and category filters and the search keep working with the transfers', async () => {
    const october = await allRows(azulId, { month: '2026-10' });
    expect(october.map((r) => keyOf(r.id)).sort()).toEqual(['aporte', 'invoicePay', 'market', 'out100', 'salary']);
    const november = await allRows(azulId, { month: '2026-11' });
    expect(november.map((r) => keyOf(r.id))).toEqual(['in25']);
    const byCategory = await allRows(azulId, { categoryName: 'GENERAL' });
    expect(byCategory.map((r) => keyOf(r.id))).toEqual(['aporte']);
    const searched = await allRows(azulId, { search: 'out100' });
    expect(searched.map((r) => keyOf(r.id))).toEqual(['out100']);
    const onlyTransfers = await allRows(azulId, { type: 'TRANSFER' });
    expect(onlyTransfers.map((r) => keyOf(r.id)).sort()).toEqual(['aporte', 'in25', 'out100']);
  });

  it('a transfer row carries the signed effect on the queried account (accountAmount)', async () => {
    const azul = await allRows(azulId);
    const out = azul.find((r) => r.id === ids.out100) as unknown as { accountAmount?: number };
    const inc = azul.find((r) => r.id === ids.in25) as unknown as { accountAmount?: number };
    expect([out?.accountAmount, inc?.accountAmount]).toEqual([-100, 25]);
    const verde = await allRows(verdeId);
    expect((verde.find((r) => r.id === ids.out100) as unknown as { accountAmount?: number }).accountAmount).toBe(100);
  });

  it('a transfer of the older shape (two rows with accountId) shows once on each side and counts once in the total', async () => {
    const origin = await allRows(antigaId);
    const transfersOut = origin.filter((r) => r.type === 'TRANSFER');
    expect(transfersOut).toHaveLength(1);
    expect(money(transfersOut[0]!.amount)).toBe(-100);
    const destination = await allRows(antigaDestinoId);
    expect(destination.filter((r) => r.type === 'TRANSFER')).toHaveLength(1);
    expect(money(destination.find((r) => r.type === 'TRANSFER')!.amount)).toBe(100);
    const page = await tx.listTransactions({ householdId, accountId: antigaId, limit: 50 } as never);
    expect(page.pagination.total).toBe(2); // the salary and the transfer
    const out = page.data.find((r) => r.type === 'TRANSFER') as unknown as { accountAmount?: number };
    expect(out.accountAmount).toBe(-100);
    const dest = (await tx.listTransactions({ householdId, accountId: antigaDestinoId, limit: 50 } as never)).data[0] as unknown as { accountAmount?: number };
    expect(dest.accountAmount).toBe(100);
  });
});
