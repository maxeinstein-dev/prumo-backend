/**
 * "Essential" categories (P39 L2): the household marks the expense categories that are not a place to cut (housing,
 * health, education...). "Onde cortar" (review) leaves them out. A row of `category_essentials` means marked.
 *
 * Defaults: a new household starts with Moradia, Contas, Saúde and Educação marked, and a new custom category starts
 * marked when its name is one the default spending groups know for housing (Casa) or health and education. Nothing here
 * runs on households or categories that already exist: their marks are applied by hand.
 */
import type { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { lockCustomCategory } from '../../shared/utils/categoryLock.js';
import { CodedError } from '../../shared/errors/index.js';
import { CategoryName, CategoryType, getCategoriesByType } from '../../shared/enums/index.js';
import { isCustomCategoryName, normalizeCategoryName, toCustomCategoryName } from '../../shared/utils/categoryHelpers.js';
import { DEFAULT_GROUPS } from '../category-groups/category-groups.defaults.js';

type Db = Pick<Prisma.TransactionClient, 'categoryEssential'>;

/** System expense categories that start marked: the ones of the Casa group, plus health and education. */
export const DEFAULT_ESSENTIAL_SYSTEM: readonly CategoryName[] = [
  ...(DEFAULT_GROUPS.find((g) => g.isHousing)?.system ?? []),
  CategoryName.HEALTHCARE,
  CategoryName.EDUCATION,
];

/** Custom category names (normalized) that start marked. */
const DEFAULT_ESSENTIAL_CUSTOM: ReadonlySet<string> = new Set([
  ...(DEFAULT_GROUPS.find((g) => g.isHousing)?.customNames ?? []),
  'saude',
  'educacao',
]);

export function startsEssential(customName: string): boolean {
  return DEFAULT_ESSENTIAL_CUSTOM.has(normalizeCategoryName(customName));
}

/** The marked categoryNames of a household (system enum values and CUSTOM:<id>). */
export async function loadEssentialNames(db: Db, householdId: string): Promise<Set<string>> {
  const rows = await db.categoryEssential.findMany({ where: { householdId }, select: { categoryName: true } });
  return new Set(rows.map((r) => r.categoryName));
}

/** A new household starts with the system defaults marked. Idempotent. */
export async function seedDefaultEssentials(db: Db, householdId: string): Promise<void> {
  await db.categoryEssential.createMany({
    data: DEFAULT_ESSENTIAL_SYSTEM.map((categoryName) => ({ householdId, categoryName })),
    skipDuplicates: true,
  });
}

/** A new custom category of the household starts marked when its name asks for it. */
export async function markIfStartsEssential(db: Db, householdId: string, category: { id: string; name: string; type: string }): Promise<void> {
  if (category.type !== CategoryType.EXPENSE || !startsEssential(category.name)) return;
  await db.categoryEssential.createMany({ data: [{ householdId, categoryName: toCustomCategoryName(category.id) }], skipDuplicates: true });
}

/**
 * Marks or unmarks an expense category of the household (system, or a custom one of its own). Idempotent. A custom
 * category is share-locked in the same transaction, so a merge or delete of it cannot leave an orphan mark.
 */
export async function setEssential(householdId: string, categoryName: string, essential: boolean): Promise<{ categoryName: string; isEssential: boolean }> {
  const refused = () => new CodedError('CATEGORY_ESSENTIAL_ONLY_EXPENSE', 'Only expense categories of the household can be marked essential');
  if (!isCustomCategoryName(categoryName) && !getCategoriesByType(CategoryType.EXPENSE).includes(categoryName as CategoryName)) throw refused();
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (isCustomCategoryName(categoryName)) {
      const type = await lockCustomCategory(tx, householdId, categoryName).catch(() => null);
      if (type !== CategoryType.EXPENSE) throw refused();
    }
    if (essential) {
      await tx.categoryEssential.createMany({ data: [{ householdId, categoryName }], skipDuplicates: true });
    } else {
      await tx.categoryEssential.deleteMany({ where: { householdId, categoryName } });
    }
  });
  return { categoryName, isEssential: essential };
}
