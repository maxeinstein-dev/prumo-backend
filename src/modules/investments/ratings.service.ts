import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/index.js';
import { PLANNABLE_CLASSES, type PlannableClass } from './allocation.js';
import { analysisOf } from './analysis.loader.js';
import { answerQuestions, validateRule, type AnsweredQuestion, type QuestionRule } from './fii-data.js';
import { loadRuleData } from './fii-data.loader.js';
import { loadStockRuleData } from './stock-data.loader.js';
import { effectiveAssetClass, type AssetClass } from './investments.asset-class.js';
import { createMovementInTx, loadPosition } from './investments.service.js';
import { effectiveRating, pendingAnswers, planPurchases, registeredSourceRef, validateQuestions, type QuestionInput } from './ratings.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

/**
 * The rating of the assets and the registered contributions of a person (carteira L16b). The rules are in ratings.ts;
 * this reads and writes them. Questions belong to a person and a type; answers to a question and an asset.
 */

type Position = Awaited<ReturnType<typeof loadPosition>>;

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const asDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const classOf = (p: Position): AssetClass => effectiveAssetClass(p.kind, p.assetClass);

async function questionsOf(db: Prisma.TransactionClient | typeof prisma, householdId: string, ownerUserId: string, assetClass?: AssetClass) {
  return db.ratingQuestion.findMany({
    where: { householdId, ownerUserId, ...(assetClass ? { assetClass } : {}) },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, assetClass: true, text: true, ruleIndicator: true, ruleOp: true, ruleLimit: true },
  });
}

/** Carteira L19: the rule of a question as stored (all three columns, or none). */
function ruleOf(q: { ruleIndicator: string | null; ruleOp: string | null; ruleLimit: unknown }): QuestionRule | null {
  if (!q.ruleIndicator || !q.ruleOp || q.ruleLimit === null || q.ruleLimit === undefined) return null;
  return { indicator: q.ruleIndicator as QuestionRule['indicator'], op: q.ruleOp as QuestionRule['op'], limit: Number(q.ruleLimit) };
}

/** The types with public data to answer a rule: FIIs (L19) and stocks (L21), each with its own indicators. */
const RULE_CLASSES: readonly AssetClass[] = ['REAL_ESTATE_FUND', 'STOCK'];

const todayUtc = (): string => saoPauloToday();

type Question = Awaited<ReturnType<typeof questionsOf>>[number];

/**
 * The answers of each asset to the questions of its type (carteira L19): a question with a rule answered from the
 * public data of its ticker, the others (and a rule without data) by the user.
 */
async function answersOf(
  items: ReadonlyArray<{ id: string; ticker: string | null; sector: string | null; analysisType: string | null; assetClass: AssetClass; questions: readonly Question[] }>,
  answers: ReadonlyArray<{ questionId: string; positionId: string; yes: boolean; autoRef: string | null }>,
) {
  // The class of an asset is the one of its questions: FIIs read the funds, stocks the companies (L21).
  const isStock = (i: (typeof items)[number]) => i.questions[0]?.assetClass === 'STOCK';
  const tickersOf = (stock: boolean) => items.filter((i) => isStock(i) === stock && i.ticker && i.questions.some((q) => ruleOf(q))).map((i) => i.ticker!);
  const [fiis, stocks] = [tickersOf(false), tickersOf(true)];
  const [fiiData, stockData, types] = await Promise.all([
    fiis.length ? loadRuleData(fiis).catch(() => new Map()) : new Map(),
    stocks.length ? loadStockRuleData(stocks).catch(() => new Map()) : new Map(),
    analysisOf(items.filter((i) => i.questions.some((q) => ruleOf(q)))),
  ]);
  const today = todayUtc();
  return new Map(
    items.map((i) => {
      const manual = new Map(answers.filter((a) => a.positionId === i.id).map((a) => [a.questionId, { yes: a.yes, autoRef: a.autoRef }]));
      const d = i.ticker ? (isStock(i) ? stockData : fiiData).get(i.ticker.trim().toUpperCase()) : undefined;
      const qs = i.questions.map((q) => ({ id: q.id, rule: ruleOf(q) }));
      return [i.id, answerQuestions(qs, manual, d ? { ...d, today } : null, types.get(i.id)?.type?.type ?? null)];
    }),
  );
}

/** What counts in the rating: a question that does not serve the type of the asset is out, to both sides. */
function tally(answered: readonly AnsweredQuestion[]) {
  const counted = answered.filter((a) => a.auto?.missing !== 'not_for_type');
  return { questionsCount: counted.length, yesCount: counted.filter((a) => a.yes === true).length, answered: counted.filter((a) => a.yes !== null).length };
}

/** Every question of a person, by type (only the types that have questions). */
export async function getRatingQuestions(householdId: string, ownerUserId: string) {
  const all = await questionsOf(prisma, householdId, ownerUserId);
  const classes = PLANNABLE_CLASSES.map((assetClass) => ({
    assetClass,
    questions: all.filter((q) => q.assetClass === assetClass).map((q) => ({ id: q.id, text: q.text, rule: ruleOf(q) })),
  })).filter((c) => c.questions.length > 0);
  return { ownerUserId, classes };
}

/**
 * Replaces the questions of one type: a kept question (by id) keeps its answers, a removed one takes them along, a new
 * one starts unanswered. The ratings by answers change with it, since they are read from the questions.
 */
export async function replaceRatingQuestions(householdId: string, ownerUserId: string, assetClass: PlannableClass, input: readonly QuestionInput[]) {
  if (!(PLANNABLE_CLASSES as readonly string[]).includes(assetClass)) throw new CodedError('RATING_QUESTIONS_TYPE_UNSUPPORTED', 'Only FIIs, stocks and the fixed-income types have questions');
  const questions = validateQuestions(input).map((q) => {
    if (!q.rule) return { ...q, rule: null };
    if (!RULE_CLASSES.includes(assetClass)) throw new CodedError('RATING_RULE_TYPE_UNSUPPORTED', 'Only the questions of FIIs and stocks can be answered from public data');
    return { ...q, rule: validateRule(q.rule, assetClass as 'REAL_ESTATE_FUND' | 'STOCK') };
  });
  const member = await prisma.householdMember.findFirst({ where: { householdId, userId: ownerUserId }, select: { id: true } });
  if (!member) throw new CodedError('PORTFOLIO_OWNER_NOT_MEMBER', 'The questions must belong to a member of the household');
  await prisma.$transaction(async (tx) => {
    const current = await questionsOf(tx, householdId, ownerUserId, assetClass);
    const ids = new Set(current.map((q) => q.id));
    for (const q of questions) if (q.id && !ids.has(q.id)) throw new CodedError('RATING_QUESTION_OTHER_TYPE', 'A question kept must be one of this type');
    const kept = new Set(questions.flatMap((q) => (q.id ? [q.id] : [])));
    await tx.ratingQuestion.deleteMany({ where: { id: { in: current.filter((q) => !kept.has(q.id)).map((q) => q.id) } } });
    for (const [sortOrder, q] of questions.entries()) {
      const rule = { ruleIndicator: q.rule?.indicator ?? null, ruleOp: q.rule?.op ?? null, ruleLimit: q.rule?.limit ?? null };
      if (q.id) await tx.ratingQuestion.update({ where: { id: q.id }, data: { text: q.text, sortOrder, ...rule } });
      else await tx.ratingQuestion.create({ data: { householdId, ownerUserId, assetClass, text: q.text, sortOrder, ...rule } });
    }
  });
  const saved = await questionsOf(prisma, householdId, ownerUserId, assetClass);
  return { ownerUserId, assetClass, questions: saved.map((q) => ({ id: q.id, text: q.text, rule: ruleOf(q) })) };
}

/** The rating of an asset: the typed one, the answers to the questions of its type, and the one used. */
export async function getPositionRating(position: Position, ownerUserId: string) {
  const assetClass = classOf(position);
  const [row, questions] = await Promise.all([
    prisma.investmentPosition.findUnique({ where: { id: position.id }, select: { rating: true, ticker: true, sector: true, analysisType: true } }),
    questionsOf(prisma, position.householdId, ownerUserId, assetClass),
  ]);
  const answers = await prisma.ratingAnswer.findMany({
    where: { positionId: position.id, questionId: { in: questions.map((q) => q.id) } },
    select: { questionId: true, positionId: true, yes: true, autoRef: true },
  });
  const answered = (await answersOf([{ id: position.id, ticker: row?.ticker ?? null, sector: row?.sector ?? null, analysisType: row?.analysisType ?? null, assetClass, questions }], answers)).get(position.id)!;
  const typed = row?.rating ?? null;
  const counts = tally(answered);
  return {
    positionId: position.id,
    assetClass,
    typed,
    rating: effectiveRating({ typed, ...counts }),
    /** Questions still to answer to close the rating (carteira L16c); an automatic answer counts as answered. */
    pending: pendingAnswers({ typed, ...counts }),
    yesCount: counts.yesCount,
    questionsCount: counts.questionsCount,
    /** yes = the answer used; origin AUTO (public data, L19) or MANUAL; auto = what the data says, with its informe. */
    questions: questions.map((q, i) => ({ id: q.id, text: q.text, rule: ruleOf(q), yes: answered[i]!.yes, origin: answered[i]!.origin, auto: answered[i]!.auto })),
  };
}

export interface RatingInput {
  /** 0 to 10; null clears it. */
  rating?: number | null;
  /** yes/no to a question of the type of the asset; null removes the answer. */
  answers?: ReadonlyArray<{ questionId: string; yes: boolean | null }>;
}

export async function savePositionRating(position: Position, ownerUserId: string, input: RatingInput) {
  // P43 L1: ETF, BDR and crypto have no notes: only FIIs and stocks are weighed by rating in "Quanto comprar".
  if (['ETF', 'BDR', 'CRYPTO'].includes(classOf(position))) {
    throw new CodedError('RATING_ASSET_CLASS_UNSUPPORTED', 'ETFs, BDRs and crypto have no notes: only FIIs and stocks are rated');
  }
  if (input.rating !== undefined && input.rating !== null && (!Number.isInteger(input.rating) || input.rating < 0 || input.rating > 10)) {
    throw new CodedError('RATING_OUT_OF_RANGE', 'A rating goes from 0 to 10, in whole numbers');
  }
  const answers = input.answers ?? [];
  // Carteira L19: an answer to a question with a rule remembers the informe the data had, so it lasts until the next one.
  const autoRefOf = new Map<string, string | null>();
  if (answers.length > 0) {
    const mine = await questionsOf(prisma, position.householdId, ownerUserId, classOf(position));
    const ids = new Set(mine.map((q) => q.id));
    if (answers.some((a) => !ids.has(a.questionId))) throw new CodedError('RATING_QUESTION_OTHER_TYPE', 'Answer only the questions of the type of this asset');
    const answered = (await answersOf([{ id: position.id, ticker: position.ticker ?? null, sector: position.sector ?? null, analysisType: position.analysisType ?? null, assetClass: classOf(position), questions: mine }], [])).get(position.id)!;
    for (const a of answered) autoRefOf.set(a.id, a.auto && a.auto.yes !== null ? a.auto.ref : null);
  }
  await prisma.$transaction(async (tx) => {
    if (input.rating !== undefined) await tx.investmentPosition.update({ where: { id: position.id }, data: { rating: input.rating } });
    for (const a of answers) {
      const key = { questionId_positionId: { questionId: a.questionId, positionId: position.id } };
      if (a.yes === null) await tx.ratingAnswer.deleteMany({ where: { questionId: a.questionId, positionId: position.id } });
      else {
        const autoRef = autoRefOf.get(a.questionId) ?? null;
        await tx.ratingAnswer.upsert({ where: key, create: { questionId: a.questionId, positionId: position.id, yes: a.yes, autoRef }, update: { yes: a.yes, autoRef } });
      }
    }
  });
  return getPositionRating(position, ownerUserId);
}

/**
 * The rating used for each asset (contribution.ts splits the value of a type by it; null = not rated) and how many
 * questions of its type are still to answer.
 */
export async function ratingsOf(householdId: string, ownerUserId: string, positions: ReadonlyArray<{ id: string; assetClass: AssetClass }>) {
  const out = new Map<string, { rating: number | null; pending: number }>();
  if (positions.length === 0) return out;
  const ids = positions.map((p) => p.id);
  const [rows, questions, answers] = await Promise.all([
    prisma.investmentPosition.findMany({ where: { id: { in: ids }, householdId }, select: { id: true, rating: true, ticker: true, sector: true, analysisType: true } }),
    questionsOf(prisma, householdId, ownerUserId),
    prisma.ratingAnswer.findMany({ where: { positionId: { in: ids } }, select: { questionId: true, positionId: true, yes: true, autoRef: true } }),
  ]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const answered = await answersOf(
    positions.map((p) => ({ id: p.id, ticker: byId.get(p.id)?.ticker ?? null, sector: byId.get(p.id)?.sector ?? null, analysisType: byId.get(p.id)?.analysisType ?? null, assetClass: p.assetClass, questions: questions.filter((q) => q.assetClass === p.assetClass) })),
    answers,
  );
  for (const p of positions) {
    const mine = answered.get(p.id) ?? [];
    const counts = tally(mine);
    const t = byId.get(p.id)?.rating ?? null;
    out.set(p.id, {
      rating: effectiveRating({ typed: t, ...counts }),
      pending: pendingAnswers({ typed: t, ...counts }),
    });
  }
  return out;
}

export interface RegisterInput {
  /** 'YYYY-MM-DD' */
  date: string;
  amountCents: number;
  split: ReadonlyArray<{ assetClass: PlannableClass; amountCents: number }>;
  purchases: ReadonlyArray<{ positionId: string; quantity: number | null; amountCents: number }>;
}

/**
 * "Registrar compras": every purchase as a BUY on the day, at once, except one the capture of the broker already brought
 * (same asset, day and quantity, or amount for fixed income); then the contribution goes to the history. All or nothing.
 */
export async function registerContribution(householdId: string, ownerUserId: string, input: RegisterInput) {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new CodedError('CONTRIBUTION_AMOUNT_INVALID', 'A contribution must be above zero');
  const purchases = input.purchases.map((p) => ({ ...p, date: input.date }));
  const ids = purchases.map((p) => p.positionId);
  const positions = await Promise.all(ids.map((id) => loadPosition(id)));
  if (positions.some((p) => p.householdId !== householdId)) throw new NotFoundError('Position');
  const existing = await prisma.investmentMovement.findMany({
    where: { householdId, positionId: { in: ids }, type: { in: ['BUY', 'OPENING'] }, date: asDate(input.date) },
    select: { positionId: true, date: true, quantity: true, amount: true },
  });
  const plan = planPurchases(
    purchases,
    existing.map((e) => ({ positionId: e.positionId, date: dayOf(e.date), quantity: e.quantity === null ? null : Number(e.quantity), amountCents: Math.round(Number(e.amount) * 100) })),
  );
  const byId = new Map(positions.map((p) => [p.id, p]));
  const saved = await prisma.$transaction(async (tx) => {
    const contribution = await tx.investmentContribution.create({
      data: { householdId, ownerUserId, date: asDate(input.date), amountCents: input.amountCents, split: input.split.map((s) => ({ assetClass: s.assetClass, amountCents: s.amountCents })) },
    });
    for (const p of plan.create) {
      const position = byId.get(p.positionId)!;
      const reais = p.amountCents / 100;
      // The mark lets a capture of the broker confirmed later take this purchase over instead of adding another.
      const sourceRef = registeredSourceRef(contribution.id, p.positionId);
      await createMovementInTx(tx, position, p.quantity === null || position.kind === 'FIXED_INCOME'
        ? { type: 'BUY', date: p.date, amount: reais, sourceRef }
        : { type: 'BUY', date: p.date, quantity: p.quantity, amount: reais, sourceRef });
    }
    return contribution;
  });
  return { id: saved.id, created: plan.create.length, skipped: plan.skipped.length };
}

/** The history of the registered contributions of a person, newest first. */
export async function listContributions(householdId: string, ownerUserId: string) {
  const rows = await prisma.investmentContribution.findMany({ where: { householdId, ownerUserId }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 60 });
  return rows.map((r) => ({ id: r.id, date: dayOf(r.date), amountCents: r.amountCents, split: r.split as Array<{ assetClass: PlannableClass; amountCents: number }> }));
}
