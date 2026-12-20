/**
 * P50 ticket 09: the card invoice OFX only checks (decision 6 of the user, 19/12/2026). Pure: the service runs the
 * reconciliation and loads the card rows, this answers the three groups.
 *
 *  - matched: the line has a pair in Prumo: already reconciled (its ref is recorded, or the generic importer stored it),
 *    or an exact pair (enrich-exact, consume-future of the same amount; the notification step 6e covers a purchase
 *    confirmed from an Open Finance capture, `notif:of:<id>`, and its future installments). Closing the check records
 *    the refs of those pairs and touches no row (`refsOnly`).
 *  - missing: the bank line has no pair: new purchases, refunds, reversal pairs, advance payments, and the pairs that ask
 *    for a decision (another amount, a sum, a merge, a row of the next month, an ambiguous match).
 *  - extra: card rows of the invoice window (and sheet rows of the month) with no line in the file.
 *
 * Nothing that creates, changes an amount, merges or deletes comes ticked (`uncheckCorrections`): each correction is
 * one confirm with that group alone, after the user's ok.
 */
import type { CardOfxCheck, CardOfxCheckAction, CardOfxCheckMatched, CardOfxCheckMissing, CardOfxTransactionRef } from './card-ofx-import.types.js';
import { totalAdjustWithinLimit } from './installment-replan.js';
import { toCents, type ProposalKind, type ReconcileLine, type ReconcileProposal, type ReconcileResult, type StoredCardRow } from './ofx-reconcile.js';

/** A proposal that only ties a line to the row that already holds it at the same amount: it stays ticked. */
export function isExactPair(proposal: ReconcileProposal, lineByRef: ReadonlyMap<string, ReconcileLine>): boolean {
  if (!proposal.defaultSelected || proposal.ambiguous || proposal.reason !== null || !proposal.target) return false;
  if (proposal.kind === 'enrich-exact') return true;
  if (proposal.kind === 'consume-future') {
    const line = lineByRef.get(proposal.refs[0]!);
    return proposal.refs.length === 1 && !!line && toCents(line.amount) === toCents(proposal.target.amount);
  }
  return false;
}

/** The reconciliation with every proposal but the exact pairs unticked (what the preview answers and its closing counts). */
export function uncheckCorrections(result: ReconcileResult, lines: readonly ReconcileLine[]): ReconcileResult {
  const lineByRef = new Map(lines.map((l) => [l.ref, l]));
  return {
    ...result,
    proposals: result.proposals.map((p) => (p.defaultSelected && !isExactPair(p, lineByRef) ? { ...p, defaultSelected: false } : p)),
  };
}

const ACTION_OF: Record<ProposalKind, CardOfxCheckAction> = {
  create: 'create',
  reversal: 'create',
  'advance-payment': 'create',
  'enrich-near': 'use-bank-amount',
  'enrich-recurrence': 'use-bank-amount',
  'enrich-merge': 'merge',
  'enrich-sum': 'merge',
  'enrich-group': 'merge',
  'enrich-plan': 'merge',
  'enrich-exact': 'same',
  'enrich-neighbour': 'same',
  'consume-future': 'same',
};

function actionOf(proposal: ReconcileProposal, lineByRef: ReadonlyMap<string, ReconcileLine>): CardOfxCheckAction {
  if (proposal.kind === 'consume-future' && proposal.target) {
    const line = lineByRef.get(proposal.refs[0]!);
    if (line && toCents(line.amount) !== toCents(proposal.target.amount)) return 'use-bank-amount';
  }
  return ACTION_OF[proposal.kind];
}

/** Days apart of two YYYY-MM-DD. */
function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/** The bank dates installment 1 on the purchase day; the row typed in cash may be a few days off. */
const IN_CASH_DAYS = 3;

/**
 * Installment 1 of N of a purchase the card holds in cash (one row, no installments, the whole amount within 5 cents per
 * installment, the limit of the replan, P50 14; near the purchase day): the correction is to split that row (P48 04),
 * not to record the line. Unique candidate only.
 */
function inCashRow(line: ReconcileLine, candidates: readonly StoredCardRow[]): StoredCardRow | null {
  const plan = line.installment;
  if (line.kind !== 'purchase' || !plan || plan.number !== 1 || plan.total < 2) return null;
  const found = candidates.filter(
    (row) =>
      row.type === 'EXPENSE' &&
      !row.installmentId &&
      (row.totalInstallments ?? 1) <= 1 &&
      totalAdjustWithinLimit(toCents(row.amount), plan.total, toCents(line.amount)) &&
      daysApart(row.date, line.date) <= IN_CASH_DAYS,
  );
  return found.length === 1 ? found[0]! : null;
}

function toRef(row: StoredCardRow): CardOfxTransactionRef {
  return { transactionId: row.id, description: row.description, amount: row.amount, type: row.type, date: row.date, sourceRef: row.sourceRef };
}

export interface CheckInput {
  lines: readonly ReconcileLine[];
  /** The reconciliation as the preview answers it (`uncheckCorrections`). */
  result: ReconcileResult;
  /** Card rows of the invoice window as stored now. */
  stored: readonly StoredCardRow[];
  period: { start: string; end: string };
  endInclusive: boolean;
  statementTotal: number;
  prumoTotal: number;
}

export function buildCardOfxCheck(input: CheckInput): CardOfxCheck {
  const { lines, result } = input;
  const lineByRef = new Map(lines.map((l) => [l.ref, l]));
  const inPeriod = (date: string) => date >= input.period.start && (input.endInclusive ? date <= input.period.end : date < input.period.end);

  const matched: CardOfxCheckMatched[] = [];
  const orphanRefs: string[] = [];
  lines.forEach((line, i) => {
    const state = result.lines[i]!;
    if (state.status === 'reconciled') {
      matched.push({ group: null, refs: [line.ref], transactionId: state.transactionId, pending: state.reconciledBy === 'legacy' });
    } else if (state.status === 'proposed' && state.group === null) {
      orphanRefs.push(line.ref);
    }
  });

  // Rows some line or proposal speaks of are not extra.
  const members = new Set<string>();
  for (const state of result.lines) if (state.transactionId) members.add(state.transactionId);
  for (const proposal of result.proposals) {
    if (proposal.target) members.add(proposal.target.id);
    for (const row of proposal.absorbed) members.add(row.id);
  }
  const extraRows = new Map<string, StoredCardRow>();
  for (const row of input.stored) if (inPeriod(row.date) && !members.has(row.id)) extraRows.set(row.id, row);
  for (const row of result.sheetOnly) if (!members.has(row.id)) extraRows.set(row.id, row);

  const missing: CardOfxCheckMissing[] = [];
  for (const proposal of result.proposals) {
    if (isExactPair(proposal, lineByRef)) {
      matched.push({ group: proposal.group, refs: proposal.refs, transactionId: proposal.target!.id, pending: true });
      continue;
    }
    let fix: CardOfxCheckMissing['fix'] = null;
    const onlyLine = proposal.refs.length === 1 ? lineByRef.get(proposal.refs[0]!) : undefined;
    // The row held in cash is either left over (extra) or the target of a possible pair of the same day and name.
    const candidates = proposal.kind === 'create' ? [...extraRows.values()] : proposal.reason === 'value-differs' && proposal.target ? [proposal.target] : [];
    const row = onlyLine && candidates.length > 0 ? inCashRow(onlyLine, candidates) : null;
    if (row) {
      const installments = onlyLine!.installment!.total;
      const bankInstallment = toCents(onlyLine!.amount);
      // P50 14: a total that is not N x the bank installment is split as the bank charges it (the total takes the cents)
      fix =
        toCents(row.amount) === bankInstallment * installments
          ? { kind: 'installments', transactionId: row.id, installments }
          : { kind: 'installments', transactionId: row.id, installments, installmentAmountCents: bankInstallment };
    }
    missing.push({ group: proposal.group, kind: proposal.kind, refs: proposal.refs, action: actionOf(proposal, lineByRef), fix });
  }
  for (const ref of orphanRefs) missing.push({ group: null, kind: null, refs: [ref], action: null, fix: null });

  return {
    matched,
    missing,
    extra: [...extraRows.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id.localeCompare(b.id))).map(toRef),
    statementTotal: input.statementTotal,
    prumoTotal: input.prumoTotal,
  };
}
