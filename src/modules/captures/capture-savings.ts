/** The draft of a move of a savings of a goal (written by the Open Finance import, open-finance.import.ts). */
export const SAVINGS_MOVE_KIND = 'SAVINGS_MOVE';

export function isSavingsMove(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') return false;
  const { kind, savingsId } = parsed as { kind?: unknown; savingsId?: unknown };
  return kind === SAVINGS_MOVE_KIND && typeof savingsId === 'string';
}
