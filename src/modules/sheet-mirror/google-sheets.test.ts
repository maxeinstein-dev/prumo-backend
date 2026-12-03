import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createGoogleAccessToken,
  parseServiceAccount,
  SheetMirrorError,
  writeMirrorTab,
  type FetchLike,
} from './google-sheets.js';

// An invented key pair, made for each run: nothing here is a real credential.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SA_JSON = JSON.stringify({
  type: 'service_account',
  client_email: 'mirror@invented-project.iam.gserviceaccount.com',
  private_key: PRIVATE_PEM,
  token_uri: 'https://oauth2.googleapis.com/token',
});
const SHEET = 'sheet-invented-123';
const TOKEN = 'ya29.invented-access-token';

interface Call { url: string; method: string; body?: string; headers: Record<string, string> }

function fakeFetch(handler: (call: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const fetch: FetchLike = vi.fn(async (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const call = { url, method: init?.method ?? 'GET', body: init?.body, headers: init?.headers ?? {} };
    calls.push(call);
    const { status = 200, json } = handler(call);
    return { ok: status >= 200 && status < 300, status, json: async () => json, text: async () => JSON.stringify(json) };
  });
  return { fetch, calls };
}

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

describe('parseServiceAccount', () => {
  it('reads the e-mail and the private key of the JSON key', () => {
    const sa = parseServiceAccount(SA_JSON);
    expect(sa.clientEmail).toBe('mirror@invented-project.iam.gserviceaccount.com');
    expect(sa.tokenUri).toBe('https://oauth2.googleapis.com/token');
  });

  it('refuses a JSON without the key, and the error never repeats the content', () => {
    const broken = JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', secret_bit: 'do-not-print-me' });
    expect(() => parseServiceAccount(broken)).toThrow(/private_key/);
    try { parseServiceAccount(broken); } catch (e) { expect(String((e as Error).message)).not.toContain('do-not-print-me'); }
  });

  it('refuses text that is not JSON without echoing it', () => {
    expect(() => parseServiceAccount('not-json-secret')).toThrow(/GOOGLE_SHEETS_SA_JSON/);
    try { parseServiceAccount('not-json-secret'); } catch (e) { expect((e as Error).message).not.toContain('not-json-secret'); }
  });
});

describe('createGoogleAccessToken', () => {
  it('signs a JWT for the Sheets scope with the service account key and trades it for an access token', async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { access_token: TOKEN, expires_in: 3599 } }));
    const now = new Date('2026-12-03T13:30:00Z');
    const token = await createGoogleAccessToken({ serviceAccountJson: SA_JSON, fetch, now });

    expect(token).toBe(TOKEN);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://oauth2.googleapis.com/token');
    expect(calls[0].method).toBe('POST');
    const form = new URLSearchParams(calls[0].body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');

    const [header, payload, signature] = form.get('assertion')!.split('.');
    expect(decodePart(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = decodePart(payload);
    expect(claims).toMatchObject({
      iss: 'mirror@invented-project.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now.getTime() / 1000,
      exp: now.getTime() / 1000 + 3600,
    });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(createPublicKey(publicKey.export({ type: 'spki', format: 'pem' })), Buffer.from(signature, 'base64url'))).toBe(true);
  });

  it('a refused key fails with Google\'s reason and never with the key', async () => {
    const { fetch } = fakeFetch(() => ({ status: 400, json: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } }));
    const failure = createGoogleAccessToken({ serviceAccountJson: SA_JSON, fetch, now: new Date() });
    await expect(failure).rejects.toBeInstanceOf(SheetMirrorError);
    await expect(failure).rejects.toThrow(/Invalid JWT Signature/);
    await failure.catch((e: Error) => expect(e.message).not.toContain('PRIVATE KEY'));
  });
});

describe('writeMirrorTab', () => {
  const rows = [['Espelho do Prumo'], ['Descrição', 'Categoria'], ['Salário', 'Renda', 'R$ 1.000,00']];

  it('refuses a tab that is not a mirror tab before any call to Google', async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: {} }));
    await expect(writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ', rows, token: TOKEN, fetch })).rejects.toThrow(/\(Prumo\)/);
    await expect(writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo) ', rows, token: TOKEN, fetch })).rejects.toThrow(/\(Prumo\)/);
    await expect(writeMirrorTab({ sheetId: SHEET, tabName: '2026_BALANÇO', rows, token: TOKEN, fetch })).rejects.toThrow(/\(Prumo\)/);
    expect(calls).toHaveLength(0);
  });

  it('creates the tab when it is missing, then clears it and writes the rows as typed (USER_ENTERED)', async () => {
    const { fetch, calls } = fakeFetch((call) =>
      call.method === 'GET' ? { json: { sheets: [{ properties: { title: 'DEZ' } }, { properties: { title: 'NOV' } }] } } : { json: {} },
    );
    const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', rows, token: TOKEN, fetch });

    expect(result).toEqual({ created: true, formattedFrom: null, rows: 3 });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'POST', 'PUT']);
    expect(calls[0].url).toContain(`/v4/spreadsheets/${SHEET}?fields=`);
    expect(calls[1].url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}:batchUpdate`);
    expect(JSON.parse(calls[1].body!)).toEqual({ requests: [{ addSheet: { properties: { title: 'DEZ (Prumo)' } } }] });
    const range = encodeURIComponent("'DEZ (Prumo)'");
    expect(calls[2].url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/${range}:clear`);
    expect(calls[3].url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/${range}?valueInputOption=USER_ENTERED`);
    expect(JSON.parse(calls[3].body!)).toEqual({ range: "'DEZ (Prumo)'", majorDimension: 'ROWS', values: rows });
    for (const call of calls) expect(call.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('reuses the tab when it exists: no new tab, still cleared before writing', async () => {
    const { fetch, calls } = fakeFetch((call) =>
      call.method === 'GET' ? { json: { sheets: [{ properties: { title: 'DEZ (Prumo)' } }] } } : { json: {} },
    );
    const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', rows, token: TOKEN, fetch });
    expect(result).toEqual({ created: false, formattedFrom: null, rows: 3 });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'PUT']);
    expect(calls[1].url).toMatch(/:clear$/);
  });

  describe('with the user\'s month tab as the template (formatting copied row by row)', () => {
    const H = ['', 'Descrição', 'Categoria', 'Entrada - Previsto', 'Recebido', 'À receber', 'Saída - Previsto', 'Realizado', 'Saldo', ''];
    const r = (cells: Record<number, string>): string[] => {
      const out = Array.from({ length: 10 }, () => '');
      for (const [i, v] of Object.entries(cells)) out[Number(i)] = v;
      return out;
    };
    // The user's tab (invented): title block of 4 rows, header on row 4, two bills, one card row, one debit row.
    const TEMPLATE = [
      r({ 0: 'Finanças' }), [], [], [], H, // 0-4
      r({ 1: 'Salário', 3: 'R$ 1,00' }), [], [], // 5 income, 6-7 gap
      r({ 1: 'Luz', 6: 'R$ 2,00' }), r({ 1: 'Água', 6: 'R$ 3,00' }), r({ 1: 'Total', 6: 'R$ 5,00' }), [], // 8-9 bills, 10 total, 11
      r({ 1: 'Mercado', 6: 'R$ 4,00' }), r({ 1: 'Total', 6: 'R$ 4,00' }), [], // 12 credit, 13 total, 14
      r({ 1: 'Pão', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 1,00' }), [], // 15 debit, 16 total, 17
      r({ 3: 'R$ 1,00', 6: 'R$ 10,00' }), // 18 footer
    ];
    // The mirror grid as the exporter writes it: header on row 3, three bills (one more than the template).
    const MIRROR = [
      r({ 0: 'Espelho do Prumo' }), r({}), r({}), H, // 0-3
      r({ 1: 'Salário', 3: 'R$ 9,00' }), r({}), r({}), // 4, 5-6
      r({ 1: 'A', 6: 'R$ 1,00' }), r({ 1: 'B', 6: 'R$ 1,00' }), r({ 1: 'C', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 3,00' }), r({}), // 7-9, 10, 11
      r({ 1: 'Total', 6: 'R$ 0,00' }), r({}), // 12 empty card block, 13
      r({ 1: 'D', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 1,00' }), r({}), // 14, 15, 16
      r({ 3: 'R$ 9,00', 6: 'R$ 4,00' }), // 17
    ];
    const TEMPLATE_ID = 22;

    function sheet(list: Array<[number, string, number]>, template: string[][] = TEMPLATE) {
      return fakeFetch((call) => {
        if (call.method === 'GET' && call.url.includes('/values/')) return { json: { values: template } };
        if (call.method === 'GET') {
          return { json: { sheets: list.map(([sheetId, title, index]) => ({ properties: { sheetId, title, index, gridProperties: { rowCount: 1000 } } })) } };
        }
        return { json: {} };
      });
    }
    const requestsOf = (calls: Call[]) =>
      calls.filter((c) => c.url.endsWith(':batchUpdate')).flatMap((c) => (JSON.parse(c.body!) as { requests: Array<Record<string, any>> }).requests);
    const formatCopies = (requests: Array<Record<string, any>>) =>
      requests
        .filter((q) => q.copyPaste?.pasteType === 'PASTE_FORMAT')
        .map((q) => [q.copyPaste.source.startRowIndex, q.copyPaste.destination.startRowIndex]);
    const written = (calls: Call[]) => (JSON.parse(calls.find((c) => c.method === 'PUT')!.body!) as { values: string[][] }).values;

    it('replaces the mirror with a copy of the template (new id), right after it, without its merges', async () => {
      const { fetch, calls } = sheet([[11, 'NOV', 0], [TEMPLATE_ID, 'DEZ', 1], [33, 'DEZ (Prumo)', 2]]);
      const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });

      expect(result).toEqual({ created: false, formattedFrom: 'DEZ', rows: TEMPLATE.length });
      const requests = requestsOf(calls);
      expect(requests[0]).toEqual({ deleteSheet: { sheetId: 33 } });
      expect(requests[1]).toEqual({ duplicateSheet: { sourceSheetId: TEMPLATE_ID, insertSheetIndex: 2, newSheetName: 'DEZ (Prumo)', newSheetId: 34 } });
      expect(requests[2]).toEqual({ unmergeCells: { range: { sheetId: 34 } } });
      // The title block and the header come whole from the template (merges included).
      expect(requests[3]).toEqual({
        copyPaste: {
          source: { sheetId: TEMPLATE_ID, startRowIndex: 0, endRowIndex: 5 },
          destination: { sheetId: 34, startRowIndex: 0, endRowIndex: 5 },
          pasteType: 'PASTE_NORMAL',
        },
      });
      expect(calls.at(-2)!.url).toMatch(/:clear$/);
      expect(calls.at(-1)!.url).toContain('valueInputOption=USER_ENTERED');
    });

    it('moves the mirror header to the row of the template header, keeping the title on top', async () => {
      const { fetch, calls } = sheet([[TEMPLATE_ID, 'DEZ', 0]]);
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });
      const rows = written(calls);
      expect(rows[0][0]).toBe('Espelho do Prumo');
      expect(rows[4][1]).toBe('Descrição');
      expect(rows[5][1]).toBe('Salário');
      expect(rows).toHaveLength(MIRROR.length + 1);
    });

    it('each body row takes the format of the template row with the same role and position; extra rows repeat the last one', async () => {
      const { fetch, calls } = sheet([[TEMPLATE_ID, 'DEZ', 0]]);
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });
      // Mirror rows after the header moved down by one (header 3 -> 4).
      expect(formatCopies(requestsOf(calls))).toEqual([
        [5, 5], // income
        [6, 6], [7, 7], // gaps
        [8, 8], [9, 9], [9, 10], // bills: 1st, 2nd, and the 3rd repeats the template's last bill
        [10, 11], // total-bills
        [11, 12], // gap
        [13, 13], // total-credit (the mirror's card block is empty)
        [14, 14], // gap
        [15, 15], [16, 16], // debit, total-debit
        [17, 17], // gap
        [18, 18], // footer
      ]);
    });

    it('a separator between blocks copies the template\'s separator, not a spare row of another block', async () => {
      // The user's tab keeps spare empty rows (with formulas and dropdowns) before each Total.
      const template = [
        H, r({ 1: 'Salário', 3: 'R$ 1,00' }), [], // 0-2
        r({ 1: 'Luz', 6: 'R$ 2,00' }), r({ 8: 'R$ 0,00' }), r({ 1: 'Total', 6: 'R$ 2,00' }), [], // 3 bill, 4 spare, 5 total, 6 separator
        r({ 1: 'Mercado', 6: 'R$ 4,00' }), r({ 1: 'Total', 6: 'R$ 4,00' }), [], // 7, 8, 9
        r({ 1: 'Pão', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 1,00' }), // 10, 11
      ];
      const mirror = [
        H, r({ 1: 'Salário', 3: 'R$ 9,00' }), r({}), // 0-2
        r({ 1: 'A', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 1,00' }), r({}), // 3, 4, 5 separator
        r({ 1: 'B', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 1,00' }), r({}), // 6, 7, 8
        r({ 1: 'C', 6: 'R$ 1,00' }), r({ 1: 'Total', 6: 'R$ 1,00' }), // 9, 10
      ];
      const { fetch, calls } = sheet([[TEMPLATE_ID, 'DEZ', 0]], template);
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: mirror, token: TOKEN, fetch });
      const copies = new Map(formatCopies(requestsOf(calls)).map(([source, destination]) => [destination, source]));
      expect(copies.get(5)).toBe(6); // the separator after the bills Total, not the spare row 4
      expect(copies.get(8)).toBe(9);
    });

    it('resets the format of the rows below the mirror, which still carry the template\'s', async () => {
      const { fetch, calls } = sheet([[TEMPLATE_ID, 'DEZ', 0]]);
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });
      expect(requestsOf(calls).at(-1)).toEqual({
        repeatCell: { range: { sheetId: 23, startRowIndex: MIRROR.length + 1 }, cell: {}, fields: 'userEnteredFormat' },
      });
    });

    it('a mirror tab placed before the template does not shift the copy one tab too far', async () => {
      const { fetch, calls } = sheet([[33, 'DEZ (Prumo)', 0], [11, 'NOV', 1], [TEMPLATE_ID, 'DEZ', 2]]);
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });
      // After the delete the template sits at index 1, so the copy goes to 2.
      expect(requestsOf(calls)[1].duplicateSheet.insertSheetIndex).toBe(2);
    });

    it('never deletes, pastes into, clears or writes the template: it is only read and copied from', async () => {
      const { fetch, calls } = sheet([[TEMPLATE_ID, 'DEZ', 0], [33, 'DEZ (Prumo)', 1]]);
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });
      const requests = requestsOf(calls);
      expect(requests).not.toContainEqual({ deleteSheet: { sheetId: TEMPLATE_ID } });
      for (const q of requests) {
        if (q.copyPaste) expect(q.copyPaste.destination.sheetId).not.toBe(TEMPLATE_ID);
        if (q.unmergeCells) expect(q.unmergeCells.range.sheetId).not.toBe(TEMPLATE_ID);
        if (q.repeatCell) expect(q.repeatCell.range.sheetId).not.toBe(TEMPLATE_ID);
      }
      const touched = calls.filter((c) => c.url.includes('/values/') && c.method !== 'GET').map((c) => decodeURIComponent(c.url));
      for (const url of touched) expect(url).toContain("'DEZ (Prumo)'");
      const read = calls.filter((c) => c.url.includes('/values/') && c.method === 'GET').map((c) => decodeURIComponent(c.url));
      expect(read).toEqual([`https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/'DEZ'`]);
    });

    it('without the template tab (the user has not made JAN yet) the mirror is a plain tab, as before', async () => {
      const { fetch, calls } = sheet([[11, 'DEZ', 0]]);
      const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'JAN (Prumo)', templateTab: 'JAN', rows, token: TOKEN, fetch });
      expect(result).toEqual({ created: true, formattedFrom: null, rows: 3 });
      expect(requestsOf(calls)).toEqual([{ addSheet: { properties: { title: 'JAN (Prumo)' } } }]);
    });

    it('a template that is not a monthly tab (no "Descrição" header) is not used', async () => {
      const { fetch, calls } = sheet([[TEMPLATE_ID, 'DEZ', 0]], [['Anotações'], ['qualquer coisa']]);
      const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows: MIRROR, token: TOKEN, fetch });
      expect(result.formattedFrom).toBeNull();
      expect(requestsOf(calls)).toEqual([{ addSheet: { properties: { title: 'DEZ (Prumo)' } } }]);
      expect(written(calls)).toEqual(MIRROR);
    });

    it('refuses a template that is itself a mirror tab', async () => {
      const { fetch, calls } = sheet([[33, 'DEZ (Prumo)', 0]]);
      await expect(
        writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ (Prumo)', rows, token: TOKEN, fetch }),
      ).rejects.toThrow(/template/i);
      expect(calls).toHaveLength(0);
    });
  });

  it('a refused call fails with the status and Google\'s message, without the token', async () => {
    const { fetch } = fakeFetch(() => ({ status: 400, json: { error: { code: 400, message: 'This operation is not supported for this document' } } }));
    const failure = writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', rows, token: TOKEN, fetch });
    await expect(failure).rejects.toThrow(/400.*not supported for this document/);
    await failure.catch((e: Error) => expect(e.message).not.toContain(TOKEN));
  });
});
