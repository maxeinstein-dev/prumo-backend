/**
 * What the bank date of an installment line "NN/TT" tells (P38). Brazilian issuers often date the installment with the day of the
 * ORIGINAL purchase, D: so the purchase is of D, and installment NN falls in the invoice of D plus (NN - 1) invoices, by the card's
 * invoice rule (closing day). The importer uses that to check what it is about to record, never to move a date: the date recorded
 * for an installment is always inside the invoice it belongs to (see `recordedDay` in the card OFX importer).
 */
import { creditCardInvoiceWindow } from './credit-card-invoice-window.js';

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Ordinal (year * 12 + month - 1) of the month an invoice is named after. */
export function invoiceOrdinalOfDay(day: string, closingDay: number): number {
  const m = DAY.exec(day);
  if (!m) throw new Error(`Invalid day: ${day}`);
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const base = date.getUTCFullYear() * 12 + date.getUTCMonth();
  for (const ordinal of [base, base + 1]) {
    const w = creditCardInvoiceWindow(Math.floor(ordinal / 12), (ordinal % 12) + 1, closingDay);
    if (date >= w.start && date <= w.end) return ordinal;
  }
  return base;
}

/** The invoice (ordinal) installment `number` of a purchase made on `purchaseDay` belongs to. */
export function expectedInstallmentInvoice(purchaseDay: string, number: number, closingDay: number): number {
  return invoiceOrdinalOfDay(purchaseDay, closingDay) + (number - 1);
}

/** 'YYYY-MM' of an invoice ordinal. */
export function ordinalKey(ordinal: number): string {
  return `${Math.floor(ordinal / 12)}-${String((ordinal % 12) + 1).padStart(2, '0')}`;
}

const ORIGIN_NOTE = /Compra original: (\d{4}-\d{2}-\d{2})/;

/** The marker the importer writes in the notes of an installment whose purchase day it knows (stable: parsed back by `parseOriginNote`). */
export function originNote(day: string): string {
  return `Compra original: ${day}`;
}

export function parseOriginNote(notes: string | null | undefined): string | null {
  return ORIGIN_NOTE.exec(notes ?? '')?.[1] ?? null;
}

/** Two purchase days of the same purchase: the bank date and the stored origin can differ by a few days (a posting delay). */
export const ORIGIN_TOLERANCE_DAYS = 3;

export function withinOriginTolerance(a: string, b: string): boolean {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) <= ORIGIN_TOLERANCE_DAYS * 86_400_000;
}
