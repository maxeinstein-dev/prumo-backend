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

  describe('with the user\'s month tab as the template (its formatting is copied)', () => {
    const tabs = (...list: Array<[number, string, number]>) => ({
      json: { sheets: list.map(([sheetId, title, index]) => ({ properties: { sheetId, title, index } })) },
    });
    const batches = (calls: Call[]) =>
      calls.filter((c) => c.url.endsWith(':batchUpdate')).map((c) => (JSON.parse(c.body!) as { requests: unknown[] }).requests);

    it('replaces the mirror tab with a copy of the template placed right after it, then clears and writes', async () => {
      const { fetch, calls } = fakeFetch((call) =>
        call.method === 'GET' ? tabs([11, 'NOV', 0], [22, 'DEZ', 1], [33, 'DEZ (Prumo)', 2]) : { json: {} },
      );
      const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows, token: TOKEN, fetch });

      expect(result).toEqual({ created: false, formattedFrom: 'DEZ', rows: 3 });
      expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'POST', 'PUT']);
      expect(calls[0].url).toContain('sheetId');
      expect(batches(calls)).toEqual([[
        { deleteSheet: { sheetId: 33 } },
        { duplicateSheet: { sourceSheetId: 22, insertSheetIndex: 2, newSheetName: 'DEZ (Prumo)' } },
      ]]);
      expect(calls[2].url).toMatch(/:clear$/);
      expect(calls[3].url).toContain('valueInputOption=USER_ENTERED');
    });

    it('creates the mirror tab from the template when it does not exist yet', async () => {
      const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? tabs([11, 'NOV', 0], [22, 'DEZ', 1]) : { json: {} }));
      const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows, token: TOKEN, fetch });
      expect(result).toEqual({ created: true, formattedFrom: 'DEZ', rows: 3 });
      expect(batches(calls)).toEqual([[{ duplicateSheet: { sourceSheetId: 22, insertSheetIndex: 2, newSheetName: 'DEZ (Prumo)' } }]]);
    });

    it('a mirror tab placed before the template does not shift the copy one tab too far', async () => {
      const { fetch, calls } = fakeFetch((call) =>
        call.method === 'GET' ? tabs([33, 'DEZ (Prumo)', 0], [11, 'NOV', 1], [22, 'DEZ', 2]) : { json: {} },
      );
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows, token: TOKEN, fetch });
      // After the delete the template sits at index 1, so the copy goes to 2.
      expect(batches(calls)[0][1]).toEqual({ duplicateSheet: { sourceSheetId: 22, insertSheetIndex: 2, newSheetName: 'DEZ (Prumo)' } });
    });

    it('never deletes, clears or writes the template: it is only the source of the copy', async () => {
      const { fetch, calls } = fakeFetch((call) =>
        call.method === 'GET' ? tabs([22, 'DEZ', 0], [33, 'DEZ (Prumo)', 1]) : { json: {} },
      );
      await writeMirrorTab({ sheetId: SHEET, tabName: 'DEZ (Prumo)', templateTab: 'DEZ', rows, token: TOKEN, fetch });
      for (const requests of batches(calls)) {
        expect(requests).not.toContainEqual({ deleteSheet: { sheetId: 22 } });
      }
      const valueUrls = calls.filter((c) => c.url.includes('/values/')).map((c) => decodeURIComponent(c.url));
      for (const url of valueUrls) expect(url).toContain("'DEZ (Prumo)'");
    });

    it('without the template tab (the user has not made JAN yet) the mirror is a plain tab, as before', async () => {
      const { fetch, calls } = fakeFetch((call) => (call.method === 'GET' ? tabs([11, 'DEZ', 0]) : { json: {} }));
      const result = await writeMirrorTab({ sheetId: SHEET, tabName: 'JAN (Prumo)', templateTab: 'JAN', rows, token: TOKEN, fetch });
      expect(result).toEqual({ created: true, formattedFrom: null, rows: 3 });
      expect(batches(calls)).toEqual([[{ addSheet: { properties: { title: 'JAN (Prumo)' } } }]]);
    });

    it('refuses a template that is itself a mirror tab', async () => {
      const { fetch, calls } = fakeFetch(() => tabs([33, 'DEZ (Prumo)', 0]));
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
