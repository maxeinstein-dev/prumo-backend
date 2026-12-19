/**
 * In-memory stand-in for the Prisma calls the recurring-transactions module, the monthly-sheet importer and the
 * "follow the last amount" rule make. Dates are 'YYYY-MM-DD' days (read back as UTC midnight, like a @db.Date
 * column), amounts are numbers (read back as decimal-likes), interactive transactions are all-or-nothing, and
 * transaction.sourceRef is unique per household (P2002), like the real table.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { vi } from 'vitest';
import { dayString } from '../recurring-dates.js';

type Row = Record<string, unknown> & { id: string };
type Where = Record<string, unknown>;

const SPECS: Record<string, { unique: string[][]; defaults: () => Record<string, unknown> }> = {
  transaction: {
    unique: [['householdId', 'sourceRef']],
    defaults: () => ({
      description: null, notes: null, sourceRef: null, paid: true, accountId: null, recurringTransactionId: null,
      installmentId: null, installmentNumber: null, totalInstallments: null, attachmentUrl: null, type: 'EXPENSE', competenceMonth: null, plannedAmount: null, isRefund: false, invoicePaymentAccountId: null,
    }),
  },
  recurringTransaction: {
    unique: [],
    defaults: () => ({ description: null, endDate: null, lastRunDate: null, isActive: true, followLastAmount: false, frequency: 'MONTHLY', competenceOffsetMonths: null,
      forecastStrategy: 'LAST', forecastWindow: null, dailyRate: null, safetyBusinessDays: 0, nonWorkingDays: [], optionalHolidays: [], aliases: [],
      earlyDiscountDay: null, earlyDiscountType: null, earlyDiscountValue: null }),
  },
  account: { unique: [], defaults: () => ({ balance: 0, isActive: true, type: 'CHECKING', name: 'Conta' }) },
  category: { unique: [], defaults: () => ({}) },
  // P19: people, the shares of a transaction and the default split of a recurrence
  person: { unique: [], defaults: () => ({ isActive: true, userId: null }) },
  transactionShare: { unique: [['transactionId', 'personId', 'direction']], defaults: () => ({ note: null, source: 'manual' }) },
  recurringTransactionShare: { unique: [['recurringTransactionId', 'personId']], defaults: () => ({ percent: null, amount: null }) },
  // P34: how an entry became an occurrence, and the pairs the user undid
  recurringLinkMark: { unique: [['recurringTransactionId', 'transactionId']], defaults: () => ({ competenceFilled: false, rejected: false }) },
  // P34 L3: the occurrences the user skipped (history shown on the list)
  recurringSkip: { unique: [['recurringTransactionId', 'dueDate']], defaults: () => ({}) },
};

type Store = Record<string, Row[]>;
export const store: Store = {};
let sequence = 0;

export function resetStore(): void {
  for (const name of Object.keys(SPECS)) store[name] = [];
  sequence = 0;
}
resetStore();

function prismaError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function toStored(field: string, value: unknown): unknown {
  if (value instanceof Date) return dayString(value);
  if ((field === 'amount' || field === 'plannedAmount' || field === 'dailyRate' || field === 'earlyDiscountValue' || field === 'percent') && value !== null && typeof value === 'object') return Number(String(value));
  return value;
}

function matches(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, condition] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(condition as Where[]).some((branch) => matches(row, branch))) return false;
      continue;
    }
    if (key === 'AND') {
      const branches = Array.isArray(condition) ? (condition as Where[]) : [condition as Where];
      if (!branches.every((branch) => matches(row, branch))) return false;
      continue;
    }
    if (key === 'NOT') {
      if (matches(row, condition as Where)) return false;
      continue;
    }
    // A fake row does not carry every column: this one counts as its database default (false) when absent
    const value = key === 'isBalanceAdjustment' ? (row[key] ?? false) : row[key];
    if (condition === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (typeof condition !== 'object' || condition instanceof Date) {
      if (value !== toStored(key, condition)) return false;
      continue;
    }
    const c = condition as Record<string, unknown>;
    if ('in' in c && !(c.in as unknown[]).includes(value)) return false;
    if ('not' in c && (c.not === null ? value === null || value === undefined : value === c.not)) return false;
    if ('gte' in c && !(String(value) >= String(toStored(key, c.gte)))) return false;
    if ('gt' in c && !(String(value) > String(toStored(key, c.gt)))) return false;
    if ('lte' in c && !(String(value) <= String(toStored(key, c.lte)))) return false;
    if ('startsWith' in c && !(typeof value === 'string' && value.startsWith(c.startsWith as string))) return false;
    if ('contains' in c && !(typeof value === 'string' && value.includes(c.contains as string))) return false;
    if ('lt' in c && !(String(value) < String(toStored(key, c.lt)))) return false;
  }
  return true;
}

const decimal = (n: number) => ({ toNumber: () => n, toString: () => n.toFixed(2), equals: (other: { toNumber(): number }) => other.toNumber() === n });

function project(row: Row, select?: Record<string, boolean>): Record<string, unknown> {
  const full: Record<string, unknown> = { ...row };
  if (typeof row.amount === 'number') full.amount = decimal(row.amount);
  if (typeof row.dailyRate === 'number') full.dailyRate = decimal(row.dailyRate);
  if (typeof row.earlyDiscountValue === 'number') full.earlyDiscountValue = decimal(row.earlyDiscountValue);
  if (typeof row.percent === 'number') full.percent = decimal(row.percent);
  for (const f of ['date', 'startDate', 'nextRunAt', 'endDate', 'lastRunDate']) {
    if (typeof row[f] === 'string') full[f] = new Date(`${row[f]}T00:00:00.000Z`);
  }
  if (!select) return full;
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, full[k]]));
}

/** `include: { account: ... }` on a row that has an accountId. */
function withInclude(out: Record<string, unknown>, row: Row, include?: Record<string, unknown>): Record<string, unknown> {
  if (include?.account) {
    const account = store.account!.find((a) => a.id === row.accountId);
    out.account = account ? { id: account.id, name: account.name, type: account.type } : null;
  }
  return out;
}

function build(name: string, data: Record<string, unknown>): Row {
  sequence += 1;
  const row: Row = { id: `${name}-${String(sequence).padStart(5, '0')}`, createdAt: sequence, ...SPECS[name]!.defaults() } as Row;
  for (const [field, value] of Object.entries(data)) if (value !== undefined) row[field] = toStored(field, value);
  return row;
}

function collides(name: string, candidate: Row, others: Row[]): boolean {
  return SPECS[name]!.unique.some((fields) => {
    if (fields.some((f) => candidate[f] === null || candidate[f] === undefined)) return false;
    return others.some((o) => o !== candidate && fields.every((f) => o[f] === candidate[f]));
  });
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Array<Record<string, 'asc' | 'desc'>>;
  return [...rows].sort((a, b) => {
    for (const key of keys) {
      const [field, direction] = Object.entries(key)[0]!;
      const av = a[field] as string | number;
      const bv = b[field] as string | number;
      if (av === bv) continue;
      return (av < bv ? -1 : 1) * (direction === 'desc' ? -1 : 1);
    }
    return 0;
  });
}

/** { a_b: { a: 1, b: 2 } } (a compound unique key) as { a: 1, b: 2 }. */
function flattenUnique(where: Where): Where {
  const out: Where = {};
  for (const [key, value] of Object.entries(where)) {
    if (value && typeof value === 'object' && !(value instanceof Date) && key.includes('_')) Object.assign(out, value);
    else out[key] = value;
  }
  return out;
}

function table(name: string) {
  const rows = () => store[name]!;
  return {
    findMany: vi.fn(async (args: { where?: Where; select?: Record<string, boolean>; orderBy?: unknown; include?: Record<string, unknown>; take?: number } = {}) =>
      sortRows(rows().filter((r) => matches(r, args.where)), args.orderBy).slice(0, args.take).map((r) => withInclude(project(r, args.select), r, args.include))),
    findFirst: vi.fn(async (args: { where?: Where; select?: Record<string, boolean>; orderBy?: unknown; include?: Record<string, unknown> } = {}) => {
      const found = sortRows(rows().filter((r) => matches(r, args.where)), args.orderBy)[0];
      return found ? withInclude(project(found, args.select), found, args.include) : null;
    }),
    findUnique: vi.fn(async (args: { where: Where; select?: Record<string, boolean> }) => {
      const found = rows().find((r) => matches(r, flattenUnique(args.where)));
      return found ? project(found, args.select) : null;
    }),
    upsert: vi.fn(async (args: { where: Where; create: Record<string, unknown>; update: Record<string, unknown> }) => {
      const found = rows().find((r) => matches(r, flattenUnique(args.where)));
      if (found) {
        for (const [field, value] of Object.entries(args.update)) found[field] = toStored(field, value);
        return project(found);
      }
      const row = build(name, args.create);
      rows().push(row);
      return project(row);
    }),
    create: vi.fn(async (args: { data: Record<string, unknown>; select?: Record<string, boolean>; include?: Record<string, unknown> }) => {
      const row = build(name, args.data);
      if (collides(name, row, rows())) throw prismaError('P2002', `Unique constraint failed: ${name}`);
      rows().push(row);
      return withInclude(project(row, args.select), row, args.include);
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown>; include?: Record<string, unknown> }) => {
      const row = rows().find((r) => r.id === args.where.id);
      if (!row) throw prismaError('P2025', 'Record to update not found.');
      const next: Row = { ...row };
      for (const [field, value] of Object.entries(args.data)) next[field] = toStored(field, value);
      if (collides(name, next, rows().filter((r) => r !== row))) throw prismaError('P2002', 'Unique constraint failed');
      Object.assign(row, next);
      return withInclude(project(row), row, args.include);
    }),
    groupBy: vi.fn(async (args: { by: string[]; where?: Where; _max: Record<string, boolean> }) => {
      const field = args.by[0]!;
      const groups = new Map<unknown, Row[]>();
      for (const r of rows().filter((row) => matches(row, args.where))) {
        const list = groups.get(r[field]) ?? [];
        list.push(r);
        groups.set(r[field], list);
      }
      return [...groups.entries()].map(([key, list]) => {
        const out: Record<string, unknown> = { [field]: key, _max: {} };
        for (const f of Object.keys(args._max)) {
          const top = list.map((r) => r[f] as string).sort().pop();
          (out._max as Record<string, unknown>)[f] = top === undefined ? null : new Date(`${top}T00:00:00.000Z`);
        }
        return out;
      });
    }),
    // P48 02: the sum and count of the refunds of a purchase (refund-link.ts); amounts are plain numbers here
    aggregate: vi.fn(async (args: { where?: Where }) => {
      const found = rows().filter((r) => matches(r, args.where));
      return { _sum: { amount: found.length ? found.reduce((sum, r) => sum + Number(r.amount ?? 0), 0) : null }, _count: { _all: found.length } };
    }),
    createMany: vi.fn(async (args: { data: Record<string, unknown>[] }) => {
      for (const data of args.data) {
        const row = build(name, data);
        if (collides(name, row, rows())) throw prismaError('P2002', `Unique constraint failed: ${name}`);
        rows().push(row);
      }
      return { count: args.data.length };
    }),
    deleteMany: vi.fn(async (args: { where?: Where } = {}) => {
      const before = rows().length;
      store[name] = rows().filter((r) => !matches(r, args.where));
      return { count: before - store[name]!.length };
    }),
    updateMany: vi.fn(async (args: { where?: Where; data: Record<string, unknown> }) => {
      const found = rows().filter((r) => matches(r, args.where));
      for (const row of found) for (const [field, value] of Object.entries(args.data)) row[field] = toStored(field, value);
      return { count: found.length };
    }),
  };
}

function snapshot(): Store {
  return Object.fromEntries(Object.entries(store).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
}

export const fakePrisma = {
  transaction: table('transaction'),
  recurringTransaction: table('recurringTransaction'),
  account: table('account'),
  category: table('category'),
  person: table('person'),
  transactionShare: table('transactionShare'),
  recurringTransactionShare: table('recurringTransactionShare'),
  recurringLinkMark: table('recurringLinkMark'),
  recurringSkip: table('recurringSkip'),
  /** External refs (card statement import) do not exist in these scenarios: nothing is linked. */
  transactionExternalRef: {
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    createMany: vi.fn(async () => ({ count: 0 })),
  },
  /** Row locks (SELECT ... FOR UPDATE) have nothing to lock in memory. */
  $queryRaw: vi.fn(async () => []),
  /**
   * pg_advisory_xact_lock: a lock per key held until the end of the interactive transaction that took it, so a second
   * transaction asking for the same key waits (concurrent calls interleave at every await, like two connections).
   * Taking the same key twice in one transaction is a no-op, like Postgres.
   */
  $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join('?').includes('pg_advisory_xact_lock')) throw new Error(`Unexpected raw query: ${strings.join('?')}`);
    const held = txLocks.getStore();
    const key = String(values[0]);
    if (!held || held.has(key)) return 0;
    while (lockTails.has(key)) await lockTails.get(key);
    let release!: () => void;
    lockTails.set(key, new Promise<void>((resolve) => (release = resolve)));
    held.set(key, () => {
      lockTails.delete(key);
      release();
    });
    return 0;
  }),
  $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
    const saved = snapshot();
    const held = new Map<string, () => void>();
    try {
      return await txLocks.run(held, () => callback(fakePrisma));
    } catch (error) {
      for (const key of Object.keys(store)) delete store[key];
      Object.assign(store, saved);
      throw error;
    } finally {
      for (const release of held.values()) release();
    }
  }),
};

const txLocks = new AsyncLocalStorage<Map<string, () => void>>();
const lockTails = new Map<string, Promise<void>>();

// ---- Transactions service stand-ins (they keep the account balance like the real one) -----------------------

function move(account: Row | undefined, type: unknown, amount: number, sign: 1 | -1): void {
  if (!account) return;
  const delta = (type === 'INCOME' ? 1 : -1) * sign * amount;
  account.balance = Math.round(((account.balance as number) + delta) * 100) / 100;
}

export const fakeServices = {
  createTransaction: vi.fn(async (input: Record<string, unknown>, _userId?: string, hooks?: { inTransaction?: (tx: unknown, created: { id: string }) => Promise<void> }) => {
    const account = store.account!.find((a) => a.id === input.accountId);
    if (!account) throw Object.assign(new Error('Account not found'), { statusCode: 404 });
    const row = build('transaction', {
      householdId: input.householdId, accountId: input.accountId, type: input.type ?? 'EXPENSE', categoryName: input.categoryName,
      amount: input.amount, description: input.description ?? null, date: input.date, notes: input.notes ?? null,
      paid: input.paid !== false, sourceRef: input.sourceRef ?? null, recurringTransactionId: input.recurringTransactionId ?? null,
      competenceMonth: input.competenceMonth ?? null,
    });
    if (collides('transaction', row, store.transaction!)) throw prismaError('P2002', 'Unique constraint failed');
    const saved = snapshot();
    store.transaction!.push(row);
    if (row.paid) move(account, row.type, row.amount as number, 1);
    if (hooks?.inTransaction) {
      try {
        await hooks.inTransaction(fakePrisma, { id: row.id });
      } catch (error) {
        for (const key of Object.keys(store)) delete store[key];
        Object.assign(store, saved);
        throw error;
      }
    }
    return { ...project(row), amount: row.amount };
  }),
  /** Same balance rules as the real updateTransaction for amount and paid changes; hooks run in the transaction. */
  updateTransaction: vi.fn(
    async (id: string, householdId: string, input: Record<string, unknown>, hooks?: { inTransaction?: (tx: unknown) => Promise<void> }) => {
      const row = store.transaction!.find((t) => t.id === id && t.householdId === householdId);
      if (!row) throw Object.assign(new Error('Transaction not found'), { statusCode: 404 });
      const account = store.account!.find((a) => a.id === row.accountId);
      const saved = snapshot();
      try {
        if (row.paid) move(account, row.type, row.amount as number, -1);
        const next: Row = { ...row };
        for (const [field, value] of Object.entries(input)) if (value !== undefined) next[field] = toStored(field, value);
        if (collides('transaction', next, store.transaction!.filter((t) => t !== row))) throw prismaError('P2002', 'Unique constraint failed');
        Object.assign(row, next);
        if (row.paid) move(account, row.type, row.amount as number, 1);
        if (hooks?.inTransaction) await hooks.inTransaction(fakePrisma);
      } catch (error) {
        for (const key of Object.keys(store)) delete store[key];
        Object.assign(store, saved);
        throw error;
      }
      return { ...project(row), amount: row.amount };
    },
  ),
  deleteTransaction: vi.fn(async (id: string, householdId: string) => {
    const row = store.transaction!.find((t) => t.id === id && t.householdId === householdId);
    if (!row) throw Object.assign(new Error('Transaction not found'), { statusCode: 404 });
    if (row.paid) move(store.account!.find((a) => a.id === row.accountId), row.type, row.amount as number, -1);
    store.transaction = store.transaction!.filter((t) => t !== row);
  }),
  reset(): void {
    fakeServices.createTransaction.mockClear();
    fakeServices.updateTransaction.mockClear();
  },
};

// ---- Seed helpers -------------------------------------------------------------------------------------------

export function seedAccount(data: { id: string; householdId: string; name?: string; type?: string; balance?: number; linkedAccountId?: string }): Row {
  const row = build('account', data);
  store.account!.push(row);
  return row;
}

export interface SeedTx {
  id?: string;
  householdId: string;
  accountId: string;
  description: string | null;
  amount: number;
  /** YYYY-MM-DD */
  date: string;
  type?: 'INCOME' | 'EXPENSE';
  paid?: boolean;
  categoryName?: string;
  sourceRef?: string | null;
  recurringTransactionId?: string | null;
  installmentId?: string | null;
  installmentNumber?: number | null;
  totalInstallments?: number | null;
  attachmentUrl?: string | null;
  invoicePaymentAccountId?: string | null;
  invoicePaymentMonth?: string | null;
  competenceMonth?: string | null;
}

export function seedTransaction(data: SeedTx): Row {
  const row = build('transaction', { categoryName: 'OTHER_EXPENSES', ...data });
  store.transaction!.push(row);
  return row;
}

export interface SeedRecurrence {
  id?: string;
  householdId: string;
  accountId: string;
  description: string | null;
  amount: number;
  /** YYYY-MM-DD */
  nextRunAt: string;
  startDate?: string;
  categoryName?: string;
  frequency?: string;
  isActive?: boolean;
  followLastAmount?: boolean;
  endDate?: string | null;
  competenceOffsetMonths?: number | null;
  forecastStrategy?: 'LAST' | 'FIXED' | 'CONSERVATIVE' | 'PER_BUSINESS_DAY';
  forecastWindow?: number | null;
  dailyRate?: number | null;
  safetyBusinessDays?: number;
  nonWorkingDays?: string[];
  optionalHolidays?: string[];
  aliases?: string[];
  earlyDiscountDay?: number | null;
  earlyDiscountType?: 'FIXED' | 'PERCENT' | null;
  earlyDiscountValue?: number | null;
}

export function seedRecurrence(data: SeedRecurrence): Row {
  const row = build('recurringTransaction', { categoryName: 'UTILITIES', startDate: data.nextRunAt, ...data });
  store.recurringTransaction!.push(row);
  return row;
}

export const rowsOf = (name: keyof typeof SPECS): Row[] => store[name]!;
export const rowById = (name: keyof typeof SPECS, id: string): Row => store[name]!.find((r) => r.id === id)!;

export function seedPerson(data: { id: string; householdId: string; name: string; isActive?: boolean; userId?: string | null }): Row {
  const row = build('person', data);
  store.person!.push(row);
  return row;
}

/** A default-split rule of a recurrence (P19): percent or a fixed amount. */
export function seedDefaultShare(data: { householdId: string; recurringTransactionId: string; personId: string; percent?: number | null; amount?: number | null }): Row {
  const row = build('recurringTransactionShare', data);
  store.recurringTransactionShare!.push(row);
  return row;
}

export function seedShare(data: { householdId: string; transactionId: string; personId: string; amount: number; direction?: string; source?: string }): Row {
  const row = build('transactionShare', { direction: 'THEY_OWE_ME', ...data });
  store.transactionShare!.push(row);
  return row;
}
