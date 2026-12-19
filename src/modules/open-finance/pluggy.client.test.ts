import { describe, expect, it, vi } from 'vitest';

import { createPluggyClient, PluggyError } from './pluggy.client.js';

// Every answer below is invented: no real item, account, transaction or key.
const CLIENT_ID = 'cid-inventado-0001';
const CLIENT_SECRET = 'pluggy_sk_segredo_inventado_que_nunca_pode_aparecer';
const API_KEY = 'jwt.inventado.apikey';
const ITEM = 'aaaaaaaa-0000-4000-8000-000000000001';
const ACC = 'bbbbbbbb-0000-4000-8000-000000000001';

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A fake fetch answering by path; records every call. */
function fakeFetch(routes: (call: Call) => Response) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return routes(call);
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function authOk(call: Call): Response | null {
  return call.url === 'https://api.pluggy.ai/auth' ? json(200, { apiKey: API_KEY }) : null;
}

const account = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  itemId: ITEM,
  type: 'BANK',
  subtype: 'CHECKING_ACCOUNT',
  name: 'Conta Inventada',
  marketingName: 'Conta Corrente Inventada',
  number: '0001/99999-0',
  balance: 1234.56,
  currencyCode: 'BRL',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

const transaction = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  accountId: ACC,
  description: 'PIX ENVIADO FULANO INVENTADO',
  descriptionRaw: null,
  amount: -42.5,
  date: '2026-11-20T00:00:00.000Z',
  type: 'DEBIT',
  status: 'POSTED',
  currencyCode: 'BRL',
  category: 'Transfer - PIX',
  ...extra,
});

describe('createPluggyClient', () => {
  it('trades the keys for an API key once and sends it as X-API-KEY on every read', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      if (call.url.startsWith('https://api.pluggy.ai/accounts')) {
        return json(200, { page: 1, total: 1, totalPages: 1, results: [account(ACC)] });
      }
      return json(200, { results: [], next: null });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    await client.listAccounts(ITEM);
    await client.listAccounts(ITEM);
    await client.listTransactions(ACC, { from: '2026-10-27', to: '2026-11-26' });

    const auth = calls.filter((c) => c.url === 'https://api.pluggy.ai/auth');
    expect(auth).toHaveLength(1);
    expect(auth[0].method).toBe('POST');
    expect(JSON.parse(auth[0].body!)).toEqual({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });

    const reads = calls.filter((c) => c.url !== 'https://api.pluggy.ai/auth');
    expect(reads).toHaveLength(3);
    for (const read of reads) {
      expect(read.headers['x-api-key']).toBe(API_KEY);
      expect(read.url).not.toContain(CLIENT_SECRET);
      expect(read.url).not.toContain(API_KEY);
    }
  });

  it('lists the accounts of an item, following page/totalPages, and keeps only the fields the preview needs', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      const page = new URL(call.url).searchParams.get('page');
      if (page === '1') return json(200, { page: 1, total: 2, totalPages: 2, results: [account(ACC)] });
      return json(200, {
        page: 2,
        total: 2,
        totalPages: 2,
        results: [account('bbbbbbbb-0000-4000-8000-000000000002', { type: 'CREDIT', subtype: 'CREDIT_CARD', number: 'xxxx0000', balance: 300 })],
      });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const accounts = await client.listAccounts(ITEM);

    const reads = calls.filter((c) => c.url.startsWith('https://api.pluggy.ai/accounts'));
    expect(reads).toHaveLength(2);
    expect(new URL(reads[0].url).searchParams.get('itemId')).toBe(ITEM);
    expect(accounts).toEqual([
      {
        id: ACC,
        itemId: ITEM,
        type: 'BANK',
        subtype: 'CHECKING_ACCOUNT',
        name: 'Conta Inventada',
        marketingName: 'Conta Corrente Inventada',
        number: '0001/99999-0',
        balance: 1234.56,
        currencyCode: 'BRL',
      },
      {
        id: 'bbbbbbbb-0000-4000-8000-000000000002',
        itemId: ITEM,
        type: 'CREDIT',
        subtype: 'CREDIT_CARD',
        name: 'Conta Inventada',
        marketingName: 'Conta Corrente Inventada',
        number: 'xxxx0000',
        balance: 300,
        currencyCode: 'BRL',
      },
    ]);
  });

  it('lists transactions through /v2/transactions with dateFrom/dateTo and follows the next cursor until null', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      const after = new URL(call.url).searchParams.get('after');
      if (!after) {
        return json(200, { results: [transaction('t-1')], next: `?accountId=${ACC}&after=cursor%2Binventado` });
      }
      return json(200, {
        results: [transaction('t-2', { amount: 1500, type: 'CREDIT', date: '2026-11-21T00:00:00.000Z', status: 'PENDING' })],
        next: null,
      });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const transactions = await client.listTransactions(ACC, { from: '2026-10-27', to: '2026-11-26' });

    const reads = calls.filter((c) => c.url.includes('/v2/transactions'));
    expect(reads).toHaveLength(2);
    const first = new URL(reads[0].url);
    expect(first.pathname).toBe('/v2/transactions');
    expect(first.searchParams.get('accountId')).toBe(ACC);
    expect(first.searchParams.get('dateFrom')).toBe('2026-10-27');
    expect(first.searchParams.get('dateTo')).toBe('2026-11-26');
    expect(new URL(reads[1].url).searchParams.get('after')).toBe('cursor+inventado');
    expect(transactions).toEqual([
      { id: 't-1', accountId: ACC, date: '2026-11-20', description: 'PIX ENVIADO FULANO INVENTADO', amount: -42.5, type: 'DEBIT', status: 'POSTED' },
      { id: 't-2', accountId: ACC, date: '2026-11-21', description: 'PIX ENVIADO FULANO INVENTADO', amount: 1500, type: 'CREDIT', status: 'PENDING' },
    ]);
  });

  it('reads the installment of a card purchase from creditCardMetadata (number, total and the bill month); 1x purchases carry none', async () => {
    const { fn } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      return json(200, {
        results: [
          transaction('t-1', { creditCardMetadata: { installmentNumber: 3, totalInstallments: 10, billForecastDate: '2027-01', purchaseDate: '2026-10-05T12:00:00.000Z' } }),
          transaction('t-2', { creditCardMetadata: { totalInstallments: 1, installmentNumber: 1, billForecastDate: '2027-01' } }),
          transaction('t-3', { creditCardMetadata: { installmentNumber: 2, totalInstallments: 4, billForecastDate: 'janeiro' } }),
          transaction('t-4', { creditCardMetadata: { installmentNumber: 5, totalInstallments: 4, billForecastDate: '2027-01' } }),
          transaction('t-5', { creditCardMetadata: { installmentNumber: 1, totalInstallments: 2, billForecastDate: '2027-02-09' } }),
        ],
        next: null,
      });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const [t1, t2, t3, t4, t5] = await client.listTransactions(ACC, { from: '2026-10-27', to: '2027-11-26' });
    expect(t1.installment).toEqual({ number: 3, total: 10, billMonth: '2027-01' });
    expect(t2.installment).toBeUndefined();
    expect(t3.installment).toEqual({ number: 2, total: 4, billMonth: null });
    expect(t4.installment).toBeUndefined();
    expect(t5.installment).toEqual({ number: 1, total: 2, billMonth: '2027-02' });
  });

  it('P50 02: reads the instant of a card line when it has a time, and the total, purchase day and card ending of creditCardMetadata', async () => {
    const { fn } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      return json(200, {
        results: [
          // 22:30 in Sao Paulo on 02/12 is already 03/12 in UTC.
          transaction('t-1', { date: '2026-12-03T01:30:00.000Z', creditCardMetadata: { totalAmount: 84.9, purchaseDate: '2026-12-03T01:30:00.000Z', cardNumber: '5555 **** **** 4321' } }),
          // Only the day (midnight UTC): no instant.
          transaction('t-2', { date: '2026-12-02T00:00:00.000Z', creditCardMetadata: { cardNumber: 'abc' } }),
          transaction('t-3', { date: '2026-12-02' }),
        ],
        next: null,
      });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const [t1, t2, t3] = await client.listTransactions(ACC, { from: '2026-12-01', to: '2026-12-03' });
    expect(t1).toMatchObject({ date: '2026-12-03', at: '2026-12-03T01:30:00.000Z', card: { totalAmount: 84.9, purchaseDate: '2026-12-02', cardLast4: '4321' } });
    expect(t2.at).toBeUndefined();
    expect(t2.card).toBeUndefined();
    expect(t3.at).toBeUndefined();
  });

  it('stops following a cursor that never ends instead of looping forever', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      return json(200, { results: [transaction(`t-${calls.length}`)], next: `?accountId=${ACC}&after=sempre` });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn, maxPages: 5 });

    await expect(client.listTransactions(ACC, { from: '2026-10-27', to: '2026-11-26' })).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    expect(calls.filter((c) => c.url.includes('/v2/transactions'))).toHaveLength(5);
  });

  it('without the keys it fails as not configured and calls nothing', async () => {
    const { fn, calls } = fakeFetch(() => json(200, {}));
    const client = createPluggyClient({ clientId: undefined, clientSecret: '  ', fetch: fn });

    await expect(client.listAccounts(ITEM)).rejects.toMatchObject({ kind: 'not_configured' });
    expect(calls).toHaveLength(0);
  });

  it('wrong keys fail as auth, without the secret in the error, and are not retried on the next read', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (call.url === 'https://api.pluggy.ai/auth') {
        return json(401, { message: `invalid secret ${CLIENT_SECRET}`, codeDescription: 'CLIENT_SECRET_EXPIRED' });
      }
      return json(200, { results: [] });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const error = await client.listAccounts(ITEM).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PluggyError);
    expect(error).toMatchObject({ kind: 'auth', status: 401 });
    expect(JSON.stringify(error)).not.toContain(CLIENT_SECRET);
    expect(String((error as Error).message)).not.toContain(CLIENT_SECRET);

    await expect(client.listAccounts(ITEM)).rejects.toMatchObject({ kind: 'auth' });
    expect(calls.filter((c) => c.url === 'https://api.pluggy.ai/auth')).toHaveLength(1);
  });

  it('an HTTP error on a read fails as http with the status only', async () => {
    const { fn } = fakeFetch((call) => authOk(call) ?? json(500, { message: 'boom' }));
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    await expect(client.listAccounts(ITEM)).rejects.toMatchObject({ kind: 'http', status: 500 });
  });

  it('checkCredentials answers ok when the keys are accepted and refused when Pluggy turns them down', async () => {
    const ok = fakeFetch((call) => authOk(call) ?? json(404, {}));
    await expect(createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: ok.fn }).checkCredentials()).resolves.toBe('ok');
    expect(ok.calls).toHaveLength(1);

    const refused = fakeFetch(() => json(401, { codeDescription: 'CLIENT_SECRET_EXPIRED' }));
    await expect(createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: refused.fn }).checkCredentials()).resolves.toBe('refused');

    const down = fakeFetch(() => json(503, {}));
    await expect(createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: down.fn }).checkCredentials()).rejects.toMatchObject({ kind: 'http', status: 503 });
  });

  it('getItem reads the status of a connection (GET /items/:id) with the consent end, if any', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      return json(200, {
        id: ITEM,
        status: 'LOGIN_ERROR',
        executionStatus: 'USER_AUTHORIZATION_EXPIRED',
        consentExpiresAt: '2027-11-26T00:00:00.000Z',
        connector: { id: 200, name: 'Banco Inventado' },
      });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    await expect(client.getItem(ITEM)).resolves.toEqual({
      id: ITEM,
      status: 'LOGIN_ERROR',
      executionStatus: 'USER_AUTHORIZATION_EXPIRED',
      consentExpiresAt: '2027-11-26T00:00:00.000Z',
      connectorName: 'Banco Inventado',
      lastUpdatedAt: null,
    });
    expect(new URL(calls[1].url).pathname).toBe(`/items/${ITEM}`);
  });

  it('P50 08: getItem also gives when the bank data was last updated (lastUpdatedAt), null when Pluggy sends none', async () => {
    const answers = [
      { id: ITEM, status: 'UPDATED', executionStatus: 'SUCCESS', lastUpdatedAt: '2026-12-19T09:12:00.000Z', updatedAt: '2026-12-19T09:13:00.000Z' },
      { id: ITEM, status: 'UPDATED', executionStatus: 'SUCCESS' },
    ];
    const { fn } = fakeFetch((call) => authOk(call) ?? json(200, answers.shift()));
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    expect((await client.getItem(ITEM)).lastUpdatedAt).toBe('2026-12-19T09:12:00.000Z');
    expect((await client.getItem(ITEM)).lastUpdatedAt).toBeNull();
  });

  it('listInvestments reads every page of GET /investments?itemId= and keeps what the comparison needs', async () => {
    const inv = (id: string, extra: Record<string, unknown> = {}) => ({
      id, itemId: ITEM, name: 'Fundo Exemplo', code: 'EXMP11', isin: 'BREXMPCTF000', type: 'EQUITY', subtype: 'REAL_ESTATE_FUND',
      balance: 1012.5, amount: 1020, quantity: 10, value: 101.25, date: '2026-11-26T00:00:00.000Z', dueDate: null, status: 'ACTIVE', ...extra,
    });
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      const page = new URL(call.url).searchParams.get('page');
      return page === '1'
        ? json(200, { page: 1, total: 2, totalPages: 2, results: [inv('i-1')] })
        : json(200, { page: 2, total: 2, totalPages: 2, results: [inv('i-2', { code: null, type: 'FIXED_INCOME', subtype: 'LCA', quantity: null, value: null, name: 'LCA Exemplo', amount: null, issuer: 'Banco Inventado', dueDate: '2027-06-01T00:00:00.000Z' })] });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const list = await client.listInvestments(ITEM);

    expect(new URL(calls[1].url).pathname).toBe('/investments');
    expect(new URL(calls[1].url).searchParams.get('itemId')).toBe(ITEM);
    expect(list).toEqual([
      { id: 'i-1', name: 'Fundo Exemplo', code: 'EXMP11', type: 'EQUITY', subtype: 'REAL_ESTATE_FUND', balance: 1012.5, grossAmount: 1020, issuer: null, quantity: 10, value: 101.25, date: '2026-11-26', dueDate: null, status: 'ACTIVE' },
      { id: 'i-2', name: 'LCA Exemplo', code: null, type: 'FIXED_INCOME', subtype: 'LCA', balance: 1012.5, grossAmount: null, issuer: 'Banco Inventado', quantity: null, value: null, date: '2026-11-26', dueDate: '2027-06-01', status: 'ACTIVE' },
    ]);
  });

  it('listBills reads every page of GET /bills?accountId= (due day, closing day, total)', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      const page = new URL(call.url).searchParams.get('page');
      return page === '1'
        ? json(200, { page: 1, total: 2, totalPages: 2, results: [{ id: 'b-1', dueDate: '2026-11-08T00:00:00.000Z', billClosingDate: '2026-11-01T00:00:00.000Z', totalAmount: 1234.56, totalAmountCurrencyCode: 'BRL', minimumPaymentAmount: 300 }] })
        : json(200, { page: 2, total: 2, totalPages: 2, results: [{ id: 'b-2', dueDate: '2026-10-08T00:00:00.000Z', billClosingDate: null, totalAmount: 98.7 }] });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const bills = await client.listBills(ACC);

    expect(new URL(calls[1].url).pathname).toBe('/bills');
    expect(new URL(calls[1].url).searchParams.get('accountId')).toBe(ACC);
    expect(bills).toEqual([
      { id: 'b-1', dueDate: '2026-11-08', closingDate: '2026-11-01', totalAmount: 1234.56 },
      { id: 'b-2', dueDate: '2026-10-08', closingDate: null, totalAmount: 98.7 },
    ]);
  });

  it('listCards reads the credit data of the card accounts of an item', async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (authOk(call)) return authOk(call)!;
      return json(200, {
        page: 1, total: 1, totalPages: 1,
        results: [account(ACC, { type: 'CREDIT', subtype: 'CREDIT_CARD', balance: 1234.5, creditData: { balanceCloseDate: '2026-12-01T00:00:00.000Z', balanceDueDate: '2026-12-08T00:00:00.000Z', creditLimit: 5000, availableCreditLimit: 3765.5, minimumPayment: 200 } })],
      });
    });
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    const cards = await client.listCards(ITEM);

    expect(new URL(calls[1].url).searchParams.get('type')).toBe('CREDIT');
    expect(cards).toEqual([{ id: ACC, balance: 1234.5, closeDate: '2026-12-01', dueDate: '2026-12-08', creditLimit: 5000, availableCreditLimit: 3765.5, minimumPayment: 200 }]);
  });

  it('a network failure fails as network', async () => {
    const fn = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const client = createPluggyClient({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, fetch: fn });

    await expect(client.listAccounts(ITEM)).rejects.toMatchObject({ kind: 'network' });
  });
});
