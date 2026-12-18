import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountType } from '../../shared/enums/index.js';
import { buildXlsx, type FixtureSheet, type FixtureValue } from '../../shared/xlsx/__fixtures__/build-xlsx.js';
import type { MaxFinAccountsInput, MaxFinConfirmRow, MaxFinRealignDecision } from './maxfin-import.types.js';
import type { MaxFinSectionKey } from './parsers/maxfin.types.js';

// The service talks to prisma and to the write functions; the reader, the parser and the checks run for real.
const db = vi.hoisted(() => ({
  accountFindMany: vi.fn(),
  categoryFindMany: vi.fn(),
  transactionFindMany: vi.fn(),
  transactionFindFirst: vi.fn(),
  externalRefFindMany: vi.fn(),
}));

vi.mock('../../shared/db/prisma.js', () => ({
  prisma: {
    account: { findMany: db.accountFindMany },
    category: { findMany: db.categoryFindMany },
    transaction: { findMany: db.transactionFindMany, findFirst: db.transactionFindFirst },
    transactionExternalRef: { findMany: db.externalRefFindMany },
  },
}));
vi.mock('./transactions.service.js', () => ({
  createTransaction: vi.fn(),
  deleteTransaction: vi.fn(),
  payCreditCardInvoice: vi.fn(),
}));
vi.mock('../categories/categories.service.js', () => ({ createCategory: vi.fn() }));
vi.mock('./maxfin-recurring.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./maxfin-recurring.js')>()),
  loadRecurringMatcher: async () => ({ take: () => undefined }),
}));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(async () => ({})),
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'user-teste' })),
}));

const {
  buildCategoryResolver,
  buildMaxFinPreview,
  buildMaxFinWorkbookPreview,
  resolveMaxFinAccounts,
  sanitizeInstallment,
  validateConfirmRows,
} = await import('./maxfin-import.service.js');
const { applyRealignments } = await import('./maxfin-realign.service.js');
const { maxfinImportRoutes } = await import('./maxfin-import.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');

/**
 * P49 ticket 18: every refusal of the MaxFin importer (the monthly tab as .csv, the whole workbook as .xlsx, the
 * confirm and the realignment of shifted rows) carries its own code, with the same English sentence and status as
 * before. Invented workbooks, accounts and names only.
 */

const HH = 'casa-teste';
const ACCOUNTS: MaxFinAccountsInput = {
  income: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  bills: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  credit: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  debit: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
};
const TODAY = new Date(2026, 9, 3);
const MARCH = { year: 2026, month: 3 };

function accountRows(householdOf: (key: MaxFinSectionKey) => string = () => HH) {
  return (Object.keys(ACCOUNTS) as MaxFinSectionKey[]).map((key) => ({
    id: ACCOUNTS[key],
    name: `Conta ${key}`,
    type: key === 'credit' ? AccountType.CREDIT : AccountType.CHECKING,
    householdId: householdOf(key),
    dueDay: key === 'credit' ? 9 : null,
    closingDay: key === 'credit' ? 2 : null,
  }));
}

/** AppError resets its prototype: the refusal is recognised by its status, code, sentence and params. */
function refusal(code: string, message: string | RegExp, params?: Record<string, unknown>, status = 400) {
  return expect.objectContaining({
    statusCode: status,
    code,
    message: typeof message === 'string' ? message : expect.stringMatching(message),
    ...(params === undefined ? {} : { params }),
  });
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error,
  );
}

const HEADER: FixtureValue[] = ['', 'Descrição', 'Categoria', 'Entrada - Previsto ', 'Recebido ', 'À receber', 'Saída - Previsto', 'Realizado ', 'Saldo'];

/** A month tab with `count` debit rows of invented purchases. */
function monthTab(name: string, month: string, count: number): FixtureSheet {
  const rows: FixtureValue[][] = [[`Finanças Teste\nMês de ${month} de 2026`], [], HEADER];
  rows.push(['', 'Total'], ['', 'Total']);
  for (let index = 0; index < count; index++) rows.push(['', `Loja Teste ${index}`, 'Compras', null, null, null, 10, 10]);
  rows.push(['', 'Total']);
  return { name, rows };
}

function row(overrides: Partial<MaxFinConfirmRow> = {}): MaxFinConfirmRow {
  return {
    sourceRef: 'maxfin:2026-03:debit:5',
    section: 'debit',
    type: 'EXPENSE',
    description: 'Loja Teste',
    categoryKey: 'Compras',
    amount: 10,
    paid: true,
    date: '2026-03-05',
    notes: null,
    installment: null,
    ...overrides,
  };
}

const ref = (line: number, month = '2026-03', section: MaxFinSectionKey = 'credit') => `maxfin:${month}:${section}:${line}`;

/** One move of a decision, as the preview echoes it (not verified against the sheet). */
const move = (transactionId: string, from: string, to: string) => ({ transactionId, from, to, sheetLine: 0, verified: false, sheet: null });

function decision(overrides: Partial<MaxFinRealignDecision> = {}): MaxFinRealignDecision {
  return {
    id: 'realign-teste',
    apply: true,
    section: 'credit',
    shift: 1,
    moves: [move('tx-1', ref(4), ref(5))],
    ...overrides,
  };
}

const realign = (decisions: MaxFinRealignDecision[]) =>
  rejected(applyRealignments({ householdId: HH, monthKey: '2026-03', accountIds: ACCOUNTS, decisions }));

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  db.accountFindMany.mockResolvedValue(accountRows());
  db.categoryFindMany.mockResolvedValue([]);
  db.transactionFindMany.mockResolvedValue([]);
  db.transactionFindFirst.mockResolvedValue(null);
  db.externalRefFindMany.mockResolvedValue([]);
});

describe('P49 18: the destination accounts', () => {
  it('an account gone or inactive: ACCOUNT_DESTINATION_UNAVAILABLE (ticket 10)', async () => {
    db.accountFindMany.mockResolvedValue(accountRows().slice(1));

    expect(await rejected(resolveMaxFinAccounts(ACCOUNTS))).toEqual(
      refusal('ACCOUNT_DESTINATION_UNAVAILABLE', 'One or more destination accounts were not found or are inactive'),
    );
  });

  it('accounts of two households: MAXFIN_ACCOUNTS_MIXED_HOUSEHOLDS', async () => {
    db.accountFindMany.mockResolvedValue(accountRows((key) => (key === 'debit' ? 'outra-casa' : HH)));

    expect(await rejected(resolveMaxFinAccounts(ACCOUNTS))).toEqual(
      refusal('MAXFIN_ACCOUNTS_MIXED_HOUSEHOLDS', 'All destination accounts must belong to the same household'),
    );
  });
});

describe('P49 18: the confirm checks the echo of the preview', () => {
  it('no row: MAXFIN_NOTHING_TO_IMPORT', () => {
    expect(thrown(() => validateConfirmRows([], MARCH))).toEqual(refusal('MAXFIN_NOTHING_TO_IMPORT', 'No rows to import'));
  });

  it('a row that no longer fits the preview: MAXFIN_PREVIEW_STALE, the sentence as before', () => {
    const cases: Array<[MaxFinConfirmRow[], string]> = [
      [[row({ sourceRef: 'maxfin:2026-04:debit:5' })], 'Row maxfin:2026-04:debit:5 does not belong to month 2026-03'],
      [[row({ section: 'credit' })], 'Row maxfin:2026-03:debit:5 does not match its block credit'],
      [[row(), row()], 'Duplicate sourceRef in rows: maxfin:2026-03:debit:5'],
      [[row({ date: '2026-04-01' })], 'Row maxfin:2026-03:debit:5: date 2026-04-01 is outside 2026-03'],
    ];
    for (const [rows, message] of cases) {
      expect(thrown(() => validateConfirmRows(rows, MARCH))).toEqual(refusal('MAXFIN_PREVIEW_STALE', message));
    }
    expect(thrown(() => validateConfirmRows([row({ date: '2026-03-32' })], MARCH))).toEqual(
      refusal('MAXFIN_PREVIEW_STALE', /date/i),
    );
    const installment = { number: 11, total: 10, prepaid: 0, baseDescription: 'Loja Teste', installmentId: 'maxfin:loja-teste:10', futureCount: 0 };
    expect(thrown(() => sanitizeInstallment(installment, 'maxfin:2026-03:credit:7'))).toEqual(
      refusal('MAXFIN_PREVIEW_STALE', 'Row maxfin:2026-03:credit:7: invalid installment 11/10 +0'),
    );
  });

  it('a category of the map that does not fit: MAXFIN_CATEGORY_INVALID with params.type', async () => {
    expect(
      await rejected(buildCategoryResolver(HH, [{ key: 'Chave Teste', type: 'EXPENSE', target: { kind: 'system', categoryName: 'NAO_EXISTE' } }])),
    ).toEqual(refusal('MAXFIN_CATEGORY_INVALID', 'Category "NAO_EXISTE" is not a EXPENSE system category', { type: 'EXPENSE' }));
    expect(
      await rejected(buildCategoryResolver(HH, [{ key: 'Chave Teste', type: 'INCOME', target: { kind: 'custom', categoryId: 'cat-teste' } }])),
    ).toEqual(refusal('MAXFIN_CATEGORY_INVALID', 'Custom category cat-teste not found for type INCOME', { type: 'INCOME' }));
  });

  it('a new category without a name: MAXFIN_CATEGORY_NAME_EMPTY with params.key', async () => {
    expect(
      await rejected(buildCategoryResolver(HH, [{ key: 'Chave Teste', type: 'EXPENSE', target: { kind: 'create', name: '   ' } }])),
    ).toEqual(refusal('MAXFIN_CATEGORY_NAME_EMPTY', 'Empty name for new category (key "Chave Teste")', { key: 'Chave Teste' }));
  });
});

describe('P49 18: the realignment of shifted rows', () => {
  it('more decisions than allowed: MAXFIN_REALIGN_TOO_MANY with params.max', async () => {
    const many = Array.from({ length: 51 }, (_, index) => decision({ id: `realign-${index}` }));

    expect(await realign(many)).toEqual(refusal('MAXFIN_REALIGN_TOO_MANY', 'Too many realignment decisions (max 50)', { max: 50 }));
  });

  it('a decision that no longer fits the preview: MAXFIN_PREVIEW_STALE, the sentence as before', async () => {
    const cases: Array<[MaxFinRealignDecision[], string]> = [
      [[decision(), decision()], 'Duplicate realignment realign-teste'],
      [[decision({ shift: 0 })], 'Realignment realign-teste: invalid shift 0'],
      [[decision({ moves: [] })], 'Realignment realign-teste: invalid number of moves'],
      [
        [decision({ moves: [move('tx-1', ref(4, '2026-09'), ref(5))] })],
        'Realignment realign-teste: reference maxfin:2026-09:credit:4 is not a credit row of 2026-03',
      ],
      [
        [decision({ moves: [move('tx-1', ref(4), ref(6))] })],
        'Realignment realign-teste: maxfin:2026-03:credit:4 -> maxfin:2026-03:credit:6 is not a shift of 1',
      ],
      [
        [decision({ moves: [move('tx-1', ref(4), ref(5)), move('tx-1', ref(7), ref(8))] })],
        'Realignment realign-teste: repeated move',
      ],
      [[decision({ removed: [{ transactionId: 'tx-1', from: ref(9), to: ref(10) }] })], 'Realignment realign-teste: repeated move'],
    ];
    for (const [decisions, message] of cases) expect(await realign(decisions)).toEqual(refusal('MAXFIN_PREVIEW_STALE', message));
  });
});

describe('P49 18: the preview of a tab (.csv) and of the workbook (.xlsx)', () => {
  const resolvedAccounts = async () => resolveMaxFinAccounts(ACCOUNTS);

  it('a tab without a readable row: IMPORT_FILE_EMPTY (ticket 17)', async () => {
    const outcome = await rejected(
      buildMaxFinPreview({ filename: 'teste.csv', buffer: Buffer.from('a,b\n'), accounts: ACCOUNTS, resolved: await resolvedAccounts() }),
    );

    expect(outcome).toEqual(refusal('IMPORT_FILE_EMPTY', /^No readable rows found in the sheet/));
  });

  it('a workbook without a month tab: MAXFIN_NO_MONTH_TAB with the first tab in params.sheet', async () => {
    const sheets: FixtureSheet[] = [{ name: 'Resumo Teste', rows: [['Resumo'], ['Saldo', 1]] }, { name: 'Notas Teste', rows: [['x']] }];
    const outcome = await rejected(
      buildMaxFinWorkbookPreview({ filename: 'teste.xlsx', buffer: buildXlsx({ sheets }), accounts: ACCOUNTS, resolved: await resolvedAccounts(), today: TODAY }),
    );

    expect(outcome).toEqual(
      refusal(
        'MAXFIN_NO_MONTH_TAB',
        'No month tab found in the workbook (Resumo Teste: sem cabeçalho "Descrição"; Notas Teste: sem cabeçalho "Descrição").',
        { sheet: 'Resumo Teste' },
      ),
    );
  });

  it('a month asked for that is not a tab of the workbook: MAXFIN_MONTH_NOT_IN_WORKBOOK with params.months', async () => {
    const outcome = await rejected(
      buildMaxFinWorkbookPreview({
        filename: 'teste.xlsx',
        buffer: buildXlsx({ sheets: [monthTab('JAN', 'janeiro', 2)] }),
        accounts: ACCOUNTS,
        resolved: await resolvedAccounts(),
        options: { months: ['2026-01', '2026-05'] },
        today: TODAY,
      }),
    );

    expect(outcome).toEqual(
      refusal('MAXFIN_MONTH_NOT_IN_WORKBOOK', 'Not a month tab of this workbook: 2026-05 (available: 2026-01).', { months: '2026-05' }),
    );
  });

  it('months that hold more rows than one preview returns: MAXFIN_TOO_MANY_ROWS with params.count and params.max', async () => {
    const outcome = await rejected(
      buildMaxFinWorkbookPreview({
        filename: 'teste.xlsx',
        buffer: buildXlsx({
          sheets: [monthTab('JAN', 'janeiro', 1_600), monthTab('FEV', 'fevereiro', 1_500), monthTab('MAR', 'março', 1_500), monthTab('ABR', 'abril', 1_500)],
        }),
        accounts: ACCOUNTS,
        resolved: await resolvedAccounts(),
        options: { months: ['2026-01', '2026-02', '2026-03', '2026-04'] },
        today: TODAY,
      }),
    );

    expect(outcome).toEqual(
      refusal(
        'MAXFIN_TOO_MANY_ROWS',
        'The selected months hold 6,100 rows, more than one preview returns (6,000); select fewer months.',
        { count: 6_100, max: 6_000 },
      ),
    );
  });
});

describe('P49 18: through the routes (the error schema keeps code and params)', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024 } });
    app.setErrorHandler(errorHandler);
    await app.register(maxfinImportRoutes, { prefix: '/transactions' });
    await app.ready();
  });
  afterAll(() => app.close());

  function multipartBody(fields: Record<string, string>, file?: { name: string; content: Buffer }) {
    const boundary = `----vitest${Math.random().toString(16).slice(2)}`;
    const chunks: Buffer[] = [];
    for (const [name, value] of Object.entries(fields)) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    if (file) {
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        file.content,
        Buffer.from('\r\n'),
      );
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  }
  const post = (url: string, fields: Record<string, string>, file?: { name: string; content: Buffer }) =>
    app.inject({ method: 'POST', url: `/transactions/import/maxfin/${url}`, ...multipartBody(fields, file) });
  const body = (code: string, message: string, params?: Record<string, unknown>) => ({
    success: false,
    error: { code, message, ...(params ? { params } : {}) },
  });
  const accounts = { accounts: JSON.stringify(ACCOUNTS) };

  it('no file: IMPORT_FILE_MISSING (ticket 17), on both previews', async () => {
    const csv = await post('preview', accounts);
    expect([csv.statusCode, csv.json()]).toEqual([400, body('IMPORT_FILE_MISSING', 'A .csv file is required in the "file" field.')]);
    const xlsx = await post('workbook/preview', accounts);
    expect([xlsx.statusCode, xlsx.json()]).toEqual([400, body('IMPORT_FILE_MISSING', 'An .xlsx file is required in the "file" field.')]);
  });

  it('a file of the other kind: MAXFIN_FILE_NOT_CSV on the tab route, XLSX_NOT_A_WORKBOOK on the workbook route', async () => {
    const csv = await post('preview', accounts, { name: 'teste.xlsx', content: Buffer.from('x') });
    expect([csv.statusCode, csv.json()]).toEqual([
      400,
      body('MAXFIN_FILE_NOT_CSV', 'Only .csv files are accepted here; send .xlsx workbooks to POST /transactions/import/maxfin/workbook/preview.'),
    ]);
    const xlsx = await post('workbook/preview', accounts, { name: 'teste.csv', content: Buffer.from('a,b\n') });
    expect([xlsx.statusCode, xlsx.json()]).toEqual([
      400,
      body('XLSX_NOT_A_WORKBOOK', 'Only .xlsx workbooks are accepted here; send a tab exported as .csv to POST /transactions/import/maxfin/preview.'),
    ]);
  });

  it('a field that is not JSON: REQUEST_INCOMPLETE (ticket 09)', async () => {
    const res = await post('preview', { accounts: '{nao-json' }, { name: 'teste.csv', content: Buffer.from('a,b\n') });
    expect([res.statusCode, res.json()]).toEqual([400, body('REQUEST_INCOMPLETE', 'Field "accounts" must be a JSON string.')]);
  });

  it('an .xlsx that is not a workbook: 400 XLSX_NOT_A_WORKBOOK (was BAD_REQUEST)', async () => {
    const res = await post('workbook/preview', accounts, { name: 'teste.xlsx', content: Buffer.from('a;b\n1;2\n') });
    expect([res.statusCode, res.json()]).toEqual([400, body('XLSX_NOT_A_WORKBOOK', 'The file is not an .xlsx workbook (expected a zip archive).')]);
  });

  it('a workbook whose tab is not a month: 400 MAXFIN_NO_MONTH_TAB, params.sheet in the answer', async () => {
    const content = buildXlsx({ sheets: [{ name: 'Aba Inventada', rows: [['x']] }] });
    const res = await post('workbook/preview', accounts, { name: 'teste.xlsx', content });
    expect([res.statusCode, res.json()]).toEqual([
      400,
      body('MAXFIN_NO_MONTH_TAB', 'No month tab found in the workbook (Aba Inventada: sem cabeçalho "Descrição").', { sheet: 'Aba Inventada' }),
    ]);
  });

  it('a cell with too much text: 400 XLSX_CELL_TOO_LONG, the sheet and the cell in params', async () => {
    const content = buildXlsx({ sheets: [{ name: 'Aba Inventada', rows: [['', 'y'.repeat(50_001)]] }] });
    const res = await post('workbook/preview', accounts, { name: 'teste.xlsx', content });
    expect([res.statusCode, res.json()]).toEqual([
      400,
      body('XLSX_CELL_TOO_LONG', 'Cell B1 of sheet "Aba Inventada" has more than 50,000 characters.', {
        sheet: 'Aba Inventada',
        cell: 'B1',
        max: 50_000,
      }),
    ]);
  });
});
