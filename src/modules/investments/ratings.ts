import { CodedError } from '../../shared/errors/index.js';

/**
 * The rating of an asset and the purchases of a contribution (carteira L16b, specs/investimentos-carteira-fase2.md
 * section 7). Pure: no database, no clock.
 *
 * Each asset may have a rating from 0 to 10 that the user gives; it splits the value of a type among its assets (a rating
 * of 8 gets twice a 4; 0 = buy no more). Instead of typing it, the user may answer yes/no questions they wrote for the
 * type: the rating is then the share of "yes" x 10, rounded, over every question of the type (an unanswered question is
 * not a "yes"). The app brings no question of its own: it does not choose investment criteria for the user.
 */

export const MAX_QUESTIONS = 20;
export const MAX_QUESTION_LENGTH = 200;

/** The share of "yes" x 10, rounded; null with no question. */
export function ratingFromAnswers(yesCount: number, questionsCount: number): number | null {
  if (questionsCount <= 0) return null;
  return Math.round((Math.min(yesCount, questionsCount) / questionsCount) * 10);
}

/** The rating used: the answers when the asset has any (and its type has questions), else the typed one. */
export function effectiveRating(input: { typed: number | null; questionsCount: number; yesCount: number; answered: number }): number | null {
  if (input.answered > 0 && input.questionsCount > 0) return ratingFromAnswers(input.yesCount, input.questionsCount);
  return input.typed;
}

/**
 * The questions still to answer to close the rating of an asset (carteira L16c): meanwhile they count as "no", so the
 * screen asks for them. An asset rated by its answers, or with no rating at all, misses the questions it has not
 * answered; one with a typed rating and no answer uses the typed one and misses none.
 */
export function pendingAnswers(input: { typed: number | null; questionsCount: number; answered: number }): number {
  if (input.questionsCount <= 0) return 0;
  if (input.answered === 0 && input.typed !== null) return 0;
  return Math.max(0, input.questionsCount - input.answered);
}

export interface QuestionInput {
  /** The id of a question kept from before (its answers stay); left out for a new one. */
  id?: string;
  text: string;
  /** Carteira L19: answers the question from public data (fii-data.ts); null or left out = manual. */
  rule?: { indicator: string; op: string; limit: number } | null;
}

/** The questions of a type as the user wrote them, trimmed and in order. An empty list clears them. */
export function validateQuestions(questions: readonly QuestionInput[]): QuestionInput[] {
  if (questions.length > MAX_QUESTIONS) throw new CodedError('RATING_QUESTIONS_TOO_MANY', `At most ${MAX_QUESTIONS} questions per type`, { max: MAX_QUESTIONS });
  const seen = new Set<string>();
  return questions.map((q) => {
    const text = q.text.trim();
    if (text === '') throw new CodedError('RATING_QUESTION_EMPTY', 'A question cannot be empty');
    if (text.length > MAX_QUESTION_LENGTH) throw new CodedError('RATING_QUESTION_TOO_LONG', `A question has at most ${MAX_QUESTION_LENGTH} characters`, { max: MAX_QUESTION_LENGTH });
    const key = text.toLocaleLowerCase('pt-BR');
    if (seen.has(key)) throw new CodedError('RATING_QUESTION_REPEATED', `The question "${text}" is there twice`, { question: text });
    seen.add(key);
    const rule = q.rule === undefined ? {} : { rule: q.rule };
    return q.id ? { id: q.id, text, ...rule } : { text, ...rule };
  });
}

export interface PurchaseInput {
  positionId: string;
  /** 'YYYY-MM-DD' */
  date: string;
  /** Whole quotas for the stock exchange; null for fixed income and treasury (in reais). */
  quantity: number | null;
  amountCents: number;
}

export interface ExistingBuy {
  positionId: string;
  date: string;
  quantity: number | null;
  amountCents?: number;
}

/**
 * What "Registrar compras" creates: every purchase, except one the capture of the broker already brought: a purchase of
 * the same asset on the same day with the same quantity (or, with no quantity, the same amount).
 */
export function planPurchases(purchases: readonly PurchaseInput[], existing: readonly ExistingBuy[]) {
  const assets = new Set<string>();
  for (const p of purchases) {
    if (!Number.isInteger(p.amountCents) || p.amountCents <= 0) throw new CodedError('CONTRIBUTION_PURCHASE_AMOUNT_INVALID', 'A purchase must be above zero');
    if (p.quantity !== null && (!Number.isInteger(p.quantity) || p.quantity <= 0)) throw new CodedError('CONTRIBUTION_PURCHASE_WHOLE_QUOTAS', 'A purchase on the exchange is of whole quotas');
    if (assets.has(p.positionId)) throw new CodedError('CONTRIBUTION_PURCHASE_REPEATED', 'The same asset is in the purchases twice');
    assets.add(p.positionId);
  }
  const already = (p: PurchaseInput) =>
    existing.some(
      (e) => e.positionId === p.positionId && e.date === p.date && (p.quantity !== null ? e.quantity === p.quantity : e.amountCents === p.amountCents),
    );
  return { create: purchases.filter((p) => !already(p)), skipped: purchases.filter(already) };
}

/**
 * The prefix of the reference of a purchase made by "Registrar compras". A capture of the broker confirmed later for the
 * same asset, day and quantity takes that purchase over (captures.xp.ts) instead of adding another.
 */
export const REGISTERED_PREFIX = 'contribution:';
export const registeredSourceRef = (contributionId: string, positionId: string): string => `${REGISTERED_PREFIX}${contributionId}:${positionId}`;
