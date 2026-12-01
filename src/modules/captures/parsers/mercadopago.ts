import { BRL, cleanMerchant, money, normalizeText, parseAnyPositiveCents, parsePositiveCents } from './amount.js';
import { isNotice, noticeReading } from './notice.js';
import type { AppParser } from './types.js';

const PIX_DEPOSIT = new RegExp(String.raw`^Você depositou ${BRL} via Pix e o valor já está rendendo na sua conta\.?$`, 'i');

/**
 * Pix sent, notified by the app ("Seu Pix foi enviado"; seen on 15/11/2026): "O Pix de R$ 10.00 foi feito para NOME,
 * CPF: ∗∗∗.nnn.nnn-∗∗." The amount comes with a decimal point. The name runs up to ", CPF"/", CNPJ" or the final dot;
 * the document is never read.
 */
const PIX_SENT = new RegExp(String.raw`^O Pix de ${BRL} foi feito para (.*?)(?:,\s*(?:CPF|CNPJ)\b.*)?\.?$`, 'i');

/**
 * Money received from someone (seen in 12/2026): the amount is in the title ("Você recebeu R$ 1.234,56") and the sender
 * in the text ("O valor que NOME te transferiu via Pix já está rendendo.", or "via TED"). The sender is the merchant, so
 * the category hint learns who sends what; no own-transfer warning (that is the "Você depositou" text).
 */
const RECEIVED_TITLE = new RegExp(String.raw`^Você recebeu ${BRL}\.?$`, 'i');
const RECEIVED_TEXT = /^O valor que (.+?) te transferiu via (Pix|TED)\b/i;

function received(title: string, body: string) {
  const t = RECEIVED_TITLE.exec(title);
  const m = RECEIVED_TEXT.exec(body);
  if (!t || !m) return null;
  const cents = parseAnyPositiveCents(t[1]!);
  const name = cleanMerchant(m[1]!);
  if (cents === null || !name) return null;
  const method = m[2]!.toUpperCase() === 'PIX' ? ('PIX' as const) : ('TRANSFER' as const);
  return { kind: 'PIX_IN' as const, type: 'INCOME' as const, ...money(cents), method, merchant: name, description: name };
}

function pixSent(body: string) {
  const m = PIX_SENT.exec(body);
  if (!m) return null;
  const cents = parseAnyPositiveCents(m[1]!);
  if (cents === null) return null;
  const name = cleanMerchant(m[2] ?? '').replace(/[.,]+$/, '');
  return {
    kind: 'PIX_OUT' as const, type: 'EXPENSE' as const, ...money(cents), method: 'PIX' as const,
    ...(name ? { merchant: name } : {}), description: name || 'Pix enviado',
  };
}

export const parseMercadoPago: AppParser = ({ title, text }) => {
  const body = normalizeText(text);
  const head = normalizeText(title ?? '');
  const got = received(head, body);
  if (got) return got;
  const sent = PIX_SENT.test(body) ? pixSent(body) : undefined;
  if (sent !== undefined) return sent;
  const m = PIX_DEPOSIT.exec(body);
  if (m) {
    // Decided 13/11/2026: income with a warning, no pairing with an outflow of another account.
    const cents = parsePositiveCents(m[1]!);
    if (cents === null) return null;
    return { kind: 'PIX_IN', type: 'INCOME', ...money(cents), method: 'PIX', description: 'Depósito via Pix', warning: 'POSSIBLE_OWN_TRANSFER' };
  }
  // A "Você recebeu R$" title is money in, whatever the text: never dismissed as a notice.
  if (RECEIVED_TITLE.test(head)) return null;
  return body && isNotice(body) ? noticeReading() : null;
};
