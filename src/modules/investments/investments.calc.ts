import { CodedError } from '../../shared/errors/index.js';

/**
 * Pure rules of an investment position. Money is integer cents; quantity is integer units of 1e-8 (8 decimals) inside the
 * arithmetic, so nothing is summed as a float. Nothing here touches the database, a Transaction or an account balance.
 *
 * Stock exchange: quantity and weighted average price come from the movements in order (date, then creation).
 *   OPENING and BUY add quantity and cost; SELL lowers the quantity and the cost in proportion (the average price stays);
 *   INCOME changes neither.
 * Fixed income: works with value only (no quantity, no unit price). The "cost" is the amount applied: OPENING and BUY
 *   add, SELL (a redemption) lowers it, never below zero (a redemption carries the yield, which is not known here).
 */

export type MovementType = 'OPENING' | 'BUY' | 'SELL' | 'INCOME';
export type PositionKind = 'STOCK_EXCHANGE' | 'FIXED_INCOME' | 'CRYPTO';

export interface CalcMovement {
  id?: string;
  type: MovementType;
  /** 'YYYY-MM-DD' */
  date: string;
  createdAt: Date;
  /** Units, up to 6 decimals; null for income and for fixed income. */
  quantity: number | null;
  amountCents: number;
}

export interface PositionFigures {
  /** null for fixed income. */
  quantity: number | null;
  costCents: number;
  /** In reais per unit with 6 decimals; null without quantity. */
  avgPrice: number | null;
  incomeCents: number;
}

/** Money per unit has 6 decimals (micro-reais); the quantity has 8 (P43 L2: 0.00012345 BTC), held as integer units of 1e-8. */
const MICRO = 1_000_000;
const QTY = 100_000_000;
/** units of quantity x micro-reais / this = cents (1e8 x 1e6 / 100) */
const QTY_PRICE_PER_CENT = 1_000_000_000_000n;
/** The most units one position may hold: x 1e8 is the largest total that stays an exact integer (below 2^53). */
export const MAX_POSITION_QUANTITY = 90_000_000;
export const toQtyUnits = (q: number): number => Math.round(q * QTY);
const fromQtyUnits = (u: number): number => u / QTY;

/** What a movement does to the cash held at the broker. OPENING is a position that already existed: no cash. */
export function cashEffectCents(type: MovementType, amountCents: number): number {
  switch (type) {
    case 'BUY':
      return -amountCents;
    case 'SELL':
    case 'INCOME':
      return amountCents;
    default:
      return 0;
  }
}

/**
 * The cash effect of a stored movement (carteira L10): a movement of the history marked outside the cash (an income
 * already spent or withdrawn, a buy paid with money that never went through the account) counts in the figures and
 * never in the cash.
 */
export function movementCashCents(m: { type: MovementType; amountCents: number; outsideCash?: boolean }): number {
  return m.outsideCash ? 0 : cashEffectCents(m.type, m.amountCents);
}

export function sortMovements<T extends Pick<CalcMovement, 'date' | 'createdAt' | 'id'>>(movements: T[]): T[] {
  return [...movements].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const dt = a.createdAt.getTime() - b.createdAt.getTime();
    if (dt !== 0) return dt;
    return (a.id ?? '') < (b.id ?? '') ? -1 : (a.id ?? '') > (b.id ?? '') ? 1 : 0;
  });
}

/** round-half-up of a/b for non-negative bigints */
export const divRound = (a: bigint, b: bigint): bigint => (a * 2n + b) / (b * 2n);

export function computePosition(kind: PositionKind, movements: CalcMovement[]): PositionFigures {
  let qtyUnits = 0;
  let cost = 0;
  let income = 0;

  for (const m of sortMovements(movements)) {
    if (m.type === 'INCOME') {
      income += m.amountCents;
      continue;
    }
    if (kind === 'FIXED_INCOME') {
      if (m.type === 'SELL') cost = Math.max(0, cost - m.amountCents);
      else cost += m.amountCents;
      continue;
    }
    const q = toQtyUnits(m.quantity ?? 0);
    if (m.type === 'SELL') {
      if (q > qtyUnits) {
        throw new CodedError(
          'POSITION_SELL_TOO_MUCH',
          `Cannot sell more than the position holds on ${m.date} (holds ${fromQtyUnits(qtyUnits)}, selling ${fromQtyUnits(q)})`,
          { holds: fromQtyUnits(qtyUnits), selling: fromQtyUnits(q), date: m.date },
        );
      }
      const left = qtyUnits - q;
      cost = left === 0 ? 0 : Number(divRound(BigInt(cost) * BigInt(left), BigInt(qtyUnits)));
      qtyUnits = left;
    } else {
      qtyUnits += q;
      if (qtyUnits > MAX_POSITION_QUANTITY * QTY) {
        throw new CodedError(
          'POSITION_QUANTITY_TOO_LARGE',
          `A position cannot hold more than ${MAX_POSITION_QUANTITY.toLocaleString('en-US')} units (on ${m.date})`,
          { max: MAX_POSITION_QUANTITY },
        );
      }
      cost += m.amountCents;
    }
  }

  if (kind === 'FIXED_INCOME') return { quantity: null, costCents: cost, avgPrice: null, incomeCents: income };
  const avgPrice = qtyUnits > 0 ? Number(divRound(BigInt(cost) * QTY_PRICE_PER_CENT, BigInt(qtyUnits))) / MICRO : null;
  return { quantity: fromQtyUnits(qtyUnits), costCents: cost, avgPrice, incomeCents: income };
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** Same month and day one year before; 29 Feb falls on 28 Feb. */
/**
 * First day of the 12 months ending in `today`'s month: the first of the month 11 months before it (carteira L13). The
 * 12 months of income are the current month and the 11 before it, the months the bars of Proventos show.
 */
export function firstOf12Months(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const back = y * 12 + (m - 1) - 11;
  return `${Math.floor(back / 12)}-${pad((back % 12) + 1)}-01`;
}

/** Income received in the current month and the 11 before it, up to `today`. */
export function incomeLast12MonthsCents(movements: Pick<CalcMovement, 'type' | 'date' | 'amountCents'>[], today: string): number {
  const since = firstOf12Months(today);
  return movements
    .filter((m) => m.type === 'INCOME' && m.date >= since && m.date <= today)
    .reduce((sum, m) => sum + m.amountCents, 0);
}

/**
 * Money of a stock movement. The total (integer cents) is what moved; when it is missing it is quantity x unit price
 * rounded to the cent. A missing unit price is total / quantity at six decimals. When both come, the total wins.
 */
export function deriveAmounts(input: { quantity: number; unitPrice?: number; amountCents?: number }): {
  amountCents: number;
  unitPrice: number;
} {
  const qUnits = BigInt(toQtyUnits(input.quantity));
  if (input.amountCents !== undefined) {
    const unitPrice = input.unitPrice ?? Number(divRound(BigInt(input.amountCents) * QTY_PRICE_PER_CENT, qUnits)) / MICRO;
    return { amountCents: input.amountCents, unitPrice };
  }
  if (input.unitPrice === undefined) throw new CodedError('MOVEMENT_PRICE_REQUIRED', 'Inform the amount or the unit price');
  const priceMicro = BigInt(Math.round(input.unitPrice * MICRO));
  return { amountCents: Number(divRound(qUnits * priceMicro, QTY_PRICE_PER_CENT)), unitPrice: input.unitPrice };
}
