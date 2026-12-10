/**
 * Client of brapi.dev (P21 L2): closing quotes, ONE request per ticker (`/quote/<TICKER>`, reading results[0], as the Rende does in production: the
 * free plan takes one asset per request), at most 3 at the same time, each with its own timeout.
 *
 * The token (BRAPI_TOKEN) goes only in the Authorization header. It is never put in the URL, never logged, never part
 * of a warning: failures are reported with fixed texts and, at most, the HTTP status. The client never throws for a
 * network, timeout, HTTP or parsing problem: it returns warnings, and the caller keeps whatever it already has.
 * `fetch` is injectable so tests never touch the network.
 */
import { saoPauloToday } from '../../../shared/utils/sao-paulo-today.js';

export interface FetchedQuote {
  ticker: string;
  /** 'YYYY-MM-DD' of the quote. */
  date: string;
  /** Reais per unit. */
  close: number;
}

export interface QuotesResult {
  quotes: FetchedQuote[];
  warnings: string[];
}

export interface IndexHistoryResult {
  /** One close a day, by date ascending. */
  closes: Array<{ date: string; close: number }>;
  warnings: string[];
}

export interface BrapiClient {
  fetchQuotes(tickers: readonly string[]): Promise<QuotesResult>;
  /**
   * Carteira L14: the daily closes of the IBOV (^BVSP) from `from` to `to`, with the smallest range of brapi that covers
   * the window. A range the plan refuses falls back to the shorter ones, with a warning that the history was cut.
   */
  fetchIndexHistory(from: string, to: string): Promise<IndexHistoryResult>;
  /**
   * P43 L2: the quote of each coin in reais (`/api/v2/crypto?coin=BTC&currency=BRL`), one request per coin: a wrong code
   * makes brapi answer 400 for the whole request, and the free plan takes one asset per request. `ticker` of a quote is
   * the coin code. Same rules as fetchQuotes: warnings, never a throw.
   */
  fetchCryptoQuotes(coins: readonly string[]): Promise<QuotesResult>;
}

/** Ranges of brapi and the days each covers, shortest first. */
const RANGES: ReadonlyArray<[string, number]> = [
  ['5d', 5],
  ['1mo', 28],
  ['3mo', 89],
  ['6mo', 180],
  ['1y', 364],
  ['2y', 729],
  ['5y', 1824],
  ['10y', 3649],
  ['max', Number.POSITIVE_INFINITY],
];
const IBOV_PATH = '%5EBVSP';
const COIN = /^[A-Z0-9]{2,10}$/;

export interface BrapiOptions {
  token: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** 'YYYY-MM-DD' used when the answer carries no time for a quote. */
  today?: () => string;
  baseUrl?: string;
  /** The crypto endpoint (brapi v2). */
  cryptoUrl?: string;
  /** Waits between retries after HTTP 429 (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
}

const TICKER = /^[A-Z0-9]{1,12}$/;
const MAX_IN_FLIGHT = 3;
/** HTTP 429 (rate limit): wait and ask again, up to 3 times; a Retry-After in seconds wins, capped at 30 s. */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const MAX_RETRY_AFTER_MS = 30_000;

function retryAfterMs(response: Response, fallback: number): number {
  const value = Number(response.headers?.get?.('retry-after'));
  return Number.isFinite(value) && value > 0 ? Math.min(value * 1000, MAX_RETRY_AFTER_MS) : fallback;
}

/** The Sao Paulo day of a crypto quote: a late evening in Brasilia is already the next day in UTC. */
function saoPauloDayOfTime(value: unknown): string | null {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value * 1000 : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? saoPauloToday(new Date(ms)) : null;
}

function dayOfTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value * 1000).toISOString().slice(0, 10);
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10);
  }
  return null;
}

export function createBrapiClient(options: BrapiOptions): BrapiClient {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const baseUrl = options.baseUrl ?? 'https://brapi.dev/api/quote';
  const cryptoUrl = options.cryptoUrl ?? 'https://brapi.dev/api/v2/crypto';
  const today = options.today ?? (() => saoPauloToday());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function fetchOne(ticker: string): Promise<{ quote?: FetchedQuote; warning?: string }> {
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), timeoutMs); // per request: restarted for each retry
    try {
      let response = await doFetch(`${baseUrl}/${ticker}`, {
        headers: { Authorization: `Bearer ${options.token!.trim()}`, Accept: 'application/json' },
        signal: controller.signal,
      });
      for (const delay of RETRY_DELAYS_MS) {
        if (response.status !== 429) break;
        clearTimeout(timer);
        await sleep(retryAfterMs(response, delay));
        timer = setTimeout(() => controller.abort(), timeoutMs);
        response = await doFetch(`${baseUrl}/${ticker}`, {
          headers: { Authorization: `Bearer ${options.token!.trim()}`, Accept: 'application/json' },
          signal: controller.signal,
        });
      }
      if (!response.ok) return { warning: `brapi answered HTTP ${response.status} for ${ticker}: quote not updated` };
      const body = (await response.json()) as { results?: unknown } | null;
      const results = body?.results;
      if (!Array.isArray(results)) return { warning: `brapi answered in an unexpected format for ${ticker}: quote not updated` };
      const item = results[0] as Record<string, unknown> | undefined; // as the Rende does: results[0]
      if (!item) return { warning: `No quote returned for ${ticker}` };
      const price = item.regularMarketPrice;
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return { warning: `No usable price for ${ticker}` };
      return { quote: { ticker, date: dayOfTime(item.regularMarketTime) ?? today(), close: price } };
    } catch {
      return { warning: `brapi unavailable (${controller.signal.aborted ? 'timeout' : 'network error'}) for ${ticker}: quote not updated` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** One coin: HTTP 429 retried as for the tickers; any other problem is a warning that names only the coin. */
  async function fetchCoin(coin: string): Promise<{ quote?: FetchedQuote; warning?: string }> {
    const url = `${cryptoUrl}?coin=${coin}&currency=BRL`;
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), timeoutMs);
    const ask = () => doFetch(url, { headers: { Authorization: `Bearer ${options.token!.trim()}`, Accept: 'application/json' }, signal: controller.signal });
    try {
      let response = await ask();
      for (const delay of RETRY_DELAYS_MS) {
        if (response.status !== 429) break;
        clearTimeout(timer);
        await sleep(retryAfterMs(response, delay));
        timer = setTimeout(() => controller.abort(), timeoutMs);
        response = await ask();
      }
      if (!response.ok) return { warning: `brapi answered HTTP ${response.status} for ${coin}: quote not updated` };
      const body = (await response.json()) as { coins?: unknown } | null;
      if (!Array.isArray(body?.coins)) return { warning: `brapi answered in an unexpected format for ${coin}: quote not updated` };
      const item = body!.coins.find((c) => (c as Record<string, unknown> | null)?.coin === coin) as Record<string, unknown> | undefined ?? (body!.coins[0] as Record<string, unknown> | undefined);
      if (!item) return { warning: `No quote returned for ${coin}` };
      const price = item.regularMarketPrice;
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return { warning: `No usable price for ${coin}` };
      return { quote: { ticker: coin, date: saoPauloDayOfTime(item.regularMarketTime) ?? today(), close: price } };
    } catch {
      return { warning: `brapi unavailable (${controller.signal.aborted ? 'timeout' : 'network error'}) for ${coin}: quote not updated` };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchRange(range: string): Promise<{ ok: true; closes: Array<{ date: string; close: number }> } | { ok: false; status: number | null; warning: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(`${baseUrl}/${IBOV_PATH}?range=${range}&interval=1d`, {
        headers: { Authorization: `Bearer ${options.token!.trim()}`, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return { ok: false, status: response.status, warning: `brapi answered HTTP ${response.status} for the IBOV: history not updated` };
      const body = (await response.json()) as { results?: unknown } | null;
      const item = Array.isArray(body?.results) ? (body!.results[0] as Record<string, unknown> | undefined) : undefined;
      if (!item) return { ok: false, status: null, warning: 'brapi answered in an unexpected format for the IBOV: history not updated' };
      const byDay = new Map<string, number>();
      const rows = Array.isArray(item.historicalDataPrice) ? (item.historicalDataPrice as Array<Record<string, unknown>>) : [];
      for (const row of rows) {
        const date = dayOfTime(row?.date);
        const close = row?.close;
        if (date && typeof close === 'number' && Number.isFinite(close) && close > 0) byDay.set(date, close);
      }
      const price = item.regularMarketPrice;
      if (typeof price === 'number' && Number.isFinite(price) && price > 0) byDay.set(dayOfTime(item.regularMarketTime) ?? today(), price);
      return { ok: true, closes: [...byDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, close]) => ({ date, close })) };
    } catch {
      return { ok: false, status: null, warning: `brapi unavailable (${controller.signal.aborted ? 'timeout' : 'network error'}) for the IBOV: history not updated` };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async fetchIndexHistory(from, to) {
      if (!options.token || options.token.trim() === '') return { closes: [], warnings: ['BRAPI_TOKEN is not set: IBOV skipped'] };
      const days = Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000));
      const start = RANGES.findIndex(([, covers]) => covers >= days);
      // From the range that covers the window down to the shortest that still might answer: a plan may refuse long ones.
      for (let i = start; i >= 0; i--) {
        const range = RANGES[i]![0];
        const got = await fetchRange(range);
        if (got.ok) {
          const warnings = i === start ? [] : [`brapi refused the longer ranges: IBOV history cut to ${range}`];
          return { closes: got.closes, warnings };
        }
        // Only a refusal of the plan (HTTP 400, 401, 402, 403) is worth a shorter range; anything else stops here.
        if (got.status === null || ![400, 401, 402, 403].includes(got.status)) return { closes: [], warnings: [got.warning] };
        if (i === 0) return { closes: [], warnings: [got.warning] };
      }
      return { closes: [], warnings: [] };
    },

    async fetchCryptoQuotes(requested) {
      const warnings: string[] = [];
      const wanted = [...new Set(requested.map((c) => c.trim().toUpperCase()).filter((c) => c.length > 0))];
      if (wanted.length === 0) return { quotes: [], warnings };
      if (!options.token || options.token.trim() === '') return { quotes: [], warnings: ['BRAPI_TOKEN is not set: quotes skipped'] };
      const valid = wanted.filter((c) => COIN.test(c));
      for (const c of wanted) if (!COIN.test(c)) warnings.push('Ignored a malformed coin code');
      const outcomes = new Array<{ quote?: FetchedQuote; warning?: string }>(valid.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < valid.length) {
          const i = next++;
          outcomes[i] = await fetchCoin(valid[i]!);
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, valid.length) }, worker));
      const quotes: FetchedQuote[] = [];
      for (const o of outcomes) {
        if (o?.quote) quotes.push(o.quote);
        if (o?.warning) warnings.push(o.warning);
      }
      return { quotes, warnings };
    },

    async fetchQuotes(requested) {
      const warnings: string[] = [];
      const wanted = [...new Set(requested.map((t) => t.trim().toUpperCase()).filter((t) => t.length > 0))];
      if (wanted.length === 0) return { quotes: [], warnings };
      if (!options.token || options.token.trim() === '') {
        return { quotes: [], warnings: ['BRAPI_TOKEN is not set: quotes skipped'] };
      }
      const valid = wanted.filter((t) => TICKER.test(t));
      for (const t of wanted) if (!TICKER.test(t)) warnings.push('Ignored a malformed ticker');
      if (valid.length === 0) return { quotes: [], warnings };

      // One request per ticker (the free plan takes one asset per request), at most MAX_IN_FLIGHT at a time. A failure
      // is a warning about that ticker only and never stops the others. Results keep the order of the request.
      const outcomes = new Array<{ quote?: FetchedQuote; warning?: string }>(valid.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < valid.length) {
          const i = next++;
          outcomes[i] = await fetchOne(valid[i]!);
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, valid.length) }, worker));
      const quotes: FetchedQuote[] = [];
      for (const o of outcomes) {
        if (o?.quote) quotes.push(o.quote);
        if (o?.warning) warnings.push(o.warning);
      }
      return { quotes, warnings };
    },
  };
}
