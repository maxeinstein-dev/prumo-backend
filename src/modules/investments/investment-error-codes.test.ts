import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P49 ticket 14: every refusal of the positions and movements (create a position, buy, sell, income, the manual quote,
 * close a position, delete a movement) carries its own code, with the same English sentence and the same status as
 * before. A value the sentence is about goes in `params`. The test double of Prisma is the one of
 * investments.service.test.ts (no `transaction` model). Invented data only.
 */
const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    account: { findUnique: vi.fn(), update: vi.fn() },
    savingsGoal: { findFirst: vi.fn() },
    investmentPosition: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    investmentMovement: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), delete: vi.fn() },
    assetQuote: { findMany: vi.fn(), upsert: vi.fn() },
    indexRate: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  };
  d.$transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(d));
  return d;
});
vi.mock('../../shared/db/prisma.js', () => ({ prisma: db }));
vi.mock('../../shared/middleware/auth.middleware.js', () => ({
  authMiddleware: () => async () => undefined,
  getAuthUser: () => ({ uid: 'firebase-teste', email: 'pessoa@example.com' }),
}));
vi.mock('../../shared/middleware/authorization.middleware.js', () => ({
  requireEditor: vi.fn(),
  requireHouseholdMember: vi.fn(),
  ensurePersonalHousehold: vi.fn(async () => 'hh-teste'),
  getUserByFirebaseUid: vi.fn(async () => ({ id: 'usuario-teste' })),
}));

const service = await import('./investments.service.js');
const { computePosition, deriveAmounts } = await import('./investments.calc.js');
const { assertAssetClassFitsKind } = await import('./investments.asset-class.js');
const { saveManualQuote } = await import('./manual-quote.js');
const { investmentRoutes } = await import('./investments.routes.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');
const { ERROR_CODES } = await import('../../shared/errors/error-codes.js');

const HH = '00000000-0000-4000-8000-0000000000f0';
const ACC = '00000000-0000-4000-8000-000000000001';
const POS = '00000000-0000-4000-8000-000000000010';
const dec = (n: number) => ({ toNumber: () => n, toString: () => String(n) });
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

const account = (over: Record<string, unknown> = {}) => ({
  id: ACC, householdId: HH, name: 'Corretora Exemplo', type: 'INVESTMENT', isActive: true, balance: dec(700), ...over,
});
const position = (over: Record<string, unknown> = {}) => ({
  id: POS, householdId: HH, accountId: ACC, kind: 'STOCK_EXCHANGE', ticker: 'TEST11', name: 'Fundo Exemplo', savingsGoalId: null,
  indexer: null, rate: null, maturityDate: null, anchorAmount: null, anchorDate: null, closedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'), account: account(), ...over,
});
const fixed = (over: Record<string, unknown> = {}) => position({ kind: 'FIXED_INCOME', ticker: null, indexer: 'CDI', rate: dec(100), ...over });
let n = 0;
const movement = (type: string, date: string, quantity: number | null, amount: number) => ({
  id: `00000000-0000-4000-8000-0000000002${String(++n).padStart(2, '0')}`, householdId: HH, positionId: POS, type, date: day(date),
  quantity: quantity === null ? null : dec(quantity), unitPrice: quantity === null ? null : dec(amount / quantity), amount: dec(amount),
  notes: null, sourceRef: null, outsideCash: false, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
});

beforeEach(() => {
  vi.clearAllMocks();
  db.account.findUnique.mockResolvedValue(account());
  db.investmentPosition.findUnique.mockResolvedValue(position());
  db.investmentPosition.findFirst.mockResolvedValue(null);
  db.investmentMovement.findMany.mockResolvedValue([]);
  db.investmentMovement.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'novo', createdAt: new Date(), ...data }));
  db.$queryRaw.mockResolvedValue([]);
});

/** The refusal of a promise or a function, with its code, status, sentence and params. */
async function refusal(run: () => unknown): Promise<{ code: string; statusCode: number; message: string; params?: unknown }> {
  try {
    await run();
  } catch (e) {
    return e as never;
  }
  throw new Error('expected a refusal');
}

async function expectCode(run: () => unknown, code: string, status: number, message: string | RegExp, params?: Record<string, unknown>) {
  const e = await refusal(run);
  expect(e.code).toBe(code);
  expect(e.statusCode).toBe(status);
  expect(ERROR_CODES[code as keyof typeof ERROR_CODES]?.status).toBe(status);
  if (typeof message === 'string') expect(e.message).toBe(message);
  else expect(e.message).toMatch(message);
  if (params) expect(e.params).toEqual(params);
  else expect(e.params).toBeUndefined();
}

const buy = { type: 'BUY' as const, date: '2026-02-10' };

describe('the account of the position (investments.service.ts)', () => {
  it('a checking account holds no position: POSITION_ACCOUNT_NOT_INVESTMENT', async () => {
    await expectCode(() => service.listPositions(account({ type: 'CHECKING' }) as never, {}), 'POSITION_ACCOUNT_NOT_INVESTMENT', 400, 'Only an investment account holds positions');
  });
  it('an inactive account takes no write: POSITION_ACCOUNT_INACTIVE', async () => {
    await expectCode(
      () => service.createMovement(position({ account: account({ isActive: false }) }) as never, { ...buy, quantity: 1, amount: 9 }),
      'POSITION_ACCOUNT_INACTIVE', 400, 'The account is inactive',
    );
  });
});

describe('creating a position', () => {
  it('fixed income has no ticker: POSITION_FIXED_INCOME_NO_TICKER', async () => {
    await expectCode(
      () => service.createPosition(account() as never, { kind: 'FIXED_INCOME', ticker: 'TEST11', name: 'CDB Exemplo', indexer: 'CDI', rate: 100 } as never),
      'POSITION_FIXED_INCOME_NO_TICKER', 400, 'A fixed income position has no ticker',
    );
  });
  it('fixed income needs the indexer and the rate: POSITION_FIXED_INCOME_FIELDS', async () => {
    await expectCode(
      () => service.createPosition(account() as never, { kind: 'FIXED_INCOME', name: 'CDB Exemplo' } as never),
      'POSITION_FIXED_INCOME_FIELDS', 400, 'A fixed income position needs the indexer and the rate',
    );
  });
  it('the exchange needs the ticker: POSITION_TICKER_REQUIRED', async () => {
    await expectCode(
      () => service.createPosition(account() as never, { kind: 'STOCK_EXCHANGE', name: 'Fundo Exemplo' } as never),
      'POSITION_TICKER_REQUIRED', 400, 'A stock exchange position needs the ticker',
    );
  });
  it('a coin needs its code: POSITION_COIN_CODE_INVALID', async () => {
    await expectCode(
      () => service.createPosition(account() as never, { kind: 'CRYPTO', ticker: 'moeda exemplo', name: 'Moeda Exemplo' } as never),
      'POSITION_COIN_CODE_INVALID', 400, 'A crypto position needs the code of the coin (letters and digits, such as BTC)',
    );
  });
  it('indexer, rate, maturity and anchor are for fixed income, on create and on edit: POSITION_ONLY_FIXED_INCOME_FIELDS', async () => {
    await expectCode(
      () => service.createPosition(account() as never, { kind: 'STOCK_EXCHANGE', ticker: 'TEST11', name: 'Fundo Exemplo', indexer: 'CDI' } as never),
      'POSITION_ONLY_FIXED_INCOME_FIELDS', 400, 'Indexer, rate, maturity and anchor are for fixed income only',
    );
    await expectCode(
      () => service.updatePosition(position() as never, { indexer: 'CDI' } as never),
      'POSITION_ONLY_FIXED_INCOME_FIELDS', 400, 'Indexer, rate, maturity and anchor are for fixed income only',
    );
  });
  it('an open position with the same ticker: POSITION_EXISTS (409), also from a capture', async () => {
    db.investmentPosition.findFirst.mockResolvedValue({ id: 'outra', study: false });
    await expectCode(
      () => service.createPosition(account() as never, { kind: 'STOCK_EXCHANGE', ticker: 'TEST11', name: 'Fundo Exemplo' } as never),
      'POSITION_EXISTS', 409, 'There is already an open position with this ticker in the account',
    );
    await expectCode(
      () => service.createStockPositionInTx(db as never, account() as never, { ticker: 'TEST11', name: 'Fundo Exemplo' }),
      'POSITION_EXISTS', 409, 'There is already an open position with this ticker in the account',
    );
  });
});

describe('the asset class (investments.asset-class.ts)', () => {
  it('a class of another kind: POSITION_CLASS_MISMATCH, with the class and the kind', async () => {
    await expectCode(() => assertAssetClassFitsKind('FIXED_INCOME', 'STOCK'), 'POSITION_CLASS_MISMATCH', 400,
      'The asset class STOCK does not fit a FIXED_INCOME position', { assetClass: 'STOCK', kind: 'FIXED_INCOME' });
  });
  it('a coin takes only the class CRYPTO: POSITION_CLASS_MISMATCH', async () => {
    await expectCode(() => assertAssetClassFitsKind('CRYPTO', 'ETF'), 'POSITION_CLASS_MISMATCH', 400,
      'The asset class ETF does not fit a CRYPTO position', { assetClass: 'ETF', kind: 'CRYPTO' });
  });
});

describe('closing a position', () => {
  it('with shares left: POSITION_NOT_EMPTY', async () => {
    db.investmentMovement.findMany.mockResolvedValue([movement('OPENING', '2026-01-10', 7, 700)]);
    await expectCode(() => service.updatePosition(position() as never, { closed: true } as never), 'POSITION_NOT_EMPTY', 400,
      'Sell or redeem the whole position before closing it');
  });
});

describe('movements', () => {
  it('a closed position takes no movement, from the screen or from a capture: POSITION_CLOSED', async () => {
    const closed = position({ closedAt: day('2026-06-01') }) as never;
    await expectCode(() => service.createMovement(closed, { type: 'INCOME', date: '2026-07-01', amount: 3 }), 'POSITION_CLOSED', 400, 'The position is closed');
    await expectCode(() => service.createMovementInTx(db as never, closed, { type: 'INCOME', date: '2026-07-01', amount: 3 }), 'POSITION_CLOSED', 400, 'The position is closed');
  });
  it('a coin pays no income: MOVEMENT_CRYPTO_NO_INCOME', async () => {
    await expectCode(() => service.createMovement(position({ kind: 'CRYPTO', ticker: 'XYZC' }) as never, { type: 'INCOME', date: '2026-02-10', amount: 3 }),
      'MOVEMENT_CRYPTO_NO_INCOME', 400, 'A crypto position pays no income');
  });
  it('an income and a fixed income movement carry only the amount: MOVEMENT_ONLY_AMOUNT', async () => {
    await expectCode(() => service.createMovement(position() as never, { type: 'INCOME', date: '2026-02-10', quantity: 1, amount: 3 }),
      'MOVEMENT_ONLY_AMOUNT', 400, 'An income carries only the amount');
    await expectCode(() => service.createMovement(fixed() as never, { ...buy, quantity: 1, amount: 90 }),
      'MOVEMENT_ONLY_AMOUNT', 400, 'A fixed income movement carries only the amount (no quantity or unit price)');
  });
  it('without the amount: MOVEMENT_AMOUNT_REQUIRED', async () => {
    await expectCode(() => service.createMovement(position() as never, { type: 'INCOME', date: '2026-02-10' }), 'MOVEMENT_AMOUNT_REQUIRED', 400, 'Inform the amount');
  });
  it('without the quantity: MOVEMENT_QUANTITY_REQUIRED', async () => {
    await expectCode(() => service.createMovement(position() as never, { ...buy, amount: 90 }), 'MOVEMENT_QUANTITY_REQUIRED', 400, 'Inform the quantity');
  });
  it('without the amount and the unit price: MOVEMENT_PRICE_REQUIRED (service and calc)', async () => {
    await expectCode(() => service.createMovement(position() as never, { ...buy, quantity: 1 }), 'MOVEMENT_PRICE_REQUIRED', 400, 'Inform the amount or the unit price');
    await expectCode(() => deriveAmounts({ quantity: 3 }), 'MOVEMENT_PRICE_REQUIRED', 400, 'Inform the amount or the unit price');
  });
  it('an amount that rounds to zero: MOVEMENT_AMOUNT_ROUNDS_TO_ZERO', async () => {
    await expectCode(() => service.createMovement(position() as never, { ...buy, quantity: 0.001, unitPrice: 0.001 }),
      'MOVEMENT_AMOUNT_ROUNDS_TO_ZERO', 400, 'The amount rounds to zero');
  });
  it('selling more than the position holds: POSITION_SELL_TOO_MUCH, with the holding, the sale and the day', async () => {
    db.investmentMovement.findMany.mockResolvedValue([movement('OPENING', '2026-01-10', 2, 200)]);
    await expectCode(() => service.createMovement(position() as never, { type: 'SELL', date: '2026-02-10', quantity: 3, amount: 330 }),
      'POSITION_SELL_TOO_MUCH', 400, 'Cannot sell more than the position holds on 2026-02-10 (holds 2, selling 3)',
      { holds: 2, selling: 3, date: '2026-02-10' });
    expect(db.investmentMovement.create).not.toHaveBeenCalled();
  });
  it('more units than a position may hold: POSITION_QUANTITY_TOO_LARGE, with the maximum', async () => {
    await expectCode(
      () => computePosition('STOCK_EXCHANGE', [{ type: 'BUY', date: '2026-02-10', createdAt: new Date(), quantity: 90_000_001, amountCents: 100 }]),
      'POSITION_QUANTITY_TOO_LARGE', 400, 'A position cannot hold more than 90,000,000 units (on 2026-02-10)', { max: 90_000_000 },
    );
  });
  it('a repeated sourceRef: MOVEMENT_EXISTS (409)', async () => {
    db.investmentMovement.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expectCode(() => service.createMovement(position() as never, { type: 'INCOME', date: '2026-02-10', amount: 3, sourceRef: 'xp:exemplo' }),
      'MOVEMENT_EXISTS', 409, 'A movement with this sourceRef already exists');
  });
  it('deleting a movement a later sale needs: MOVEMENT_DELETE_BREAKS_SALE', async () => {
    const opening = movement('BUY', '2026-02-01', 4, 400);
    db.investmentMovement.findMany.mockResolvedValue([opening, movement('SELL', '2026-03-01', 4, 480)]);
    await expectCode(() => service.deleteMovement(position() as never, opening.id), 'MOVEMENT_DELETE_BREAKS_SALE', 400,
      'Deleting this movement would leave a later sale without the holding it needs');
    expect(db.investmentMovement.delete).not.toHaveBeenCalled();
  });
});

describe('the manual quote (manual-quote.ts)', () => {
  it('fixed income has no quote: QUOTE_ONLY_STOCK_EXCHANGE', async () => {
    await expectCode(() => saveManualQuote(fixed() as never, { date: '2026-12-04', close: 10 }), 'QUOTE_ONLY_STOCK_EXCHANGE', 400,
      'Only a stock exchange or crypto position has a quote');
  });
  it('a closed position takes no quote: POSITION_CLOSED', async () => {
    await expectCode(() => saveManualQuote(position({ closedAt: day('2026-11-30') }) as never, { date: '2026-12-04', close: 10 }), 'POSITION_CLOSED', 400,
      'The position is closed');
  });
});

describe('through the route: the whole answer', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    app.setErrorHandler(errorHandler);
    await app.register(investmentRoutes, { prefix: '/investments' });
    await app.ready();
  });
  afterAll(() => app.close());

  it('POST /positions/:id/movements selling too much answers 400 with the code, the same sentence and the params', async () => {
    db.investmentMovement.findMany.mockResolvedValue([movement('OPENING', '2026-01-10', 2, 200)]);
    const res = await app.inject({ method: 'POST', url: `/investments/positions/${POS}/movements`, payload: { type: 'SELL', date: '2026-02-10', quantity: 3, amount: 330 } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      success: false,
      error: {
        code: 'POSITION_SELL_TOO_MUCH',
        message: 'Cannot sell more than the position holds on 2026-02-10 (holds 2, selling 3)',
        params: { holds: 2, selling: 3, date: '2026-02-10' },
      },
    });
  });
});
