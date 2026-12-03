/**
 * The two calls to Google the spreadsheet mirror needs (P28 L2), with no SDK: a service account key traded for an access
 * token (a JWT signed with RS256), and the rewrite of one `MMM (Prumo)` tab of the user's spreadsheet. `fetch` is
 * injected so the tests never reach the network. Errors carry Google's reason, never the key or the token.
 */
import { createSign } from 'node:crypto';
import { MAXFIN_MIRROR_TAB_SUFFIX } from '../transactions/maxfin-export.js';
import { classifyMaxFinRows, type MaxFinRowKind } from '../transactions/maxfin-row-kinds.js';
import { findMaxFinHeaderIndex } from '../transactions/parsers/maxfin.parser.js';

export type FetchLike = (
  url: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export class SheetMirrorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetMirrorError';
  }
}

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export interface ServiceAccount {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

/** Reads the JSON key of the service account. Errors name the missing field, never the content. */
export function parseServiceAccount(json: string): ServiceAccount {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch {
    throw new SheetMirrorError('GOOGLE_SHEETS_SA_JSON is not valid JSON (paste the whole key file)');
  }
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email : '';
  const privateKey = typeof parsed.private_key === 'string' ? parsed.private_key : '';
  if (!clientEmail) throw new SheetMirrorError('GOOGLE_SHEETS_SA_JSON has no client_email');
  if (!privateKey) throw new SheetMirrorError('GOOGLE_SHEETS_SA_JSON has no private_key');
  const tokenUri = typeof parsed.token_uri === 'string' && parsed.token_uri ? parsed.token_uri : DEFAULT_TOKEN_URI;
  return { clientEmail, privateKey, tokenUri };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

async function googleReason(response: { status: number; text(): Promise<string> }): Promise<string> {
  const raw = await response.text().catch(() => '');
  try {
    const body = JSON.parse(raw) as { error?: unknown; error_description?: unknown };
    if (typeof body.error_description === 'string') return body.error_description;
    if (body.error && typeof body.error === 'object' && typeof (body.error as { message?: unknown }).message === 'string') {
      return (body.error as { message: string }).message;
    }
    if (typeof body.error === 'string') return body.error;
  } catch {
    // not JSON: fall through
  }
  return 'no reason given';
}

/** An access token for the Sheets scope, valid for one hour. */
export async function createGoogleAccessToken(input: { serviceAccountJson: string; fetch: FetchLike; now: Date }): Promise<string> {
  const sa = parseServiceAccount(input.serviceAccountJson);
  const iat = Math.floor(input.now.getTime() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({ iss: sa.clientEmail, scope: SHEETS_SCOPE, aud: sa.tokenUri, iat, exp: iat + 3600 }));
  let signature: string;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    signature = signer.sign(sa.privateKey).toString('base64url');
  } catch {
    throw new SheetMirrorError('GOOGLE_SHEETS_SA_JSON has a private_key that could not sign (paste the whole key file)');
  }

  const response = await input.fetch(sa.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`,
    }).toString(),
  });
  if (!response.ok) throw new SheetMirrorError(`Google refused the service account (${response.status}): ${await googleReason(response)}`);
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== 'string') throw new SheetMirrorError('Google answered without an access token');
  return body.access_token;
}

/** A1 range of a whole tab: the name in single quotes, inner quotes doubled. */
function tabRange(tabName: string): string {
  return `'${tabName.replace(/'/g, "''")}'`;
}

/**
 * Rewrites the whole mirror tab and writes the rows as if typed (USER_ENTERED, so "R$ 1.300,00" becomes a number in a
 * spreadsheet set to Brazil). With `templateTab` (the user's tab of the same month) and that tab present, the mirror is
 * recreated as a copy of it, placed right after it, so it carries the user's formatting (colors, currency, widths,
 * merges); its values are then cleared and replaced. The template is only the source of the copy: never deleted,
 * cleared or written. Without the template the mirror is a plain tab. Only tabs ending in " (Prumo)" are ever deleted,
 * cleared or written; any other name is refused before the first call.
 */
export async function writeMirrorTab(input: {
  sheetId: string;
  tabName: string;
  templateTab?: string;
  rows: string[][];
  token: string;
  fetch: FetchLike;
}): Promise<{ created: boolean; formattedFrom: string | null; rows: number }> {
  const { sheetId, tabName, templateTab, rows, token, fetch } = input;
  const label = tabName.slice(0, -MAXFIN_MIRROR_TAB_SUFFIX.length);
  if (!tabName.endsWith(MAXFIN_MIRROR_TAB_SUFFIX) || !label || label.trim() !== label) {
    throw new SheetMirrorError(`Refused to write "${tabName}": only tabs named "MMM (Prumo)" are written`);
  }
  if (templateTab !== undefined && (!templateTab || templateTab.endsWith(MAXFIN_MIRROR_TAB_SUFFIX))) {
    throw new SheetMirrorError(`Refused template "${templateTab}": the template must be the user's own month tab`);
  }
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const call = async (what: string, url: string, method: string, body?: unknown) => {
    const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new SheetMirrorError(`${what} failed (${response.status}): ${await googleReason(response)}`);
    return response.json();
  };

  const meta = (await call('Reading the tabs', `${SHEETS_API}/${sheetId}?fields=sheets.properties(sheetId,title,index)`, 'GET')) as {
    sheets?: Array<{ properties?: { sheetId?: number; title?: string; index?: number } }>;
  };
  const tabs = (meta.sheets ?? []).map((sheet) => sheet.properties ?? {});
  const mirror = tabs.find((tab) => tab.title === tabName);
  const template = templateTab ? tabs.find((tab) => tab.title === templateTab) : undefined;

  // The template counts only when it reads as a monthly tab (it has the "Descrição" header).
  let layout: TemplateLayout | null = null;
  if (template && typeof template.sheetId === 'number') {
    const values = (await call('Reading the template tab', `${SHEETS_API}/${sheetId}/values/${encodeURIComponent(tabRange(templateTab!))}`, 'GET')) as {
      values?: string[][];
    };
    const templateKinds = classifyMaxFinRows(values.values ?? []);
    if (templateKinds) layout = { sheetId: template.sheetId, index: template.index ?? 0, kinds: templateKinds };
  }

  let out = rows;
  if (layout) {
    out = alignHeader(rows, layout.kinds.indexOf('header'));
    const requests: unknown[] = [];
    let templateIndex = layout.index;
    if (mirror && typeof mirror.sheetId === 'number') {
      requests.push({ deleteSheet: { sheetId: mirror.sheetId } });
      // The requests run in order: a mirror before the template moves it one place to the left.
      if ((mirror.index ?? 0) < templateIndex) templateIndex -= 1;
    }
    const newSheetId = Math.max(0, ...tabs.map((tab) => tab.sheetId ?? 0)) + 1;
    requests.push(
      { duplicateSheet: { sourceSheetId: layout.sheetId, insertSheetIndex: templateIndex + 1, newSheetName: tabName, newSheetId } },
      ...rowFormatRequests(layout, out, newSheetId),
    );
    await call('Copying the template tab', `${SHEETS_API}/${sheetId}:batchUpdate`, 'POST', { requests });
  } else if (!mirror) {
    await call('Creating the tab', `${SHEETS_API}/${sheetId}:batchUpdate`, 'POST', {
      requests: [{ addSheet: { properties: { title: tabName } } }],
    });
  }
  const exists = Boolean(mirror);
  const formattedFrom = layout ? templateTab! : null;

  const range = tabRange(tabName);
  const encoded = encodeURIComponent(range);
  await call('Clearing the tab', `${SHEETS_API}/${sheetId}/values/${encoded}:clear`, 'POST', {});
  await call('Writing the tab', `${SHEETS_API}/${sheetId}/values/${encoded}?valueInputOption=USER_ENTERED`, 'PUT', {
    range,
    majorDimension: 'ROWS',
    values: out,
  });
  return { created: !exists, formattedFrom, rows: out.length };
}

interface TemplateLayout {
  sheetId: number;
  index: number;
  kinds: MaxFinRowKind[];
}

/** Puts the header of the mirror grid on `headerIndex`, the row of the template's header: title first, then blanks. */
function alignHeader(rows: string[][], headerIndex: number): string[][] {
  const current = findMaxFinHeaderIndex(rows);
  if (current < 0 || headerIndex < 0 || current === headerIndex) return rows;
  const body = rows.slice(current);
  if (headerIndex === 0) return body;
  const width = rows[current]?.length ?? 0;
  const blanks = Array.from({ length: headerIndex - 1 }, () => Array.from({ length: width }, () => ''));
  return [rows[0], ...blanks, ...body];
}

/**
 * The formatting of the new mirror tab (a copy of the template), row by row: no merges from the template body; the
 * title block and the header pasted whole (with their merges); each body row gets the format of the template row with
 * the same role and the same position within it (extra rows repeat the last one of that role); the rows below the grid
 * lose the template's format. Every destination is the new tab; the template is only a source.
 */
function rowFormatRequests(layout: TemplateLayout, rows: string[][], newSheetId: number): unknown[] {
  const header = layout.kinds.indexOf('header');
  const byKind = new Map<MaxFinRowKind, number[]>();
  layout.kinds.forEach((kind, index) => byKind.set(kind, [...(byKind.get(kind) ?? []), index]));
  const rowRange = (sheetId: number, start: number, end = start + 1) => ({ sheetId, startRowIndex: start, endRowIndex: end });

  const requests: unknown[] = [
    { unmergeCells: { range: { sheetId: newSheetId } } },
    {
      copyPaste: {
        source: rowRange(layout.sheetId, 0, header + 1),
        destination: rowRange(newSheetId, 0, header + 1),
        pasteType: 'PASTE_NORMAL',
      },
    },
  ];
  const mirrorKinds = classifyMaxFinRows(rows) ?? [];
  const seen = new Map<MaxFinRowKind, number>();
  mirrorKinds.forEach((kind, index) => {
    if (index <= header) return;
    const position = seen.get(kind) ?? 0;
    seen.set(kind, position + 1);
    const samples = byKind.get(kind);
    if (!samples || samples.length === 0) return;
    const source = samples[Math.min(position, samples.length - 1)];
    requests.push({ copyPaste: { source: rowRange(layout.sheetId, source), destination: rowRange(newSheetId, index), pasteType: 'PASTE_FORMAT' } });
  });
  requests.push({ repeatCell: { range: { sheetId: newSheetId, startRowIndex: rows.length }, cell: {}, fields: 'userEnteredFormat' } });
  return requests;
}
