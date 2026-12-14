/**
 * Installment check of a card (P25 L7): the installments Prumo has on the card (from the invoice OFX, the sheet or a
 * notification) against the ones the bank lists through Open Finance (`creditCardMetadata`: number, total and
 * `billForecastDate`, the month of the bill the installment falls in). The same installment from two sources is more
 * trustworthy than from one. Reads only: nothing is created or fixed here (P25, decision 3).
 *
 * Prumo's invoice label (the invoice whose window holds the date, the same window the Cartões page uses) is turned into
 * the month the invoice is due, which is how the bank names a bill. On the real card (due day after the closing day,
 * so both months are the same) the two agreed on every installment when this was written (01/12/2026); a card due
 * before it closes is due the month after its label.
 */
import { creditCardInvoiceWindow } from '../transactions/credit-card-invoice.service.js';
import { normalizeShop } from './installment-ignores.js';

/** Installments 1 cent apart still match: the bank and the OFX already differed by cents on the same purchase. */
export const AMOUNT_TOLERANCE_CENTS = 1;

export interface PrumoInstallment {
  id: string;
  description: string;
  /** 'YYYY-MM-DD' */
  date: string;
  /** Positive cents. */
  amountCents: number;
  number: number;
  total: number;
  /** Where the row came from (`notif:` for a purchase read from a notification); absent when unknown. */
  sourceRef?: string | null;
  /** When Prumo created the row (ISO); absent when unknown. */
  createdAt?: string | null;
}

/** A credit of the bank that cancels a purchase ("Estorno de ..."): the installments it cancelled may still be listed. */
export interface BankRefund {
  id: string;
  description: string;
  /** Positive cents. */
  amountCents: number;
  date?: string | null;
}

export interface BankInstallment {
  id: string;
  description: string;
  /** Positive cents. */
  amountCents: number;
  number: number;
  total: number;
  /** 'YYYY-MM' or null when the bank did not send it. */
  billMonth: string | null;
  status: string | null;
  /** 'YYYY-MM-DD' the bank dates the transaction (kept in the record of differences). */
  date?: string | null;
}

/** The Prumo row of a divergence, as it was when checked. */
export interface PrumoSide {
  transactionId: string;
  date: string;
  /** Due month Prumo puts it in. */
  month: string;
  amountCents: number;
}

/** The bank row of a divergence, as it was when checked. */
export interface BankSide {
  id: string;
  date: string | null;
  month: string;
  amountCents: number;
  status: string | null;
}

export type InstallmentDivergenceKind = 'MONTH' | 'ONLY_PRUMO' | 'ONLY_BANK';

export interface InstallmentDivergence {
  kind: InstallmentDivergenceKind;
  description: string;
  number: number;
  total: number;
  amountCents: number;
  prumoMonth: string | null;
  bankMonth: string | null;
  /** The Prumo transaction, when there is one. */
  transactionId: string | null;
  /**
   * Both sides, to look at later: for a month divergence the pair; for an installment on one side only, the closest
   * installment of the same number and total on the other side (another amount or month), or null when there is none.
   */
  prumo: PrumoSide | null;
  bank: BankSide | null;
}

export interface InstallmentCheck {
  matched: number;
  /** Bank installments of purchases still in the open invoice: Prumo gets them with the invoice OFX. */
  waiting: number;
  /**
   * Prumo installments of a purchase read from a notification less than `AWAITING_BANK_DAYS` days ago that the bank does
   * not list yet (Open Finance brings a card purchase a day or two late). Not a divergence: the bank is just behind.
   */
  awaitingBank: number;
  /** Bank installments left out because a refund of the bank cancelled their purchase. */
  refunded: number;
  divergences: InstallmentDivergence[];
}

/** A notification purchase younger than this (in days) with no pair at the bank still waits for it. */
export const AWAITING_BANK_DAYS = 3;

const monthIndex = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const fromIndex = (index: number): string => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
export const shiftMonth = (month: string, delta: number): string => fromIndex(monthIndex(month) + delta);

/** Invoice label ('YYYY-MM') of a card purchase dated `date`: the month whose invoice window holds it. */
export function invoiceMonthOf(date: string, closingDay: number | null): string {
  const own = date.slice(0, 7);
  if (!closingDay) return own;
  const day = new Date(`${date.slice(0, 10)}T00:00:00.000Z`).getTime();
  for (const month of [own, shiftMonth(own, 1)]) {
    const window = creditCardInvoiceWindow(Number(month.slice(0, 4)), Number(month.slice(5, 7)), closingDay);
    if (day >= window.start.getTime() && day <= window.end.getTime()) return month;
  }
  return shiftMonth(own, 1);
}

/** Month ('YYYY-MM') the invoice labelled `label` is due: the same month when the due day comes after the closing day. */
export function dueMonthOf(label: string, card: { closingDay: number | null; dueDay: number | null }): string {
  if (!card.closingDay || !card.dueDay) return label;
  return card.dueDay > card.closingDay ? label : shiftMonth(label, 1);
}

/** First and last day ('YYYY-MM-DD') of the invoice windows from `fromMonth` to `toMonth`. */
export function invoiceRange(fromMonth: string, toMonth: string, closingDay: number | null): { from: string; to: string } {
  const first = creditCardInvoiceWindow(Number(fromMonth.slice(0, 4)), Number(fromMonth.slice(5, 7)), closingDay);
  const last = creditCardInvoiceWindow(Number(toMonth.slice(0, 4)), Number(toMonth.slice(5, 7)), closingDay);
  return { from: first.start.toISOString().slice(0, 10), to: last.end.toISOString().slice(0, 10) };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const dayNumber = (date: string): number => Date.parse(`${date.slice(0, 10)}T00:00:00.000Z`) / DAY_MS;

/** Lower case, no accents, only letters and digits: "Estorno de \"Mercado*Loja\"" holds "mercado loja". */
const normalizeText = normalizeShop;

/**
 * The Pluggy refund line is a CREDIT whose description names the shop ("Estorno de <shop>"); we assume it carries no
 * installment data. The refund belongs to a bank installment when its text holds the installment's shop text.
 */
function refundNamesShop(refundDescription: string, shopDescription: string): boolean {
  const shop = normalizeText(shopDescription);
  if (shop === '') return false;
  const refund = normalizeText(refundDescription);
  if (refund.includes(shop)) return true;
  // The refund line may write the shop in another order or punctuation: every word of the shop is in the refund line
  const words = new Set(refund.split(' '));
  return shop.split(' ').every((word) => words.has(word));
}

/** The same refund seen by the bank and by Prumo (the OFX brought it): same amount (1 cent) and dates up to 3 days apart. */
function sameRefund(a: BankRefund, b: BankRefund): boolean {
  if (Math.abs(a.amountCents - b.amountCents) > AMOUNT_TOLERANCE_CENTS) return false;
  if (!a.date || !b.date) return true;
  return Math.abs(dayNumber(a.date) - dayNumber(b.date)) <= 3;
}

/** The bank dates a future installment the day before the closing day, but charges it on the closing day (next bill). */
function isClosingEve(b: BankInstallment, closingDay: number | null): boolean {
  if (!closingDay || b.status !== 'PENDING' || !b.date) return false;
  return new Date((dayNumber(b.date) + 1) * DAY_MS).getUTCDate() === closingDay;
}

export function compareInstallments(input: {
  prumo: readonly PrumoInstallment[];
  bank: readonly BankInstallment[];
  /** Credits of the bank (refunds) of the same period. */
  bankRefunds?: readonly BankRefund[];
  /** Refunds Prumo already has on the card (`isRefund`): the same proof, from Prumo's side. */
  prumoRefunds?: readonly BankRefund[];
  closingDay: number | null;
  dueDay: number | null;
  /** 'YYYY-MM-DD' */
  today: string;
  fromMonth: string;
  toMonth: string;
}): InstallmentCheck {
  const inRange = (month: string) => month >= input.fromMonth && month <= input.toMonth;
  const prumo = input.prumo
    .filter((p) => p.total > 1)
    .map((p) => ({ ...p, month: dueMonthOf(invoiceMonthOf(p.date, input.closingDay), input) }))
    .filter((p) => inRange(p.month));
  const bank = input.bank.filter((b): b is BankInstallment & { billMonth: string } => b.total > 1 && b.billMonth !== null && inRange(b.billMonth));

  const pairOf = new Map<string, string>(); // prumo id -> bank id
  const used = new Set<string>();
  const sameBill = (p: { month: string }, b: BankInstallment & { billMonth: string }) =>
    b.billMonth === p.month || (isClosingEve(b, input.closingDay) && shiftMonth(b.billMonth, 1) === p.month);
  const sameInstallment = (p: PrumoInstallment, b: BankInstallment) =>
    p.total === b.total && p.number === b.number && Math.abs(p.amountCents - b.amountCents) <= AMOUNT_TOLERANCE_CENTS;
  // First the pairs in the same month, then the closest month for what is left, so identical installments of two plans
  // never swap months.
  for (const p of prumo) {
    const b = bank.find((c) => !used.has(c.id) && sameBill(p, c) && sameInstallment(p, c));
    if (b) {
      pairOf.set(p.id, b.id);
      used.add(b.id);
    }
  }
  for (const p of prumo) {
    if (pairOf.has(p.id)) continue;
    const candidates = bank
      .filter((c) => !used.has(c.id) && sameInstallment(p, c))
      .sort((x, y) => Math.abs(monthIndex(x.billMonth) - monthIndex(p.month)) - Math.abs(monthIndex(y.billMonth) - monthIndex(p.month)));
    if (candidates[0]) {
      pairOf.set(p.id, candidates[0].id);
      used.add(candidates[0].id);
    }
  }

  const openMonth = dueMonthOf(invoiceMonthOf(input.today, input.closingDay), input);
  const prumoSide = (p: (typeof prumo)[number]): PrumoSide => ({ transactionId: p.id, date: p.date, month: p.month, amountCents: p.amountCents });
  const bankSide = (b: (typeof bank)[number]): BankSide => ({ id: b.id, date: b.date ?? null, month: b.billMonth, amountCents: b.amountCents, status: b.status });
  // The closest installment of the same plan shape on the other side: same number and total, nearest month, then amount
  const nearest = <T extends { number: number; total: number; amountCents: number }>(
    of: { number: number; total: number; amountCents: number; month: string },
    pool: readonly T[],
    monthOf: (x: T) => string,
  ): T | null =>
    [...pool]
      .filter((x) => x.number === of.number && x.total === of.total)
      .sort((x, y) =>
        Math.abs(monthIndex(monthOf(x)) - monthIndex(of.month)) - Math.abs(monthIndex(monthOf(y)) - monthIndex(of.month))
        || Math.abs(x.amountCents - of.amountCents) - Math.abs(y.amountCents - of.amountCents))[0] ?? null;
  const pairedPrumo = new Set(pairOf.keys());
  const divergences: InstallmentDivergence[] = [];
  let matched = 0;
  let waiting = 0;
  let awaitingBank = 0;
  let refunded = 0;
  const waitsForBank = (p: PrumoInstallment) =>
    !!p.sourceRef?.startsWith('notif:') && !!p.createdAt && dayNumber(input.today) - dayNumber(p.createdAt) < AWAITING_BANK_DAYS;
  for (const p of prumo) {
    const bankId = pairOf.get(p.id);
    const b = bankId ? bank.find((c) => c.id === bankId)! : null;
    if (b && sameBill(p, b)) {
      matched++;
      continue;
    }
    if (!b && waitsForBank(p)) {
      awaitingBank++;
      continue;
    }
    divergences.push({
      kind: b ? 'MONTH' : 'ONLY_PRUMO',
      description: p.description,
      number: p.number,
      total: p.total,
      amountCents: p.amountCents,
      prumoMonth: p.month,
      bankMonth: b ? b.billMonth : null,
      transactionId: p.id,
      prumo: prumoSide(p),
      bank: b ? bankSide(b) : (() => {
        const other = nearest({ ...p }, bank.filter((c) => !used.has(c.id)), (c) => c.billMonth);
        return other ? bankSide(other) : null;
      })(),
    });
  }
  // A refund of the bank cancels one series of the purchase it names: its installments (one per number) that nobody paired
  // are left over from the cancelled charge, not a purchase Prumo forgot.
  const cancelled = new Set<string>();
  const bankRefunds = input.bankRefunds ?? [];
  const allRefunds = [...bankRefunds, ...(input.prumoRefunds ?? []).filter((r) => !bankRefunds.some((b) => sameRefund(b, r)))];
  for (const refund of allRefunds) {
    const left = bank.filter(
      (b) =>
        !used.has(b.id) &&
        !cancelled.has(b.id) &&
        Math.abs(b.amountCents - refund.amountCents) <= AMOUNT_TOLERANCE_CENTS &&
        refundNamesShop(refund.description, b.description),
    );
    const totals = new Set(left.map((b) => b.total));
    // One plan size per refund: the one with most installments left over
    const chosen = [...totals].sort((x, y) => left.filter((b) => b.total === y).length - left.filter((b) => b.total === x).length)[0];
    const numbers = new Set<number>();
    for (const b of left.filter((c) => c.total === chosen)) {
      if (numbers.has(b.number)) continue;
      numbers.add(b.number);
      cancelled.add(b.id);
      refunded++;
    }
  }
  for (const b of bank) {
    if (used.has(b.id) || cancelled.has(b.id)) continue;
    // The month of installment 1: a purchase still in the open invoice reaches Prumo with that invoice's OFX.
    if (shiftMonth(b.billMonth, -(b.number - 1)) >= openMonth) {
      waiting++;
      continue;
    }
    divergences.push({
      kind: 'ONLY_BANK',
      description: b.description,
      number: b.number,
      total: b.total,
      amountCents: b.amountCents,
      prumoMonth: null,
      bankMonth: b.billMonth,
      transactionId: null,
      prumo: (() => {
        const other = nearest({ ...b, month: b.billMonth }, prumo.filter((c) => !pairedPrumo.has(c.id)), (c) => c.month);
        return other ? prumoSide(other) : null;
      })(),
      bank: bankSide(b),
    });
  }
  const monthOf = (d: InstallmentDivergence) => d.prumoMonth ?? d.bankMonth ?? '';
  divergences.sort((x, y) => monthOf(x).localeCompare(monthOf(y)) || x.description.localeCompare(y.description) || x.number - y.number);
  return { matched, waiting, awaitingBank, refunded, divergences };
}

/** What the user marked "ignorar" for a card: the normalized shop name, the plan size and the amount of one installment. */
export interface IgnoredSeries {
  description: string;
  total: number;
  amountCents: number;
}

/** The check without the divergences of the series the user ignored (every installment of it). */
export function applyIgnores(check: InstallmentCheck, ignored: readonly IgnoredSeries[]): InstallmentCheck {
  if (ignored.length === 0) return check;
  const isIgnored = (d: InstallmentDivergence) =>
    ignored.some((i) => i.total === d.total && Math.abs(i.amountCents - d.amountCents) <= AMOUNT_TOLERANCE_CENTS && i.description === normalizeShop(d.description));
  return { ...check, divergences: check.divergences.filter((d) => !isIgnored(d)) };
}
