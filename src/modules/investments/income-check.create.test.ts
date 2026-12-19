import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CodedError } from '../../shared/errors/index.js';
import { createMovement, loadPosition } from './investments.service.js';
import { createIncomeMovement } from './income-check.js';

/** Carteira L11: the launch writes through the same service of the position screen, with the Pluggy reference. */
vi.mock('../../shared/db/prisma.js', () => ({ prisma: {} }));
vi.mock('./investments.service.js', () => ({ loadPosition: vi.fn(), createMovement: vi.fn() }));

const position = { id: 'pos-fii', householdId: 'hh', closedAt: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadPosition).mockResolvedValue(position as never);
  vi.mocked(createMovement).mockResolvedValue({} as never);
});

describe('createIncomeMovement', () => {
  it('creates an INCOME with the amount in reais and the reference pluggy:<id>', async () => {
    const result = await createIncomeMovement('hh')('pos-fii', { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' });
    expect(result).toBe('created');
    expect(createMovement).toHaveBeenCalledWith(position, {
      type: 'INCOME',
      date: '2026-11-13',
      amount: 3.68,
      sourceRef: 'pluggy:tx-1',
      notes: 'Lançado pela conferência do Open Finance',
    });
  });

  it('a repeated reference is "exists", a closed position is "closed", another household is refused', async () => {
    vi.mocked(createMovement).mockRejectedValueOnce(new CodedError('MOVEMENT_EXISTS', 'dup'));
    expect(await createIncomeMovement('hh')('pos-fii', { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' })).toBe('exists');
    vi.mocked(createMovement).mockRejectedValueOnce(new CodedError('POSITION_CLOSED', 'The position is closed'));
    expect(await createIncomeMovement('hh')('pos-fii', { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' })).toBe('closed');
    await expect(createIncomeMovement('other')('pos-fii', { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' })).rejects.toThrow();
  });

  it('P49 ticket 14: "closed" is decided by the code POSITION_CLOSED, not by the English sentence', async () => {
    const coded = (code: string, message: string) => Object.assign(new Error(message), { statusCode: 400, code });
    vi.mocked(createMovement).mockRejectedValueOnce(coded('POSITION_CLOSED', 'A sentence that changed'));
    expect(await createIncomeMovement('hh')('pos-fii', { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' })).toBe('closed');
    // another refusal whose sentence happens to say "closed" is not a closed position
    vi.mocked(createMovement).mockRejectedValueOnce(coded('POSITION_ACCOUNT_INACTIVE', 'The account was closed'));
    await expect(createIncomeMovement('hh')('pos-fii', { date: '2026-11-13', amountCents: 368, sourceRef: 'pluggy:tx-1' })).rejects.toMatchObject({ code: 'POSITION_ACCOUNT_INACTIVE' });
  });
});
