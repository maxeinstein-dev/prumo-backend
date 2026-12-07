import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { BadRequestError, NotFoundError } from '../../shared/errors/index.js';
import { PLANNABLE_CLASSES, type PlannableClass } from './allocation.js';
import { effectiveAssetClass, type AssetClass } from './investments.asset-class.js';
import { createMovementInTx, loadPosition } from './investments.service.js';
import { effectiveRating, pendingAnswers, planPurchases, registeredSourceRef, validateQuestions, type QuestionInput } from './ratings.js';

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
    select: { id: true, assetClass: true, text: true },
  });
}

/** Every question of a person, by type (only the types that have questions). */
export async function getRatingQuestions(householdId: string, ownerUserId: string) {
  const all = await questionsOf(prisma, householdId, ownerUserId);
  const classes = PLANNABLE_CLASSES.map((assetClass) => ({
    assetClass,
    questions: all.filter((q) => q.assetClass === assetClass).map((q) => ({ id: q.id, text: q.text })),
  })).filter((c) => c.questions.length > 0);
  return { ownerUserId, classes };
}

/**
 * Replaces the questions of one type: a kept question (by id) keeps its answers, a removed one takes them along, a new
 * one starts unanswered. The ratings by answers change with it, since they are read from the questions.
 */
export async function replaceRatingQuestions(householdId: string, ownerUserId: string, assetClass: PlannableClass, input: readonly QuestionInput[]) {
  const questions = validateQuestions(input);
  const member = await prisma.householdMember.findFirst({ where: { householdId, userId: ownerUserId }, select: { id: true } });
  if (!member) throw new BadRequestError('The questions must belong to a member of the household');
  await prisma.$transaction(async (tx) => {
    const current = await questionsOf(tx, householdId, ownerUserId, assetClass);
    const ids = new Set(current.map((q) => q.id));
    for (const q of questions) if (q.id && !ids.has(q.id)) throw new BadRequestError('A question kept must be one of this type');
    const kept = new Set(questions.flatMap((q) => (q.id ? [q.id] : [])));
    await tx.ratingQuestion.deleteMany({ where: { id: { in: current.filter((q) => !kept.has(q.id)).map((q) => q.id) } } });
    for (const [sortOrder, q] of questions.entries()) {
      if (q.id) await tx.ratingQuestion.update({ where: { id: q.id }, data: { text: q.text, sortOrder } });
      else await tx.ratingQuestion.create({ data: { householdId, ownerUserId, assetClass, text: q.text, sortOrder } });
    }
  });
  const saved = await questionsOf(prisma, householdId, ownerUserId, assetClass);
  return { ownerUserId, assetClass, questions: saved.map((q) => ({ id: q.id, text: q.text })) };
}

/** The rating of an asset: the typed one, the answers to the questions of its type, and the one used. */
export async function getPositionRating(position: Position, ownerUserId: string) {
  const assetClass = classOf(position);
  const [row, questions] = await Promise.all([
    prisma.investmentPosition.findUnique({ where: { id: position.id }, select: { rating: true } }),
    questionsOf(prisma, position.householdId, ownerUserId, assetClass),
  ]);
  const answers = await prisma.ratingAnswer.findMany({ where: { positionId: position.id, questionId: { in: questions.map((q) => q.id) } }, select: { questionId: true, yes: true } });
  const byQuestion = new Map(answers.map((a) => [a.questionId, a.yes]));
  const typed = row?.rating ?? null;
  const yesCount = answers.filter((a) => a.yes).length;
  return {
    positionId: position.id,
    assetClass,
    typed,
    rating: effectiveRating({ typed, questionsCount: questions.length, yesCount, answered: answers.length }),
    /** Questions still to answer to close the rating (carteira L16c). */
    pending: pendingAnswers({ typed, questionsCount: questions.length, answered: answers.length }),
    yesCount,
    questionsCount: questions.length,
    questions: questions.map((q) => ({ id: q.id, text: q.text, yes: byQuestion.has(q.id) ? byQuestion.get(q.id)! : null })),
  };
}

export interface RatingInput {
  /** 0 to 10; null clears it. */
  rating?: number | null;
  /** yes/no to a question of the type of the asset; null removes the answer. */
  answers?: ReadonlyArray<{ questionId: string; yes: boolean | null }>;
}

export async function savePositionRating(position: Position, ownerUserId: string, input: RatingInput) {
  if (input.rating !== undefined && input.rating !== null && (!Number.isInteger(input.rating) || input.rating < 0 || input.rating > 10)) {
    throw new BadRequestError('A rating goes from 0 to 10, in whole numbers');
  }
  const answers = input.answers ?? [];
  if (answers.length > 0) {
    const mine = await questionsOf(prisma, position.householdId, ownerUserId, classOf(position));
    const ids = new Set(mine.map((q) => q.id));
    if (answers.some((a) => !ids.has(a.questionId))) throw new BadRequestError('Answer only the questions of the type of this asset');
  }
  await prisma.$transaction(async (tx) => {
    if (input.rating !== undefined) await tx.investmentPosition.update({ where: { id: position.id }, data: { rating: input.rating } });
    for (const a of answers) {
      const key = { questionId_positionId: { questionId: a.questionId, positionId: position.id } };
      if (a.yes === null) await tx.ratingAnswer.deleteMany({ where: { questionId: a.questionId, positionId: position.id } });
      else await tx.ratingAnswer.upsert({ where: key, create: { questionId: a.questionId, positionId: position.id, yes: a.yes }, update: { yes: a.yes } });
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
    prisma.investmentPosition.findMany({ where: { id: { in: ids }, householdId }, select: { id: true, rating: true } }),
    questionsOf(prisma, householdId, ownerUserId),
    prisma.ratingAnswer.findMany({ where: { positionId: { in: ids } }, select: { questionId: true, positionId: true, yes: true } }),
  ]);
  const typed = new Map(rows.map((r) => [r.id, r.rating]));
  for (const p of positions) {
    const qs = new Set(questions.filter((q) => q.assetClass === p.assetClass).map((q) => q.id));
    const mine = answers.filter((a) => a.positionId === p.id && qs.has(a.questionId));
    const t = typed.get(p.id) ?? null;
    out.set(p.id, {
      rating: effectiveRating({ typed: t, questionsCount: qs.size, yesCount: mine.filter((a) => a.yes).length, answered: mine.length }),
      pending: pendingAnswers({ typed: t, questionsCount: qs.size, answered: mine.length }),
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
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new BadRequestError('A contribution must be above zero');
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
