/**
 * "Ignorar esta diferença" of the installment check (14/12/2026): the user marks a series that differs from the bank and
 * that no rule covers (a purchase and its refund left out of Prumo on purpose). The series is the shop name (normalized),
 * the number of installments and the amount of one installment. It leaves the differences and the Início warning; it
 * comes back when the amount or the number of installments at the bank changes (then it is no longer the same series).
 */

export interface IgnoresDb {
  installmentIgnore: {
    upsert(args: unknown): Promise<{ id: string }>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
}

/** Lower case, no accents, only letters and digits: "Loja*Teste - Shop.com" becomes "loja teste shop com". */
export function normalizeShop(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export async function ignoreSeries(
  db: IgnoresDb,
  input: { householdId: string; accountId: string; description: string; total: number; amountCents: number },
): Promise<{ id: string }> {
  const data = {
    householdId: input.householdId,
    accountId: input.accountId,
    description: normalizeShop(input.description),
    total: input.total,
    amountCents: input.amountCents,
  };
  return db.installmentIgnore.upsert({
    where: { accountId_description_total_amountCents: { accountId: data.accountId, description: data.description, total: data.total, amountCents: data.amountCents } },
    create: data,
    update: {},
    select: { id: true },
  });
}

export async function unignoreSeries(db: IgnoresDb, input: { householdId: string; id: string }): Promise<number> {
  const { count } = await db.installmentIgnore.deleteMany({ where: { id: input.id, householdId: input.householdId } });
  return count;
}
