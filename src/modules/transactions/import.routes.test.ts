import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CodedError, ForbiddenError } from '../../shared/errors/app-error.js';
import { errorHandler } from '../../shared/errors/error-handler.js';
import { requireEditor } from '../../shared/middleware/authorization.middleware.js';
import { getAccount } from '../accounts/accounts.service.js';
import { buildImportPreview, confirmImport } from './import.service.js';
import { importRoutes } from './import.routes.js';

vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-1', email: 'user@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'user-1' })),
}));
vi.mock('../accounts/accounts.service.js', () => ({ getAccount: vi.fn() }));
// The parser runs for real; only the database-bound steps are replaced.
vi.mock('./import.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./import.service.js')>()),
  buildImportPreview: vi.fn(),
  confirmImport: vi.fn(),
}));

const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';

const OFX = `OFXHEADER:100
DATA:OFXSGML
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-10.00<FITID>b1<MEMO>Corner bakery
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
`;
const CSV = 'date,description,amount\n2026-11-05,Corner bakery,-10.00\n';

const mockedGetAccount = vi.mocked(getAccount);
const mockedRequireEditor = vi.mocked(requireEditor);
const mockedPreview = vi.mocked(buildImportPreview);
const mockedConfirm = vi.mocked(confirmImport);

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024 } });
  app.setErrorHandler(errorHandler);
  await app.register(importRoutes, { prefix: '/transactions' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockedGetAccount.mockResolvedValue({ id: ACCOUNT_ID, householdId: 'household-1' } as never);
  mockedRequireEditor.mockResolvedValue({} as never);
  mockedPreview.mockResolvedValue({
    rows: [],
    total: 0,
    duplicateCount: 0,
    newCount: 0,
    repeatedInFileCount: 0,
    fileBalance: null,
    skipped: [],
    skippedCount: 0,
  });
  mockedConfirm.mockResolvedValue({ imported: 1, skipped: 0, ids: ['tx-1'], balanceCheck: null });
});

function upload(filename: string | null, content: string, accountId: string = ACCOUNT_ID, extra: Record<string, string> = {}) {
  const boundary = '----vitestboundary';
  const file =
    filename === null
      ? ''
      : `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n`;
  const payload = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="accountId"\r\n\r\n${accountId}\r\n${Object.entries(extra).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')}${file}--${boundary}--\r\n`,
  );
  return app.inject({
    method: 'POST',
    url: '/transactions/import/preview',
    payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
}

describe('POST /transactions/import/preview', () => {
  it('parses an OFX upload and returns the preview', async () => {
    const res = await upload('extrato.ofx', OFX);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: true, data: { total: 0 } });
    expect(mockedPreview).toHaveBeenCalledWith(
      ACCOUNT_ID,
      'household-1',
      expect.objectContaining({
        rows: [expect.objectContaining({ description: 'Corner bakery', amount: 10, type: 'EXPENSE' })],
      }),
    );
  });

  it('accepts a CSV upload', async () => {
    const res = await upload('extrato.csv', CSV);

    expect(res.statusCode).toBe(200);
    expect(mockedPreview).toHaveBeenCalledTimes(1);
  });

  it('sends the lines it could not read, each with its reason', async () => {
    mockedPreview.mockResolvedValue({
      rows: [],
      total: 0,
      duplicateCount: 0,
      newCount: 0, repeatedInFileCount: 0, fileBalance: null,
      skipped: [{ line: 3, reason: 'invalid-date' }, { line: 4, reason: 'ambiguous-amount' }],
      skippedCount: 2,
    });

    const res = await upload('extrato.csv', 'data;descricao;valor\n32/13/2026;A;1,00\n');

    expect(res.json().data).toMatchObject({
      skippedCount: 2,
      skipped: [{ line: 3, reason: 'invalid-date' }, { line: 4, reason: 'ambiguous-amount' }],
    });
  });

  it('rejects an unsupported extension with 400 before touching the database', async () => {
    const res = await upload('extrato.pdf', 'x');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'IMPORT_FILE_TYPE_UNSUPPORTED' } });
    expect(mockedPreview).not.toHaveBeenCalled();
  });

  it('rejects a request without a file', async () => {
    const res = await upload(null, '');

    expect(res.statusCode).toBe(400);
    expect(mockedPreview).not.toHaveBeenCalled();
  });

  it('rejects an accountId that is not a uuid', async () => {
    const res = await upload('extrato.ofx', OFX, 'not-a-uuid');

    expect(res.statusCode).toBe(400);
    expect(mockedGetAccount).not.toHaveBeenCalled();
  });

  it('requires editor access on the account household before parsing', async () => {
    mockedRequireEditor.mockRejectedValue(new ForbiddenError('not your household'));

    const res = await upload('extrato.ofx', OFX);

    expect(res.statusCode).toBe(403);
    expect(mockedPreview).not.toHaveBeenCalled();
  });

  it('authorises against the household that owns the account', async () => {
    await upload('extrato.ofx', OFX);

    expect(mockedRequireEditor).toHaveBeenCalledWith(expect.anything(), 'household-1');
  });

  it('answers 413, not 500, for a file over 5 MB', async () => {
    const res = await upload('big.csv', `data;descricao;valor${String.fromCharCode(10)}${'x'.repeat(5 * 1024 * 1024 + 10)}`);

    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'PAYLOAD_TOO_LARGE' } });
  });

  it('an unknown CSV header is not an error: the preview asks for the column mapping ("Valor;Histórico;Dia")', async () => {
    const res = await upload('x.csv', ['Valor;Histórico;Dia', '-45,90;Ride app;05/11/2026'].join(String.fromCharCode(10)));

    expect(res.statusCode).toBe(200);
    expect(mockedPreview).toHaveBeenCalledWith(ACCOUNT_ID, 'household-1', expect.objectContaining({
      rows: [],
      needsMapping: { headers: ['Valor', 'Histórico', 'Dia'], suggested: { date: 2, description: 1, amount: 0, debit: null } },
    }));
  });

  it('reads the file with the "mapping" field (JSON with the three column positions)', async () => {
    const res = await upload('x.csv', ['Valor;Histórico;Dia', '-45,90;Ride app;05/11/2026'].join(String.fromCharCode(10)), ACCOUNT_ID, {
      mapping: JSON.stringify({ date: 2, description: 1, amount: 0 }),
    });

    expect(res.statusCode).toBe(200);
    expect(mockedPreview).toHaveBeenCalledWith(ACCOUNT_ID, 'household-1', expect.objectContaining({
      rows: [expect.objectContaining({ description: 'Ride app', amount: 45.9, type: 'EXPENSE' })],
    }));
  });

  it('reads the optional "debit" position of the mapping (separate Crédito and Débito columns)', async () => {
    const res = await upload('x.csv', ['Data;Histórico;Crédito;Débito', '05/11/2026;Ride app;;45,90'].join(String.fromCharCode(10)), ACCOUNT_ID, {
      mapping: JSON.stringify({ date: 0, description: 1, amount: 2, debit: 3 }),
    });

    expect(res.statusCode).toBe(200);
    expect(mockedPreview).toHaveBeenCalledWith(ACCOUNT_ID, 'household-1', expect.objectContaining({
      rows: [expect.objectContaining({ description: 'Ride app', amount: 45.9, type: 'EXPENSE' })],
    }));
  });

  it('answers 400 for a mapping that is not three different columns of the header', async () => {
    const res = await upload('x.csv', ['Valor;Histórico;Dia', '-45,90;Ride app;05/11/2026'].join(String.fromCharCode(10)), ACCOUNT_ID, {
      mapping: JSON.stringify({ date: 0, description: 0, amount: 1 }),
    });

    expect(res.statusCode).toBe(400);
  });

  it('returns the new preview fields through the response schema', async () => {
    mockedPreview.mockResolvedValue({
      rows: [{ index: 0, date: new Date('2026-11-05T00:00:00.000Z'), description: 'A', amount: 1, type: 'EXPENSE', duplicate: false, repeatedInFile: true }],
      total: 1, duplicateCount: 0, newCount: 1, repeatedInFileCount: 1, skipped: [], skippedCount: 0,
      fileBalance: { amount: 10, asOf: '2026-11-30' },
      needsMapping: { headers: ['a', 'b'], suggested: { date: 2, description: 1, amount: 0, debit: null } },
    } as never);

    const body = (await upload('extrato.ofx', OFX)).json().data;

    expect(body.rows[0].repeatedInFile).toBe(true);
    expect(body.repeatedInFileCount).toBe(1);
    expect(body.fileBalance).toEqual({ amount: 10, asOf: '2026-11-30' });
    expect(body.needsMapping.headers).toEqual(['a', 'b']);
  });
});

describe('POST /transactions/import/confirm', () => {
  const row = { date: '2026-11-05T00:00:00.000Z', description: 'Corner bakery', amount: 10, type: 'EXPENSE' };

  function confirm(body: unknown) {
    return app.inject({ method: 'POST', url: '/transactions/import/confirm', payload: body as object });
  }

  it('imports the rows and answers 201 with the counts', async () => {
    const res = await confirm({ accountId: ACCOUNT_ID, rows: [row] });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ success: true, data: { imported: 1, skipped: 0 } });
    expect(mockedConfirm).toHaveBeenCalledWith(ACCOUNT_ID, 'household-1', expect.any(Array), 'user-1', undefined);
  });

  it('refuses an unknown type', async () => {
    const res = await confirm({ accountId: ACCOUNT_ID, rows: [{ ...row, type: 'TRANSFER' }] });

    expect(res.statusCode).toBe(400);
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it('answers 409 when an import is already running for the account', async () => {
    mockedConfirm.mockRejectedValue(new CodedError('IMPORT_ALREADY_RUNNING', 'An import is already running for this account.'));

    const res = await confirm({ accountId: ACCOUNT_ID, rows: [row] });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'IMPORT_ALREADY_RUNNING' } });
  });

  it('answers 413, not 500, for a body over 1 MB', async () => {
    const res = await confirm({ accountId: ACCOUNT_ID, rows: [{ ...row, description: 'x'.repeat(255) }], padding: 'y'.repeat(1_100_000) });

    expect(res.statusCode).toBe(413);
  });

  it('refuses a non-positive amount', async () => {
    const res = await confirm({ accountId: ACCOUNT_ID, rows: [{ ...row, amount: 0 }] });

    expect(res.statusCode).toBe(400);
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it('requires editor access', async () => {
    mockedRequireEditor.mockRejectedValue(new ForbiddenError('not your household'));

    const res = await confirm({ accountId: ACCOUNT_ID, rows: [row] });

    expect(mockedRequireEditor).toHaveBeenCalledWith(expect.anything(), 'household-1');
    expect(res.statusCode).toBe(403);
    expect(mockedConfirm).not.toHaveBeenCalled();
  });
});

const CARD_INVOICE = `OFXHEADER:100
DATA:OFXSGML
<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-10.00<FITID>c1<MEMO>Padaria Exemplo
</STMTTRN>
</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>
`;
const BANK_STATEMENT = `OFXHEADER:100
DATA:OFXSGML
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-10.00<FITID>b1<MEMO>Padaria Exemplo
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
`;

function uploadAs(type: string, filename: string, content: string) {
  mockedGetAccount.mockResolvedValue({ id: ACCOUNT_ID, householdId: 'household-1', type } as never);
  const boundary = '----vitestboundary';
  const payload = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="accountId"\r\n\r\n${ACCOUNT_ID}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/x-ofx\r\n\r\n` +
      `${content}\r\n--${boundary}--\r\n`,
  );
  return app.inject({
    method: 'POST',
    url: '/transactions/import/preview',
    payload,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
}

describe('POST /transactions/import/preview with a card invoice', () => {
  it('answers 400 pointing to the card importer for a CCSTMTRS file on a credit card', async () => {
    const res = await uploadAs('CREDIT', 'Fatura_2026-11-09.ofx', CARD_INVOICE);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'IMPORT_FILE_IS_CARD_INVOICE' } });
    expect(res.json().error.message).toContain('/transactions/import/card-ofx/preview');
    expect(mockedPreview).not.toHaveBeenCalled();
  });

  it('authorizes first: a caller outside the household gets 403, not the hint', async () => {
    mockedRequireEditor.mockRejectedValue(new ForbiddenError('not your household'));

    const res = await uploadAs('CREDIT', 'fatura.ofx', CARD_INVOICE);

    expect(res.statusCode).toBe(403);
  });

  it('refuses a card invoice on a checking account too: no line reaches the preview', async () => {
    const res = await uploadAs('CHECKING', 'fatura.ofx', CARD_INVOICE);

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('/transactions/import/card-ofx/preview');
    expect(mockedPreview).not.toHaveBeenCalled();
  });

  it('still imports bank statements on any account', async () => {
    expect((await uploadAs('CREDIT', 'extrato.ofx', BANK_STATEMENT)).statusCode).toBe(200);
    expect((await uploadAs('CHECKING', 'extrato.ofx', BANK_STATEMENT)).statusCode).toBe(200);
    expect(mockedPreview).toHaveBeenCalledTimes(2);
  });
});

describe('POST /transactions/import/confirm: balance of the file', () => {
  const row = { date: '2026-11-05T00:00:00.000Z', description: 'Corner bakery', amount: 10, type: 'EXPENSE' };
  const post = (body: unknown) => app.inject({ method: 'POST', url: '/transactions/import/confirm', payload: body as never });

  it('passes the file balance on and returns the check', async () => {
    const balanceCheck = { fileBalance: 75, asOf: '2026-11-30', appBalance: 70, difference: -5, matches: false };
    mockedConfirm.mockResolvedValue({ imported: 1, skipped: 0, ids: ['tx-1'], balanceCheck });

    const res = await post({ accountId: ACCOUNT_ID, rows: [row], fileBalance: { amount: 75, asOf: '2026-11-30' } });

    expect(res.statusCode).toBe(201);
    expect(res.json().data.balanceCheck).toEqual(balanceCheck);
    expect(mockedConfirm).toHaveBeenCalledWith(ACCOUNT_ID, 'household-1', expect.any(Array), 'user-1', { amount: 75, asOf: '2026-11-30' });
  });

  it('refuses a file balance with a date that is not a day', async () => {
    const res = await post({ accountId: ACCOUNT_ID, rows: [row], fileBalance: { amount: 75, asOf: 'yesterday' } });

    expect(res.statusCode).toBe(400);
  });
});
