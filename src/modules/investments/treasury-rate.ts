import { prisma } from '../../shared/db/prisma.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * Graham e Gordon, ticket 05: the real rate of the Tesouro IPCA+ (without coupons), kept one row a day. Source: the open
 * data of the Tesouro Transparente (no login), one csv with every bond since 2002. The bond read is the one maturing
 * closest to ten years ahead, at the rate the investor buys it. Nothing here throws.
 */

const URL_CSV =
  'https://www.tesourotransparente.gov.br/ckan/dataset/df56aa42-484a-4a59-8184-7676580c81e3/resource/796d2059-14e9-44e3-80c9-2d9e30b405c1/download/precotaxatesourodireto.csv';
/** Every day at 13:00 UTC (10:00 in Brasília): the file of the day before is out by then. */
export const TREASURY_RATE_CRON = '0 13 * * *';
/** A long weekend leaves three days without a new rate. */
const MAX_AGE_MS = 4 * 86_400_000;
const TIMEOUT_MS = 120_000;
const YEARS_AHEAD = 10;

export interface TreasuryRealRate {
  /** 'YYYY-MM-DD' */
  date: string;
  maturity: string;
  ratePct: number;
}

const isoOf = (br: string): string | null => {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(br.trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};

/** Reads the csv line by line (it has some 180 thousand), keeping only the latest day of the bond. */
export function treasuryRealRate(csv: Buffer): TreasuryRealRate | null {
  let head: string[] | null = null;
  let date = '';
  let day: TreasuryRealRate[] = [];
  for (let start = 0; start < csv.length; ) {
    let end = csv.indexOf(10, start);
    if (end === -1) end = csv.length;
    const line = csv.toString('latin1', start, end).trim();
    start = end + 1;
    if (!head) {
      head = line.split(';');
      if (!['Tipo Titulo', 'Data Vencimento', 'Data Base', 'Taxa Compra Manha'].every((c) => head!.includes(c))) return null;
      continue;
    }
    if (!line.startsWith('Tesouro IPCA+;')) continue;
    const cells = line.split(';');
    const get = (name: string): string => cells[head!.indexOf(name)] ?? '';
    const [base, maturity] = [isoOf(get('Data Base')), isoOf(get('Data Vencimento'))];
    const ratePct = Number(get('Taxa Compra Manha').replace(',', '.') || Number.NaN);
    if (!base || !maturity || !Number.isFinite(ratePct) || base < date) continue;
    if (base > date) [date, day] = [base, []];
    day.push({ date: base, maturity, ratePct });
  }
  if (day.length === 0) return null;
  const target = Date.parse(`${Number(date.slice(0, 4)) + YEARS_AHEAD}${date.slice(4)}`);
  const away = (r: TreasuryRealRate): number => Math.abs(Date.parse(r.maturity) - target);
  return day.reduce((best, r) => (away(r) < away(best) ? r : best));
}

type Db = Pick<typeof prisma, 'treasuryRealRate'>;
const asDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : 'failed');

export interface TreasuryRefreshResult {
  ok: boolean;
  date?: string;
  warning?: string;
}

export async function refreshTreasuryRate(opts: { fetch?: typeof fetch; db?: Db } = {}): Promise<TreasuryRefreshResult> {
  const db = opts.db ?? prisma;
  try {
    const response = await (opts.fetch ?? fetch)(URL_CSV, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rate = treasuryRealRate(Buffer.from(await response.arrayBuffer()));
    if (!rate) throw new Error('no Tesouro IPCA+ in the file');
    const row = { maturity: asDate(rate.maturity), ratePct: rate.ratePct };
    await db.treasuryRealRate.upsert({ where: { date: asDate(rate.date) }, create: { date: asDate(rate.date), ...row }, update: row });
    return { ok: true, date: rate.date };
  } catch (e) {
    return { ok: false, warning: messageOf(e) };
  }
}

/** The latest rate the app has, or null. A failure to read it never breaks the screen that shows it. */
export async function loadRealRate(db: Db = prisma): Promise<{ date: string; ratePct: number } | null> {
  try {
    const row = await db.treasuryRealRate.findFirst({ where: { date: { lte: asDate(saoPauloToday()) } }, orderBy: { date: 'desc' } });
    return row ? { date: row.date.toISOString().slice(0, 10), ratePct: Number(row.ratePct) } : null;
  } catch {
    return null;
  }
}

/** Schedules the daily refresh and, at boot, reads the rate when there is none or the last one is old. */
export async function startTreasuryRate(opts: {
  schedule?: (expression: string, task: () => void | Promise<void>) => unknown;
  refresh?: () => Promise<TreasuryRefreshResult>;
  db?: Db;
  now?: () => number;
  log?: (message: string) => void;
}): Promise<void> {
  const refresh = opts.refresh ?? (() => refreshTreasuryRate());
  const log = opts.log ?? ((m: string) => console.log(m));
  const db = opts.db ?? prisma;
  const run = async (why: string): Promise<void> => {
    const r = await refresh();
    log(`[treasury-rate] ${why}: ${r.ok ? `rate of ${r.date}` : `kept the last one (${r.warning})`}`);
  };
  opts.schedule?.(TREASURY_RATE_CRON, () => run('daily refresh').catch((e: unknown) => log(`[treasury-rate] daily refresh failed: ${messageOf(e)}`)));
  try {
    const last = await db.treasuryRealRate.findFirst({ orderBy: { date: 'desc' } });
    if (!last || (opts.now ?? Date.now)() - last.date.getTime() > MAX_AGE_MS) await run(last ? 'rate older than four days' : 'no rate yet');
  } catch (e) {
    log(`[treasury-rate] could not check the table: ${messageOf(e)}`);
  }
}
