import { describe, expect, it } from 'vitest';
import { CATEGORY_NAME_DISPLAY, CategoryName } from '../../shared/enums/index.js';
import { toCustomCategoryName } from '../../shared/utils/categoryHelpers.js';
import { parseMaxFinGrid } from './parsers/maxfin.parser.js';
import { suggestCategory } from './maxfin-import.helpers.js';
import {
  buildMaxFinGrid,
  maxfinTabName,
  type MaxFinExportAccount,
  type MaxFinExportInput,
  type MaxFinExportTransaction,
} from './maxfin-export.js';

// All data below is invented.
const CHECKING = 'acc-checking';
const WALLET = 'acc-wallet';
const CARD = 'acc-card';
const CUSTOM_ID = '22222222-2222-4222-8222-222222222222';

const ACCOUNTS: MaxFinExportAccount[] = [
  { id: CHECKING, type: 'CHECKING', closingDay: null, dueDay: null },
  { id: WALLET, type: 'CASH', closingDay: null, dueDay: null },
  { id: CARD, type: 'CREDIT', closingDay: 2, dueDay: 9 },
];

let seq = 0;
function tx(over: Partial<MaxFinExportTransaction>): MaxFinExportTransaction {
  seq += 1;
  return {
    id: `t${seq}`,
    type: 'EXPENSE',
    accountId: CHECKING,
    categoryName: CategoryName.OTHER_EXPENSES,
    description: `Item ${seq}`,
    amount: 10,
    date: '2026-12-10',
    notes: null,
    paid: true,
    competenceMonth: null,
    isRefund: false,
    installmentNumber: null,
    totalInstallments: null,
    recurringTransactionId: null,
    sourceRef: null,
    isInvoicePayment: false,
    shares: [],
    plannedAmount: null,
    ...over,
  };
}

function input(transactions: MaxFinExportTransaction[], month = '2026-12'): MaxFinExportInput {
  return { month, accounts: ACCOUNTS, transactions, customCategories: [{ id: CUSTOM_ID, name: 'Pets' }] };
}

/** Export, then read the grid back the way the importer does. */
function roundTrip(transactions: MaxFinExportTransaction[], month = '2026-12') {
  const out = buildMaxFinGrid(input(transactions, month));
  const parsed = parseMaxFinGrid(out.rows, { sheetName: out.tabName });
  return { out, parsed };
}

const DEC = { year: 2026, month: 12 };

describe('maxfinTabName', () => {
  it('names the mirror tab after the month with the (Prumo) suffix', () => {
    const names = Array.from({ length: 12 }, (_, i) => maxfinTabName(`2026-${String(i + 1).padStart(2, '0')}`));
    expect(names).toEqual([
      'JAN (Prumo)', 'FEV (Prumo)', 'MAR (Prumo)', 'ABR (Prumo)', 'MAI (Prumo)', 'JUN (Prumo)',
      'JUL (Prumo)', 'AGO (Prumo)', 'SET (Prumo)', 'OUT (Prumo)', 'NOV (Prumo)', 'DEZ (Prumo)',
    ]);
  });

  it('refuses a month that is not YYYY-MM', () => {
    expect(() => maxfinTabName('2026-13')).toThrow();
    expect(() => maxfinTabName('dez')).toThrow();
  });
});

describe('buildMaxFinGrid: layout', () => {
  it('writes a header the importer finds, 10 columns wide, and the month in the title', () => {
    const { out, parsed } = roundTrip([]);
    expect(out.tabName).toBe('DEZ (Prumo)');
    expect(out.month).toBe('2026-12');
    expect(out.rows.length).toBeGreaterThan(0);
    for (const row of out.rows) expect(row).toHaveLength(10);
    const header = out.rows.find((row) => row[1] === 'Descrição');
    expect(header).toEqual(['', 'Descrição', 'Categoria', 'Entrada - Previsto', 'Recebido', 'À receber', 'Saída - Previsto', 'Realizado', 'Saldo', '']);
    expect(parsed.month).toEqual(DEC);
    expect(parsed.monthSource).toBe('title');
  });

  it('an empty month is a valid sheet with three Total rows and no data rows', () => {
    const { out, parsed } = roundTrip([]);
    expect(out.rows.filter((row) => row[1] === 'Total')).toHaveLength(3);
    expect(parsed.rows).toEqual([]);
    expect(parsed.warnings).toEqual([]);
  });

  it('writes money like the sheet shows it (R$ 1.300,00)', () => {
    const { out } = roundTrip([tx({ description: 'Aluguel', amount: 1300, recurringTransactionId: 'rec-1' })]);
    const row = out.rows.find((r) => r[1] === 'Aluguel');
    expect(row?.[6]).toBe('R$ 1.300,00');
    expect(row?.[7]).toBe('R$ 1.300,00');
  });
});

describe('buildMaxFinGrid: forecast (Previsto), paid (Realizado) and what is left (Saldo)', () => {
  const rowOf = (out: { rows: string[][] }, description: string) => out.rows.find((r) => r[1] === description)!;
  const totals = (out: { rows: string[][] }) => out.rows.filter((r) => r[1] === 'Total');

  it('a bill paid below its forecast (early discount, a cheaper water bill): Previsto, Realizado and the difference', () => {
    const { out } = roundTrip([tx({ description: 'Escola', amount: 175, plannedAmount: 200, recurringTransactionId: 'rec-1' })]);
    expect(rowOf(out, 'Escola').slice(6, 9)).toEqual(['R$ 200,00', 'R$ 175,00', 'R$ 25,00']);
  });

  it('a bill still open: Previsto is the forecast, nothing realized, all of it left', () => {
    const { out } = roundTrip([tx({ description: 'Energia', amount: 180, plannedAmount: 180, paid: false, recurringTransactionId: 'rec-2' })]);
    expect(rowOf(out, 'Energia').slice(6, 9)).toEqual(['R$ 180,00', '', 'R$ 180,00']);
  });

  it('a bill corrected before paying shows the corrected value as what is expected', () => {
    const { out } = roundTrip([tx({ description: 'Energia', amount: 171.42, plannedAmount: 180, paid: false, recurringTransactionId: 'rec-2' })]);
    expect(rowOf(out, 'Energia').slice(6, 9)).toEqual(['R$ 171,42', '', 'R$ 171,42']);
  });

  it('a row imported from the sheet keeps the forecast written in its note', () => {
    const { out } = roundTrip([
      tx({ description: 'Internet', amount: 110, notes: 'previsto R$ 120,00', sourceRef: 'maxfin:2026-12:bills:14' }),
    ]);
    expect(rowOf(out, 'Internet').slice(6, 9)).toEqual(['R$ 120,00', 'R$ 110,00', 'R$ 10,00']);
  });

  it('without a forecast the amount is both: nothing left once paid', () => {
    const { out } = roundTrip([tx({ description: 'Pix Padaria', amount: 35, accountId: WALLET })]);
    expect(rowOf(out, 'Pix Padaria').slice(6, 9)).toEqual(['R$ 35,00', 'R$ 35,00', 'R$ 0,00']);
  });

  it('a refund keeps its sign in every column', () => {
    const { out } = roundTrip([tx({ description: 'Estorno loja', type: 'INCOME', isRefund: true, amount: 20, accountId: WALLET })]);
    expect(rowOf(out, 'Estorno loja').slice(6, 9)).toEqual(['-R$ 20,00', '-R$ 20,00', 'R$ 0,00']);
  });

  it('the block Total sums the forecasts and the payments, and shows what is left', () => {
    const { out } = roundTrip([
      tx({ description: 'Escola', amount: 175, plannedAmount: 200, recurringTransactionId: 'rec-1' }),
      tx({ description: 'Energia', amount: 180, plannedAmount: 180, paid: false, recurringTransactionId: 'rec-2' }),
    ]);
    expect(totals(out)[0].slice(6, 9)).toEqual(['R$ 380,00', 'R$ 175,00', 'R$ 205,00']);
  });

  it('an income received above its forecast: Previsto, Recebido and nothing more to receive', () => {
    const { out } = roundTrip([
      tx({ type: 'INCOME', description: 'Vale', amount: 712.4, plannedAmount: 690, categoryName: CategoryName.SALARY }),
    ]);
    expect(rowOf(out, 'Vale').slice(3, 6)).toEqual(['R$ 690,00', 'R$ 712,40', '-R$ 22,40']);
  });

  it('an income received below its forecast (paid in part): what is still to receive', () => {
    const { out } = roundTrip([
      tx({ type: 'INCOME', description: 'Ajuda', amount: 200, plannedAmount: 300, categoryName: CategoryName.OTHER_INCOME }),
    ]);
    expect(rowOf(out, 'Ajuda').slice(3, 6)).toEqual(['R$ 300,00', 'R$ 200,00', 'R$ 100,00']);
  });

  it('an income received as forecast: nothing to receive, written as zero like the sheet', () => {
    const { out } = roundTrip([tx({ type: 'INCOME', description: 'Bico', amount: 50, categoryName: CategoryName.OTHER_INCOME })]);
    expect(rowOf(out, 'Bico').slice(3, 6)).toEqual(['R$ 50,00', 'R$ 50,00', 'R$ 0,00']);
  });

  it('an income still to receive: Previsto and À receber are the forecast', () => {
    const { out } = roundTrip([
      tx({ type: 'INCOME', description: 'Salário', amount: 3000, plannedAmount: 3000, paid: false, categoryName: CategoryName.SALARY }),
    ]);
    expect(rowOf(out, 'Salário').slice(3, 6)).toEqual(['R$ 3.000,00', '', 'R$ 3.000,00']);
  });

  const economy = (out: { rows: string[][] }) => out.rows.find((r) => r[3] === 'Economia Prevista')!;

  it('Economia Prevista is the sheet formula: income forecast minus expense forecast', () => {
    const { out } = roundTrip([
      tx({ type: 'INCOME', description: 'Bico', amount: 50, categoryName: CategoryName.OTHER_INCOME }),
      tx({ description: 'Energia', amount: 20, plannedAmount: 30, paid: false, recurringTransactionId: 'rec-2' }),
    ]);
    expect(economy(out)[6]).toBe('R$ 30,00');
  });

  it('the importer still reads the paid amount back when the forecast differs', () => {
    const { parsed } = roundTrip([tx({ description: 'Escola', amount: 175, plannedAmount: 200, recurringTransactionId: 'rec-1' })]);
    expect(parsed.rows[0]).toMatchObject({ description: 'Escola', amount: 175, paid: true });
  });
});

describe('buildMaxFinGrid: round trip through maxfin.parser', () => {
  it('income, bills, card and debit rows come back with type, amount, month, description, category and section', () => {
    const rows = [
      tx({ type: 'INCOME', description: 'Salário Empresa X', amount: 5200.5, categoryName: CategoryName.SALARY, date: '2026-12-05' }),
      tx({ description: 'Aluguel', amount: 1300, categoryName: CategoryName.HOUSING, recurringTransactionId: 'rec-1' }),
      tx({ description: 'Mercado', amount: 450.25, categoryName: CategoryName.FOOD, accountId: CARD, date: '2026-11-20' }),
      tx({ description: 'Pix Padaria', amount: 35, categoryName: CategoryName.FOOD, accountId: WALLET }),
    ];
    const { parsed } = roundTrip(rows);
    const by = (d: string) => parsed.rows.find((r) => r.description === d)!;

    expect(parsed.rows).toHaveLength(4);
    expect(by('Salário Empresa X')).toMatchObject({ section: 'income', type: 'INCOME', amount: 5200.5, paid: true });
    expect(by('Aluguel')).toMatchObject({ section: 'bills', type: 'EXPENSE', amount: 1300, paid: true });
    expect(by('Mercado')).toMatchObject({ section: 'credit', type: 'EXPENSE', amount: 450.25 });
    expect(by('Pix Padaria')).toMatchObject({ section: 'debit', type: 'EXPENSE', amount: 35 });
    for (const row of parsed.rows) expect(row.date).toEqual(new Date(2026, 11, 1));

    // category: the label reads back as the same system category through the importer's own suggestion
    const back = (key: string, type: 'INCOME' | 'EXPENSE') => suggestCategory(key, type, []);
    expect(back(by('Salário Empresa X').categoryKey, 'INCOME')).toMatchObject({ kind: 'system', categoryName: CategoryName.SALARY });
    expect(back(by('Aluguel').categoryKey, 'EXPENSE')).toMatchObject({ kind: 'system', categoryName: CategoryName.HOUSING });
    expect(by('Mercado').categoryKey).toBe(CATEGORY_NAME_DISPLAY[CategoryName.FOOD]);
  });

  it('section totals match the rows (the importer finds no inconsistency)', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Aluguel', amount: 1300, recurringTransactionId: 'rec-1' }),
      tx({ description: 'Internet', amount: 99.9, recurringTransactionId: 'rec-2', paid: false }),
      tx({ description: 'Mercado', amount: 450, accountId: CARD, date: '2026-11-20' }),
      tx({ type: 'INCOME', description: 'Salário', amount: 5000 }),
    ]);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.sections.find((s) => s.key === 'bills')).toMatchObject({ count: 2, sum: 1399.9, sheetTotalPlanned: 1399.9, sheetTotalRealized: 1300 });
    expect(parsed.sections.find((s) => s.key === 'credit')).toMatchObject({ count: 1, sum: 450, sheetTotalPlanned: 450, sheetTotalRealized: 450 });
  });

  it('paid comes back for income and bills; an unpaid row has only the planned value', () => {
    const { out, parsed } = roundTrip([
      tx({ type: 'INCOME', description: 'Freela', amount: 800, paid: false }),
      tx({ description: 'Academia', amount: 150, recurringTransactionId: 'rec-3', paid: false }),
      tx({ description: 'Água', amount: 80, recurringTransactionId: 'rec-4', paid: true }),
    ]);
    const by = (d: string) => parsed.rows.find((r) => r.description === d)!;
    expect(by('Freela')).toMatchObject({ paid: false, amount: 800, planned: 800, realized: null });
    expect(by('Academia')).toMatchObject({ paid: false, amount: 150, planned: 150, realized: null });
    expect(by('Água')).toMatchObject({ paid: true, amount: 80, realized: 80 });
    // "À receber" (F) carries the open income, like the user's sheet
    expect(out.rows.find((r) => r[1] === 'Freela')?.[5]).toBe('R$ 800,00');
  });

  it('keeps the row order of the app within a block: by date, then description', () => {
    const { parsed } = roundTrip([
      tx({ description: 'B', date: '2026-12-20' }),
      tx({ description: 'C', date: '2026-12-02' }),
      tx({ description: 'A', date: '2026-12-20' }),
    ]);
    expect(parsed.rows.map((r) => r.description)).toEqual(['C', 'A', 'B']);
  });

  it('a custom category is written by its name', () => {
    const { parsed } = roundTrip([tx({ description: 'Ração', categoryName: toCustomCategoryName(CUSTOM_ID) })]);
    expect(parsed.rows[0]?.categoryKey).toBe('Pets');
  });

  it('rows without a description are not lost', () => {
    const { parsed } = roundTrip([tx({ description: null, amount: 12 }), tx({ description: '   ', amount: 13 })]);
    expect(parsed.rows).toHaveLength(2);
  });

  it('a description that looks like a keyword stays a row (the export shields it with a trailing dot)', () => {
    const { parsed } = roundTrip([tx({ description: 'Total', amount: 9 }), tx({ description: 'Mês anterior', amount: 8 })]);
    expect(parsed.rows.map((r) => r.description).sort()).toEqual(['Mês anterior.', 'Total.']);
    expect(parsed.warnings).toEqual([]);
  });
});

describe('buildMaxFinGrid: reference month (competenceMonth)', () => {
  it('a bank row dated in November but referenced to December is in the December tab', () => {
    const { parsed } = roundTrip([tx({ description: 'Vale-refeição', type: 'INCOME', date: '2026-11-25', competenceMonth: '2026-12', amount: 600 })]);
    expect(parsed.rows.map((r) => r.description)).toEqual(['Vale-refeição']);
  });

  it('a bank row dated in December but referenced to January is not in the December tab', () => {
    const { parsed } = roundTrip([tx({ description: 'Adiantado', date: '2026-12-28', competenceMonth: '2027-01' })]);
    expect(parsed.rows).toEqual([]);
  });

  it('a row of another month with no reference is left out', () => {
    const { parsed } = roundTrip([tx({ description: 'Novembro', date: '2026-11-30' }), tx({ description: 'Janeiro', date: '2027-01-01' })]);
    expect(parsed.rows).toEqual([]);
  });

  it('the same row appears only in the month it is referenced to', () => {
    const row = tx({ description: 'Vale-refeição', type: 'INCOME', date: '2026-11-25', competenceMonth: '2026-12', amount: 600 });
    expect(roundTrip([row], '2026-11').parsed.rows).toEqual([]);
    expect(roundTrip([row], '2026-12').parsed.rows).toHaveLength(1);
  });
});

describe('buildMaxFinGrid: credit card', () => {
  it('a purchase belongs to the invoice of its window, not to the calendar month (closing day 2)', () => {
    const rows = [
      tx({ description: 'Dentro, 2 de nov', accountId: CARD, date: '2026-11-02' }),
      tx({ description: 'Dentro, 1 de dez', accountId: CARD, date: '2026-12-01' }),
      tx({ description: 'Fora, 1 de nov', accountId: CARD, date: '2026-11-01' }),
      tx({ description: 'Fora, 2 de dez', accountId: CARD, date: '2026-12-02' }),
    ];
    const { parsed } = roundTrip(rows);
    expect(parsed.rows.map((r) => r.description).sort()).toEqual(['Dentro, 1 de dez', 'Dentro, 2 de nov']);
    expect(parsed.rows.every((r) => r.section === 'credit')).toBe(true);
  });

  it('a card with only a due day uses the closing day derived from it', () => {
    const accounts = [{ id: CARD, type: 'CREDIT', closingDay: null, dueDay: 9 }];
    const out = buildMaxFinGrid({
      month: '2026-12',
      accounts,
      customCategories: [],
      transactions: [tx({ accountId: CARD, date: '2026-11-02', description: 'X' }), tx({ accountId: CARD, date: '2026-12-02', description: 'Y' })],
    });
    expect(parseMaxFinGrid(out.rows).rows.map((r) => r.description)).toEqual(['X']);
  });

  it('an installment keeps N/M in the description and a stored N/M is not written twice', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Loja A', accountId: CARD, amount: 90, date: '2026-11-15', installmentNumber: 3, totalInstallments: 10 }),
      tx({ description: 'Curso B 5/12', accountId: CARD, amount: 40, date: '2026-11-16', installmentNumber: 5, totalInstallments: 12 }),
    ]);
    const a = parsed.rows.find((r) => r.description === 'Loja A 3/10')!;
    expect(a.installment).toMatchObject({ number: 3, total: 10, prepaid: 0, baseDescription: 'Loja A', futureCount: 7 });
    const b = parsed.rows.find((r) => r.description === 'Curso B 5/12')!;
    expect(b.installment).toMatchObject({ number: 5, total: 12, prepaid: 0, baseDescription: 'Curso B' });
  });

  it('an anticipation (+K) is kept: the description carries it and the importer reads K', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Curso B 5/12 +7', accountId: CARD, amount: 640, date: '2026-11-15', installmentNumber: 5, totalInstallments: 12, notes: 'antecipou 7 parcelas (6..12)' }),
      // stored without the +K in the text, only with the generated note of the import
      tx({ description: 'Remédios 1/4', accountId: CARD, amount: 200, date: '2026-11-16', installmentNumber: 1, totalInstallments: 4, notes: 'antecipou 1 parcela (2)' }),
    ]);
    const a = parsed.rows.find((r) => r.description.startsWith('Curso B'))!;
    expect(a.installment).toMatchObject({ number: 5, total: 12, prepaid: 7, futureCount: 0 });
    expect(a.amount).toBe(640);
    const b = parsed.rows.find((r) => r.description.startsWith('Remédios'))!;
    expect(b.installment).toMatchObject({ number: 1, total: 4, prepaid: 1 });
  });

  it('an invoice payment is not a row: the card purchases are already there', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Pagamento de fatura', amount: 900, isInvoicePayment: true }),
      tx({ description: 'Mercado', amount: 450, accountId: CARD, date: '2026-11-20' }),
    ]);
    expect(parsed.rows.map((r) => r.description)).toEqual(['Mercado']);
  });
});

describe('buildMaxFinGrid: refunds and negatives', () => {
  it('a refund on the card is a negative value in the card block and reads back as a credit', () => {
    const { out, parsed } = roundTrip([
      tx({ type: 'INCOME', isRefund: true, description: 'Estorno Loja A', amount: 156, accountId: CARD, date: '2026-11-20', categoryName: CategoryName.ONLINE_SHOPPING }),
      tx({ description: 'Mercado', amount: 456, accountId: CARD, date: '2026-11-21' }),
    ]);
    const refund = out.rows.find((r) => r[1] === 'Estorno Loja A')!;
    expect(refund[6]).toBe('-R$ 156,00');
    expect(refund[7]).toBe('-R$ 156,00');
    expect(parsed.rows.find((r) => r.description === 'Estorno Loja A')).toMatchObject({ section: 'credit', type: 'INCOME', amount: 156 });
    // the Total of the block is net, as in the sheet
    expect(parsed.sections.find((s) => s.key === 'credit')).toMatchObject({ sum: 300, sheetTotalPlanned: 300 });
    expect(parsed.warnings).toEqual([]);
  });

  it('a refund in a bank account is a negative expense', () => {
    const { parsed } = roundTrip([tx({ type: 'INCOME', isRefund: true, description: 'Estorno Pix', amount: 20, accountId: WALLET })]);
    expect(parsed.rows[0]).toMatchObject({ section: 'debit', type: 'INCOME', amount: 20 });
  });

  it('a credit that is not a refund on the card (discount, received payment) is also negative in the card block', () => {
    const { parsed } = roundTrip([tx({ type: 'INCOME', isRefund: false, description: 'Desconto Antecipação', amount: 28.03, accountId: CARD, date: '2026-11-20' })]);
    expect(parsed.rows[0]).toMatchObject({ section: 'credit', type: 'INCOME', amount: 28.03 });
  });

  it('transfers and allocations are not in the sheet', () => {
    const { parsed } = roundTrip([tx({ type: 'TRANSFER', description: 'Entre contas' }), tx({ type: 'ALLOCATION', description: 'Reserva' }), tx({ description: 'Café' })]);
    expect(parsed.rows.map((r) => r.description)).toEqual(['Café']);
  });
});

describe('buildMaxFinGrid: sections of imported rows, notes and shares', () => {
  it('a row imported from the sheet goes back to the block it came from', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Conta de luz', sourceRef: 'maxfin:2026-12:bills:12' }),
      tx({ description: 'Pix manual' }),
      tx({ description: 'Seguro', sourceRef: 'maxfin:2026-12:debit:30', recurringTransactionId: 'rec-9' }),
    ]);
    const by = (d: string) => parsed.rows.find((r) => r.description === d)!;
    expect(by('Conta de luz').section).toBe('bills');
    expect(by('Pix manual').section).toBe('debit');
    expect(by('Seguro').section).toBe('debit');
  });

  it('an imported reference that contradicts the account is ignored (a card row is always in the card block)', () => {
    const { parsed } = roundTrip([tx({ description: 'Estranho', accountId: CARD, date: '2026-11-20', sourceRef: 'maxfin:2026-12:bills:1' })]);
    expect(parsed.rows[0]?.section).toBe('credit');
  });

  it('the note column keeps the user text and drops the notes the import generated', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Jantar', notes: '*Dividir com Fulana · previsto R$ 150,00' }),
      tx({ description: 'Estorno', type: 'INCOME', isRefund: true, accountId: WALLET, notes: 'valor negativo na planilha: lançado como crédito' }),
    ]);
    const jantar = parsed.rows.find((r) => r.description === 'Jantar')!;
    expect(jantar.rawNote).toBe('*Dividir com Fulana');
    expect(jantar.shareHint).toEqual({ kind: 'split', person: 'Fulana', percent: 50 });
    expect(parsed.rows.find((r) => r.description === 'Estorno')?.rawNote).toBeNull();
  });

  it('a share of the app becomes the same hint the sheet uses', () => {
    const { parsed } = roundTrip([
      tx({ description: 'Metade', amount: 100, shares: [{ personName: 'Fulana', amount: 50, direction: 'THEY_OWE_ME' }] }),
      tx({ description: 'Tudo', amount: 80, shares: [{ personName: 'Fulana', amount: 80, direction: 'THEY_OWE_ME' }] }),
      tx({ description: 'Devo', amount: 30, shares: [{ personName: 'Fulana', amount: 30, direction: 'I_OWE_THEM' }] }),
    ]);
    const hint = (d: string) => parsed.rows.find((r) => r.description === d)?.shareHint;
    expect(hint('Metade')).toEqual({ kind: 'split', person: 'Fulana', percent: 50 });
    expect(hint('Tudo')).toEqual({ kind: 'owed_to_me', person: 'Fulana', percent: 100 });
    expect(hint('Devo')).toEqual({ kind: 'owed_by_me', person: 'Fulana' });
  });

  describe('expense paid by another person (P44 L5)', () => {
    const paidBy = (over: Partial<MaxFinExportTransaction>) =>
      tx({ accountId: null, paidByPersonName: 'Pessoa Teste', shares: [{ personName: 'Pessoa Teste', amount: 40, direction: 'I_OWE_THEM' }], amount: 40, ...over });

    it('stays in the sheet, in the debit block, with "Pagar a X" in the note column, instead of vanishing', () => {
      const { out, parsed } = roundTrip([paidBy({ description: 'Água Teste' }), tx({ description: 'Mercado Teste', amount: 10 })]);
      const water = parsed.rows.find((r) => r.description === 'Água Teste');
      expect(water).toMatchObject({ section: 'debit', amount: 40, shareHint: { kind: 'owed_by_me', person: 'Pessoa Teste' } });
      // the total of the block counts both rows: the sheet shows the user's own part, as the app does
      const totalRow = out.rows.find((r) => r[1] === 'Total' && r[0] === '' && r[7] === 'R$ 50,00');
      expect(totalRow).toBeDefined();
    });

    it('a recurring one goes to the fixed bills like any bill', () => {
      const { parsed } = roundTrip([paidBy({ description: 'Luz Teste', recurringTransactionId: 'rec-1' })]);
      expect(parsed.rows.find((r) => r.description === 'Luz Teste')?.section).toBe('bills');
    });

    it('an open one (no share yet) already carries who pays; it is forecast, not realized', () => {
      const { parsed } = roundTrip([paidBy({ description: 'Internet Teste', paid: false, shares: [] })]);
      const row = parsed.rows.find((r) => r.description === 'Internet Teste');
      expect(row).toMatchObject({ shareHint: { kind: 'owed_by_me', person: 'Pessoa Teste' } });
      expect(row?.realized).toBeNull();
    });

    it('the note the user wrote wins, and a row with no account and no payer is still left out', () => {
      const { parsed } = roundTrip([paidBy({ description: 'Gás Teste', notes: 'vence dia 10' }), tx({ description: 'Sem conta', accountId: null })]);
      expect(parsed.rows.find((r) => r.description === 'Gás Teste')?.rawNote).toBe('vence dia 10');
      expect(parsed.rows.find((r) => r.description === 'Sem conta')).toBeUndefined();
    });
  });
});
