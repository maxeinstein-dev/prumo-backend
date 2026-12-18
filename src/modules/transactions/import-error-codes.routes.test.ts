import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakePrisma, resetStore, seedAccount } from './__fixtures__/card-ofx-fake-db.js';
import { getAccount } from '../accounts/accounts.service.js';

vi.mock('../../shared/db/prisma.js', async () => ({
  prisma: (await import('./__fixtures__/card-ofx-fake-db.js')).fakePrisma,
}));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(async () => ({})),
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'user-teste' })),
}));
vi.mock('../accounts/accounts.service.js', () => ({ getAccount: vi.fn() }));

const { cardOfxImportRoutes } = await import('./card-ofx-import.routes.js');
const { importRoutes } = await import('./import.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');

/**
 * P49 ticket 17: through the import routes (which serialize errors by their own response schema) the refusal keeps its
 * code, its English sentence, its status and its `params`. Invented files and ids only.
 */

const CARD = '33333333-3333-4333-8333-333333333333';
const BANK = '44444444-4444-4444-8444-444444444444';
const HH = 'casa-teste';

const line = (i: number) =>
  `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260910<TRNAMT>-1.00<FITID>f${i}<MEMO>Loja ${i}\n</STMTTRN>`;
const BANK_OFX = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>\n${line(1)}\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\n`;
const cardOfx = (count: number) =>
  `OFXHEADER:100\nDATA:OFXSGML\n<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><BANKTRANLIST>\n${Array.from({ length: count }, (_, i) => line(i)).join('\n')}\n</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>\n`;

function multipartBody(fields: Record<string, string>, file?: { name: string; content: string }) {
  const boundary = `----vitest${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from(file.content, 'utf8'),
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, authorization: 'Bearer teste' } };
}

let app: FastifyInstance;
beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(multipart, { limits: { fileSize: 5 * 1024 * 1024 } });
  app.setErrorHandler(errorHandler);
  await app.register(cardOfxImportRoutes, { prefix: '/transactions' });
  await app.register(importRoutes, { prefix: '/transactions' });
  await app.ready();
});
afterAll(() => app.close());

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
  seedAccount({ id: CARD, householdId: HH, name: 'Cartao Teste', type: 'CREDIT', dueDay: 9, closingDay: 2 });
  seedAccount({ id: BANK, householdId: HH, name: 'Conta Teste', type: 'CHECKING' });
  vi.mocked(getAccount).mockResolvedValue({ id: BANK, householdId: HH, type: 'CHECKING' } as never);
});

const post = (url: string, body: ReturnType<typeof multipartBody>) => app.inject({ method: 'POST', url, ...body });
const refusal = (code: string, message: string, params?: Record<string, unknown>) => ({ success: false, error: { code, message, ...(params ? { params } : {}) } });

describe('P49 17: the card bill routes answer the code, the same sentence and status', () => {
  it('a bank statement on the card bill route: 400 IMPORT_FILE_NOT_CARD_OFX', async () => {
    const res = await post('/transactions/import/card-ofx/preview', multipartBody({ accountId: CARD }, { name: 'extrato.ofx', content: BANK_OFX }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(refusal('IMPORT_FILE_NOT_CARD_OFX',
      'Not a credit card invoice: the OFX has no credit card statement (CCSTMTRS). Bank account statements go to POST /transactions/import/preview.'));
  });

  it('a bill with too many lines: 400 CARD_OFX_TOO_MANY_LINES with params through the schema', async () => {
    const res = await post('/transactions/import/card-ofx/preview', multipartBody({ accountId: CARD }, { name: 'fatura.ofx', content: cardOfx(1001) }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(refusal('CARD_OFX_TOO_MANY_LINES', 'The invoice holds 1001 transactions; at most 1000 are imported at once.', { count: 1001, max: 1000 }));
  });

  it('no file: 400 IMPORT_FILE_MISSING', async () => {
    const res = await post('/transactions/import/card-ofx/preview', multipartBody({ accountId: CARD }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(refusal('IMPORT_FILE_MISSING', 'A card invoice (.ofx) is required in the "file" field.'));
  });

  it('a .csv on the card bill route: 400 IMPORT_FILE_NOT_OFX', async () => {
    const res = await post('/transactions/import/card-ofx/preview', multipartBody({ accountId: CARD }, { name: 'fatura.csv', content: 'a;b;c\n' }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(refusal('IMPORT_FILE_NOT_OFX', 'Only .ofx card invoices are accepted here.'));
  });
});

describe('P49 17: the statement routes answer the code, the same sentence and status', () => {
  it('no file: 400 IMPORT_FILE_MISSING', async () => {
    const res = await post('/transactions/import/preview', multipartBody({ accountId: BANK }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(refusal('IMPORT_FILE_MISSING', 'A statement file (.ofx or .csv) is required in the "file" field.'));
  });

  it('a mapping that is not JSON: 400 IMPORT_CSV_MAPPING_INVALID', async () => {
    const res = await post('/transactions/import/preview', multipartBody({ accountId: BANK, mapping: '{data:0' }, { name: 'extrato.csv', content: 'a;b;c\n1;2;3\n' }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(refusal('IMPORT_CSV_MAPPING_INVALID', 'The "mapping" field must be JSON like {"date":0,"description":1,"amount":2} (column positions).'));
  });

  it('a card bill sent as a statement: 400 IMPORT_FILE_IS_CARD_INVOICE', async () => {
    const res = await post('/transactions/import/preview', multipartBody({ accountId: BANK }, { name: 'fatura.ofx', content: cardOfx(1) }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IMPORT_FILE_IS_CARD_INVOICE');
    expect(res.json().error.message).toMatch(/^This OFX is a credit card invoice \(CCSTMTRS\), not a bank statement/);
  });

  it('a second confirm while one runs: 409 IMPORT_ALREADY_RUNNING', async () => {
    fakePrisma.$queryRaw.mockResolvedValueOnce([{ locked: false }] as never);
    const res = await app.inject({
      method: 'POST',
      url: '/transactions/import/confirm',
      payload: { accountId: BANK, rows: [{ date: '2026-09-10T12:00:00.000Z', description: 'Padaria Teste', amount: 10, type: 'EXPENSE' }] },
      headers: { authorization: 'Bearer teste' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(refusal('IMPORT_ALREADY_RUNNING', 'An import is already running for this account.'));
  });
});
