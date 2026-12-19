import { describe, expect, it, vi } from 'vitest';
import { CategoryName } from '../../shared/enums/index.js';
import { parseMaxFinGrid } from './parsers/maxfin.parser.js';
import { loadMaxFinExport, type MaxFinExportDb } from './maxfin-export.loader.js';

// Invented data. Decimals and dates come the way Prisma returns them (Decimal object, UTC midnight).
const HH = 'hh-1';
const dec = (value: number) => ({ toNumber: () => value });
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);

function fakeDb(rows: unknown[]) {
  const transactionFindMany = vi.fn().mockResolvedValue(rows);
  const accountFindMany = vi.fn().mockResolvedValue([
    { id: 'chk', type: 'CHECKING', closingDay: null, dueDay: null },
    { id: 'card', type: 'CREDIT', closingDay: 2, dueDay: 9 },
  ]);
  const categoryFindMany = vi.fn().mockResolvedValue([{ id: 'c1', name: 'Pets' }]);
  const db = {
    account: { findMany: accountFindMany },
    transaction: { findMany: transactionFindMany },
    category: { findMany: categoryFindMany },
  } as unknown as MaxFinExportDb;
  return { db, transactionFindMany, accountFindMany, categoryFindMany };
}

const base = {
  type: 'EXPENSE',
  accountId: 'chk',
  categoryName: CategoryName.FOOD,
  description: 'Mercado',
  amount: dec(120.5),
  date: utc('2026-12-10'),
  notes: null,
  paid: true,
  competenceMonth: null,
  isRefund: false,
  installmentNumber: null,
  totalInstallments: null,
  recurringTransactionId: null,
  sourceRef: null,
  attachmentUrl: null,
  invoicePaymentAccountId: null,
  plannedAmount: null,
  shares: [],
};

describe('loadMaxFinExport', () => {
  it('reads only the household, only income and expenses, in the reference month or the date neighbourhood', async () => {
    const { db, transactionFindMany, accountFindMany, categoryFindMany } = fakeDb([]);
    await loadMaxFinExport(db, { householdId: HH, month: '2026-12' });

    const args = transactionFindMany.mock.calls[0]?.[0];
    expect(args.where.householdId).toBe(HH);
    expect(args.where.type).toEqual({ in: ['INCOME', 'EXPENSE'] });
    // A superset: reference month, or dates from the start of the previous month to the end of the month
    expect(args.where.OR).toEqual([{ competenceMonth: '2026-12' }, { date: { gte: utc('2026-11-01'), lte: utc('2026-12-31') } }]);
    expect(accountFindMany.mock.calls[0]?.[0].where).toEqual({ householdId: HH });
    expect(categoryFindMany.mock.calls[0]?.[0].where).toEqual({ householdId: HH });
  });

  it('turns the rows into the sheet: numbers from Decimal, days from UTC dates, people from shares', async () => {
    const { db } = fakeDb([
      { ...base, id: 't1', shares: [{ amount: dec(60.25), direction: 'THEY_OWE_ME', person: { name: 'Fulana' } }], amount: dec(120.5) },
      { ...base, id: 't2', description: 'Pagamento de fatura', accountId: 'chk', amount: dec(900), invoicePaymentAccountId: 'card' },
      { ...base, id: 't3', description: 'Loja', accountId: 'card', date: utc('2026-11-20'), amount: dec(90), installmentNumber: 3, totalInstallments: 10 },
      { ...base, id: 't4', description: 'Ração', categoryName: 'CUSTOM:c1' },
    ]);
    const out = await loadMaxFinExport(db, { householdId: HH, month: '2026-12' });

    expect(out.month).toBe('2026-12');
    expect(out.tabName).toBe('DEZ (Prumo)');
    const parsed = parseMaxFinGrid(out.rows, { sheetName: out.tabName });
    const byDescription = Object.fromEntries(parsed.rows.map((r) => [r.description, r]));
    expect(Object.keys(byDescription).sort()).toEqual(['Loja 3/10', 'Mercado', 'Ração']);
    expect(byDescription['Mercado']).toMatchObject({ amount: 120.5, shareHint: { kind: 'split', person: 'Fulana', percent: 50 } });
    expect(byDescription['Loja 3/10']).toMatchObject({ section: 'credit', amount: 90 });
    expect(byDescription['Ração']?.categoryKey).toBe('Pets');
  });

  it('carries an expense a person paid (no account) into the sheet with the name of who paid (P44 L5)', async () => {
    const { db, transactionFindMany } = fakeDb([
      {
        ...base,
        id: 't9',
        description: 'Água Teste',
        accountId: null,
        amount: dec(40),
        paidByPerson: { name: 'Pessoa Teste' },
        shares: [{ amount: dec(40), direction: 'I_OWE_THEM', person: { name: 'Pessoa Teste' } }],
      },
    ]);
    const out = await loadMaxFinExport(db, { householdId: HH, month: '2026-12' });
    expect(transactionFindMany.mock.calls[0]?.[0].select.paidByPerson).toEqual({ select: { name: true } });
    const parsed = parseMaxFinGrid(out.rows, { sheetName: out.tabName });
    expect(parsed.rows.find((r) => r.description === 'Água Teste')).toMatchObject({ amount: 40, shareHint: { kind: 'owed_by_me', person: 'Pessoa Teste' } });
  });

  it('reads the forecast kept apart from the paid amount (planned_amount) and shows both', async () => {
    const { db, transactionFindMany } = fakeDb([
      { ...base, id: 't1', description: 'Escola', amount: dec(175), plannedAmount: dec(200), recurringTransactionId: 'rec-1' },
    ]);
    const out = await loadMaxFinExport(db, { householdId: HH, month: '2026-12' });
    expect(transactionFindMany.mock.calls[0]?.[0].select.plannedAmount).toBe(true);
    expect(out.rows.find((r) => r[1] === 'Escola')?.slice(6, 9)).toEqual(['R$ 200,00', 'R$ 175,00', 'R$ 25,00']);
  });

  it('adds the occurrences the recurrences have not generated yet, as forecast bills still open', async () => {
    const { db } = fakeDb([]);
    const pendingOccurrences = vi.fn(async () => [
      {
        id: 'pending:rec-1:2026-12-10', type: 'EXPENSE', accountId: 'chk', categoryName: CategoryName.HOUSING, description: 'Condomínio',
        amount: 300, plannedAmount: 300, date: '2026-12-10', notes: null, paid: false, competenceMonth: '2026-12', isRefund: false,
        installmentNumber: null, totalInstallments: null, recurringTransactionId: 'rec-1', sourceRef: null, isInvoicePayment: false, shares: [],
      },
    ]);
    const out = await loadMaxFinExport({ ...db, pendingOccurrences }, { householdId: HH, month: '2026-12' });
    expect(pendingOccurrences).toHaveBeenCalledWith({ householdId: HH, month: '2026-12' });
    expect(out.rows.find((r) => r[1] === 'Condomínio')?.slice(6, 9)).toEqual(['R$ 300,00', '', 'R$ 300,00']);
    expect(parseMaxFinGrid(out.rows, { sheetName: out.tabName }).rows[0]).toMatchObject({ section: 'bills', amount: 300, paid: false });
  });

  it('a legacy invoice payment (marker only in attachmentUrl) is also left out', async () => {
    const { db } = fakeDb([{ ...base, id: 't1', description: 'Fatura', attachmentUrl: 'invoice_pay:card:2026-10' }]);
    const out = await loadMaxFinExport(db, { householdId: HH, month: '2026-12' });
    expect(parseMaxFinGrid(out.rows).rows).toEqual([]);
  });

  it('the tab of next month already lists the card purchases of the open invoice; Pix of today stays in this month', async () => {
    // Invented card closing on the 2nd: a purchase on 19/12 is in the invoice due in January
    const rows = [
      { ...base, id: 'c1', description: 'Livraria', accountId: 'card', date: utc('2026-12-19'), amount: dec(45) },
      { ...base, id: 'p1', description: 'Padaria', accountId: 'chk', date: utc('2026-12-19'), amount: dec(12) },
    ];
    const jan = await loadMaxFinExport(fakeDb(rows).db, { householdId: HH, month: '2027-01' });
    const dec26 = await loadMaxFinExport(fakeDb(rows).db, { householdId: HH, month: '2026-12' });
    expect(jan.tabName).toBe('JAN (Prumo)');
    expect(parseMaxFinGrid(jan.rows, { sheetName: jan.tabName }).rows.map((r) => [r.description, r.section])).toEqual([['Livraria', 'credit']]);
    expect(parseMaxFinGrid(dec26.rows, { sheetName: dec26.tabName }).rows.map((r) => r.description)).toEqual(['Padaria']);
  });

  it('rejects a month that is not YYYY-MM before touching the database', async () => {
    const { db, transactionFindMany } = fakeDb([]);
    await expect(loadMaxFinExport(db, { householdId: HH, month: '2026-13' })).rejects.toThrow();
    expect(transactionFindMany).not.toHaveBeenCalled();
  });
});
