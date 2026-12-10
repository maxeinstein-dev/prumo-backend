import { describe, expect, it, vi } from 'vitest';
import { createBcbClient } from './bcb.client.js';
import { createBrapiClient } from './brapi.client.js';

// Invented tokens, tickers and recorded answers in the real shape of each service.
const TOKEN = 'tok-invented-123456';
const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
const asFetch = (f: unknown) => f as unknown as typeof fetch;

describe('brapi client: crypto quotes in reais (P43 L2)', () => {
  const coin = (code: string, price: unknown, time: unknown = '2026-12-09T20:07:49.000Z') =>
    json({ coins: [{ coin: code, currency: 'BRL', regularMarketPrice: price, regularMarketTime: time }], requestedAt: '2026-12-09T20:08:00.000Z', took: '1ms' });
  const byCoin = (table: Record<string, () => Response | Promise<Response>>) =>
    vi.fn(async (url: string) => table[new URL(url).searchParams.get('coin')!]!());

  it('asks /api/v2/crypto one coin per request, in BRL, the token only in the Authorization header', async () => {
    const fetchFn = byCoin({ BTC: () => coin('BTC', 500000), ETH: () => coin('ETH', 15000.5) });
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), today: () => '2026-12-10' }).fetchCryptoQuotes(['btc', 'ETH', 'BTC']);
    const calls = fetchFn.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map((c) => c[0]).sort()).toEqual([
      'https://brapi.dev/api/v2/crypto?coin=BTC&currency=BRL',
      'https://brapi.dev/api/v2/crypto?coin=ETH&currency=BRL',
    ]);
    for (const [url, init] of calls) {
      expect(url).not.toContain(TOKEN);
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(r.warnings).toEqual([]);
    expect(r.quotes).toEqual([
      { ticker: 'BTC', date: '2026-12-09', close: 500000 },
      { ticker: 'ETH', date: '2026-12-09', close: 15000.5 },
    ]);
  });

  it('a coin that fails is a warning about it only: no throw, the other coins are kept, no token in the text', async () => {
    const fetchFn = byCoin({ BTC: () => json({}, 403), ETH: () => coin('ETH', 15000) });
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchCryptoQuotes(['BTC', 'ETH']);
    expect(r.quotes.map((q) => q.ticker)).toEqual(['ETH']);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('HTTP 403');
    expect(r.warnings[0]).not.toContain(TOKEN);
  });

  it.each([
    ['no coins in the answer', json({ coins: [] })],
    ['an answer in another format', json({ foo: 1 })],
    ['a price that is zero', coin('BTC', 0)],
    ['a price that is not a number', coin('BTC', 'x')],
  ])('%s is a warning and no quote', async (_label, answer) => {
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(vi.fn(async () => answer)) }).fetchCryptoQuotes(['BTC']);
    expect(r.quotes).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });

  it('the day of a coin quote is the day in Sao Paulo: 23:00 in Brasilia of the 9th is already the 10th in UTC', async () => {
    const fetchFn = byCoin({ BTC: () => coin('BTC', 500000, '2026-12-10T02:00:00.000Z') });
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchCryptoQuotes(['BTC']);
    expect(r.quotes[0]!.date).toBe('2026-12-09');
    const unix = byCoin({ BTC: () => coin('BTC', 500000, Date.parse('2026-12-10T02:00:00Z') / 1000) });
    expect((await createBrapiClient({ token: TOKEN, fetch: asFetch(unix) }).fetchCryptoQuotes(['BTC'])).quotes[0]!.date).toBe('2026-12-09');
  });

  it('a network failure is a warning, never a throw', async () => {
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(vi.fn(async () => { throw new Error('boom'); })) }).fetchCryptoQuotes(['BTC']);
    expect(r.quotes).toEqual([]);
    expect(r.warnings[0]).toMatch(/unavailable/);
  });

  it('without a token nothing is asked, and a malformed code is ignored', async () => {
    const fetchFn = vi.fn();
    const none = await createBrapiClient({ token: undefined, fetch: asFetch(fetchFn) }).fetchCryptoQuotes(['BTC']);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(none.warnings[0]).toMatch(/BRAPI_TOKEN/);
    const bad = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchCryptoQuotes(['BT C?']);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(bad.warnings).toEqual(['Ignored a malformed coin code']);
  });
});

describe('brapi client (one request per ticker, like the Rende)', () => {
  const one = (symbol: string, price: unknown, time: unknown = '2026-11-25T20:07:49.000Z') =>
    json({ results: [{ symbol, regularMarketPrice: price, regularMarketTime: time, currency: 'BRL' }] });
  /** Answers by the ticker in the URL. */
  const byTicker = (table: Record<string, () => Response | Promise<Response>>) =>
    vi.fn(async (url: string) => table[url.split('/').pop()!]!());

  it('makes ONE request per ticker (never several in one URL), the token only in the Authorization header', async () => {
    const fetchFn = byTicker({
      TEST11: () => one('TEST11', 10.25),
      ABCD3: () => one('ABCD3', 33.1, 1795636800), // unix seconds
    });
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), today: () => '2026-11-26' }).fetchQuotes(['test11', 'ABCD3']);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const calls = fetchFn.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map((c) => c[0]).sort()).toEqual(['https://brapi.dev/api/quote/ABCD3', 'https://brapi.dev/api/quote/TEST11']);
    for (const [url, init] of calls) {
      expect(url).not.toContain(TOKEN);
      expect(url).not.toContain(',');
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(r.warnings).toEqual([]);
    expect(r.quotes).toEqual([
      { ticker: 'TEST11', date: '2026-11-25', close: 10.25 },
      { ticker: 'ABCD3', date: '2026-11-25', close: 33.1 },
    ]);
  });

  it('a ticker repeated in the list is asked once', async () => {
    const fetchFn = byTicker({ TEST11: () => one('TEST11', 10) });
    await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchQuotes(['TEST11', 'test11']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('the failure of one ticker is a warning about that ticker only; the others are kept', async () => {
    const fetchFn = byTicker({
      TEST11: () => one('TEST11', 10.25),
      ABCD3: () => json({ message: `bad ${TOKEN}` }, 404),
      ZZZZ3: () => {
        throw new Error(`connect ECONNRESET Bearer ${TOKEN}`);
      },
      NOPE4: () => json({ results: [] }),
      ZERO3: () => one('ZERO3', 0),
      TEXT3: () => one('TEXT3', 'oops'),
    });
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), today: () => '2026-11-26' }).fetchQuotes(['TEST11', 'ABCD3', 'ZZZZ3', 'NOPE4', 'ZERO3', 'TEXT3']);
    expect(r.quotes.map((q) => q.ticker)).toEqual(['TEST11']);
    expect(r.warnings).toHaveLength(5);
    for (const t of ['ABCD3', 'ZZZZ3', 'NOPE4', 'ZERO3', 'TEXT3']) expect(r.warnings.filter((w) => w.includes(t))).toHaveLength(1);
    expect(r.warnings.find((w) => w.includes('ABCD3'))).toContain('404');
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('HTTP 429 (rate limit) waits and asks again: a ticker that answers on the retry is kept with no warning', async () => {
    let calls = 0;
    const fetchFn = byTicker({
      TEST11: () => one('TEST11', 10.25),
      SLOW11: () => (++calls < 3 ? json({ message: 'Too many requests' }, 429) : one('SLOW11', 9.5)),
    });
    const sleep = vi.fn(async () => undefined);
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), sleep, today: () => '2026-11-26' }).fetchQuotes(['TEST11', 'SLOW11']);
    expect(r.quotes.map((q) => q.ticker).sort()).toEqual(['SLOW11', 'TEST11']);
    expect(r.warnings).toEqual([]);
    expect(calls).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('HTTP 429 that never clears gives up after 3 retries with one warning; other errors are never retried', async () => {
    let limited = 0;
    let gone = 0;
    const fetchFn = byTicker({
      LIMIT11: () => (limited++, json({}, 429)),
      GONE11: () => (gone++, json({}, 404)),
    });
    const sleep = vi.fn(async () => undefined);
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), sleep }).fetchQuotes(['LIMIT11', 'GONE11']);
    expect(limited).toBe(4);
    expect(gone).toBe(1);
    expect(r.warnings.filter((w) => w.includes('LIMIT11'))).toEqual(['brapi answered HTTP 429 for LIMIT11: quote not updated']);
  });

  it('never has more than 3 requests in flight at the same time, and still asks them all', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchFn = vi.fn(async (url: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((res) => setTimeout(res, 15));
      inFlight -= 1;
      const t = url.split('/').pop()!;
      return one(t, 5);
    });
    const tickers = ['AAAA3', 'BBBB3', 'CCCC3', 'DDDD3', 'EEEE3', 'FFFF3', 'GGGG3'];
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), today: () => '2026-11-26' }).fetchQuotes(tickers);
    expect(fetchFn).toHaveBeenCalledTimes(7);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(r.quotes.map((q) => q.ticker)).toEqual(tickers); // the order of the request is kept
  });

  it('without a token it makes no call and warns', async () => {
    const fetchFn = vi.fn();
    const r = await createBrapiClient({ token: undefined, fetch: asFetch(fetchFn) }).fetchQuotes(['TEST11']);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(r.quotes).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(/BRAPI_TOKEN/);
  });

  it('a blank token counts as no token', async () => {
    const fetchFn = vi.fn();
    const r = await createBrapiClient({ token: '   ', fetch: asFetch(fetchFn) }).fetchQuotes(['TEST11']);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(r.warnings).toHaveLength(1);
  });

  it('no tickers: no call, no warning', async () => {
    const fetchFn = vi.fn();
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchQuotes([]);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(r).toEqual({ quotes: [], warnings: [] });
  });

  it('a timeout is per call: the slow ticker becomes its own warning and the fast one is kept', async () => {
    const fetchFn = vi.fn((url: string, init: RequestInit) => {
      if (url.endsWith('/TEST11')) return Promise.resolve(one('TEST11', 10.25));
      return new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      });
    });
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), timeoutMs: 20, today: () => '2026-11-26' }).fetchQuotes(['TEST11', 'SLOW3']);
    expect(r.quotes.map((q) => q.ticker)).toEqual(['TEST11']);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/timeout.*SLOW3/i);
  });

  it('a close without a time takes the day of the run', async () => {
    const r = await createBrapiClient({
      token: TOKEN,
      fetch: asFetch(async () => json({ results: [{ symbol: 'TEST11', regularMarketPrice: 9.9 }] })),
      today: () => '2026-11-26',
    }).fetchQuotes(['TEST11']);
    expect(r.quotes).toEqual([{ ticker: 'TEST11', date: '2026-11-26', close: 9.9 }]);
  });

  it('rejects a malformed ticker without calling (never builds a URL from it)', async () => {
    const fetchFn = vi.fn();
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchQuotes(['../x?token=1']);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(r.warnings).toHaveLength(1);
  });

  it('a body that is not the expected shape is a warning for that ticker', async () => {
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(async () => json('<html>')) }).fetchQuotes(['TEST11']);
    expect(r.quotes).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('TEST11');
  });
});

describe('brapi client: IBOV history (carteira L14)', () => {
  const history = (rows: Array<[number, number]>, price = 151000, time: unknown = '2026-11-25T20:07:49.000Z') =>
    json({ results: [{ symbol: '^BVSP', regularMarketPrice: price, regularMarketTime: time, historicalDataPrice: rows.map(([date, close]) => ({ date, close, open: 1 })) }] });
  const unix = (d: string) => Date.parse(`${d}T13:00:00Z`) / 1000;

  it('asks the ^BVSP daily history with the smallest range that covers the window, the token only in the header', async () => {
    const fetchFn = vi.fn(async () => history([[unix('2026-11-21'), 150000], [unix('2026-11-24'), 150500]]));
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn), today: () => '2026-11-25' }).fetchIndexHistory('2026-11-21', '2026-11-25');
    const [url, init] = (fetchFn.mock.calls as unknown as Array<[string, RequestInit]>)[0]!;
    expect(url).toBe('https://brapi.dev/api/quote/%5EBVSP?range=5d&interval=1d');
    expect(url).not.toContain(TOKEN);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(r.warnings).toEqual([]);
    // the history and the price of the day, by date
    expect(r.closes).toEqual([
      { date: '2026-11-21', close: 150000 },
      { date: '2026-11-24', close: 150500 },
      { date: '2026-11-25', close: 151000 },
    ]);
  });

  it('a longer window takes a longer range', async () => {
    const fetchFn = vi.fn(async () => history([]));
    const client = createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) });
    await client.fetchIndexHistory('2025-03-04', '2026-11-25');
    await client.fetchIndexHistory('2026-09-01', '2026-11-25');
    const urls = (fetchFn.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    expect(urls[0]).toContain('range=2y');
    expect(urls[1]).toContain('range=3mo');
  });

  it('a range the plan refuses falls back to shorter ones and warns that the history was cut', async () => {
    const fetchFn = vi.fn(async (url: string) => (url.includes('range=3mo') ? history([[unix('2026-09-01'), 140000]]) : json({ error: true }, 403)));
    const r = await createBrapiClient({ token: TOKEN, fetch: asFetch(fetchFn) }).fetchIndexHistory('2025-03-04', '2026-11-25');
    const urls = (fetchFn.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    expect(urls.map((u) => /range=(\w+)/.exec(u)![1])).toEqual(['2y', '1y', '6mo', '3mo']);
    expect(r.closes[0]).toEqual({ date: '2026-09-01', close: 140000 });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/IBOV.*3mo/);
  });

  it('without a token, no call and a warning; a network failure is a warning, never a throw', async () => {
    const none = vi.fn();
    const r1 = await createBrapiClient({ token: undefined, fetch: asFetch(none) }).fetchIndexHistory('2026-11-01', '2026-11-25');
    expect(none).not.toHaveBeenCalled();
    expect(r1).toEqual({ closes: [], warnings: [expect.stringContaining('BRAPI_TOKEN')] });
    const r2 = await createBrapiClient({ token: TOKEN, fetch: asFetch(async () => { throw new Error('boom'); }) }).fetchIndexHistory('2026-11-01', '2026-11-25');
    expect(r2.closes).toEqual([]);
    expect(r2.warnings).toHaveLength(1);
    expect(r2.warnings[0]).not.toContain(TOKEN);
  });
});

describe('Banco Central (SGS) client', () => {
  it('asks the right series and period, and reads the recorded daily CDI (percent a day)', async () => {
    const fetchFn = vi.fn(async () => json([{ data: '02/11/2026', valor: '0.054266' }, { data: '03/11/2026', valor: '0.054266' }]));
    const r = await createBcbClient({ fetch: asFetch(fetchFn) }).fetchSeries('CDI', '2026-11-02', '2026-11-25');
    expect((fetchFn.mock.calls[0] as unknown[])[0]).toBe(
      'https://api.bcb.gov.br/dados/serie/bcdata.sgs.12/dados?formato=json&dataInicial=02/11/2026&dataFinal=25/11/2026',
    );
    expect(r.rates).toEqual([
      { date: '2026-11-02', value: 0.054266 },
      { date: '2026-11-03', value: 0.054266 },
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('Selic is series 11 and IPCA is 433', async () => {
    const fetchFn = vi.fn(async () => json([]));
    const c = createBcbClient({ fetch: asFetch(fetchFn) });
    await c.fetchSeries('SELIC', '2026-11-02', '2026-11-25');
    await c.fetchSeries('IPCA', '2026-01-01', '2026-11-25');
    expect(String((fetchFn.mock.calls[0] as unknown[])[0])).toContain('bcdata.sgs.11/');
    expect(String((fetchFn.mock.calls[1] as unknown[])[0])).toContain('bcdata.sgs.433/');
  });

  it('the monthly IPCA is dated on the 1st of the reference month, a negative month is kept', async () => {
    const r = await createBcbClient({
      fetch: asFetch(async () => json([{ data: '01/09/2026', valor: '-0.02' }, { data: '01/10/2026', valor: '0.44' }])),
    }).fetchSeries('IPCA', '2026-09-01', '2026-11-25');
    expect(r.rates).toEqual([
      { date: '2026-09-01', value: -0.02 },
      { date: '2026-10-01', value: 0.44 },
    ]);
  });

  it('an empty answer is not an error (nothing published in the period)', async () => {
    const r = await createBcbClient({ fetch: asFetch(async () => json([])) }).fetchSeries('CDI', '2026-11-25', '2026-11-25');
    expect(r).toEqual({ rates: [], warnings: [] });
  });

  it('the SGS answers 404 "Value(s) not found" for a period with nothing published yet: that is not a warning', async () => {
    const empty = { erro: { statusCode: 404, detail: 'br.gov.bcb.pec.sgs.comum.excecoes.SGSNegocioException: Value(s) not found' } };
    const r = await createBcbClient({ fetch: asFetch(async () => json(empty, 404)) }).fetchSeries('CDI', '2026-11-26', '2026-11-26');
    expect(r).toEqual({ rates: [], warnings: [] });
    const other = await createBcbClient({ fetch: asFetch(async () => json({ message: 'no such series' }, 404)) }).fetchSeries('CDI', '2026-11-26', '2026-11-26');
    expect(other.warnings.join(' ')).toContain('404');
  });

  it('network error, timeout and HTTP error become warnings, with no rates', async () => {
    const boom = await createBcbClient({
      fetch: asFetch(async () => {
        throw new Error('ECONNRESET');
      }),
    }).fetchSeries('CDI', '2026-11-02', '2026-11-25');
    expect(boom.rates).toEqual([]);
    expect(boom.warnings).toHaveLength(1);
    const http = await createBcbClient({ fetch: asFetch(async () => json({}, 503)) }).fetchSeries('CDI', '2026-11-02', '2026-11-25');
    expect(http.warnings.join(' ')).toContain('503');
    const slow = await createBcbClient({
      fetch: asFetch((_u: string, init: RequestInit) => new Promise<Response>((_a, rej) => init.signal?.addEventListener('abort', () => rej(new Error('x'))))),
      timeoutMs: 20,
    }).fetchSeries('CDI', '2026-11-02', '2026-11-25');
    expect(slow.rates).toEqual([]);
    expect(slow.warnings).toHaveLength(1);
  });

  it('skips malformed rows and warns once (bad date, text value)', async () => {
    const r = await createBcbClient({
      fetch: asFetch(async () => json([{ data: '2026-11-02', valor: '0.05' }, { data: '03/11/2026', valor: 'abc' }, { data: '04/11/2026', valor: '0.05' }])),
    }).fetchSeries('CDI', '2026-11-02', '2026-11-25');
    expect(r.rates).toEqual([{ date: '2026-11-04', value: 0.05 }]);
    expect(r.warnings).toHaveLength(1);
  });

  it('an answer that is not a list is a warning', async () => {
    const r = await createBcbClient({ fetch: asFetch(async () => json({ error: 'x' })) }).fetchSeries('CDI', '2026-11-02', '2026-11-25');
    expect(r.rates).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });
});
