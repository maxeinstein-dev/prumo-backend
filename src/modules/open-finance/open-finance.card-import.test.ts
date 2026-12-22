import { describe, expect, it, vi } from 'vitest';

import { importOpenFinance, type ImportDb } from './open-finance.import.js';
import { PluggyError, type PluggyAccount, type PluggyClient, type PluggyTransaction } from './pluggy.client.js';

/**
 * P50 02: a card purchase only the bank saw becomes a capture in the box. Invented ids, names and values only.
 * One Pluggy item with a checking account (PW -> ACC_W) and a card (PC -> CARD).
 */
const HH = 'abababab-abab-4bab-8bab-abababababab';
const OWNER = '99999999-9999-4999-8999-999999999999';
const ITEM = 'aaaaaaaa-0000-4000-8000-00000000000a';
const PW = 'bbbbbbbb-0000-4000-8000-0000000000a1';
const PC = 'bbbbbbbb-0000-4000-8000-0000000000c1';
const ACC_W = 'cccccccc-0000-4000-8000-000000000001';
const CARD = 'cccccccc-0000-4000-8000-0000000000c1';

let seq = 0;
const tid = () => `eeeeeeee-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
/** A card line: a purchase is a DEBIT with a positive amount (Pluggy's card accounts). */
const buy = (date: string, amount: number, description: string, extra: Partial<PluggyTransaction> = {}): PluggyTransaction => ({
  id: tid(),
  accountId: PC,
  date,
  amount,
  description,
  type: 'DEBIT',
  status: 'POSTED',
  ...extra,
});
const account = (id: string, type: 'BANK' | 'CREDIT'): PluggyAccount => ({
  id,
  itemId: ITEM,
  type,
  subtype: type === 'BANK' ? 'CHECKING_ACCOUNT' : 'CREDIT_CARD',
  name: 'Conta',
  marketingName: null,
  number: '0000',
  balance: 0,
  currencyCode: 'BRL',
});

function fakeClient(tx: Record<string, PluggyTransaction[]>, options: { cardFails?: boolean } = {}): PluggyClient {
  return {
    checkCredentials: vi.fn(async () => 'ok' as const),
    getItem: vi.fn(async (id: string) => ({ id, status: 'UPDATED', executionStatus: 'SUCCESS', consentExpiresAt: null, connectorName: null })),
    listAccounts: vi.fn(async () => [account(PW, 'BANK'), account(PC, 'CREDIT')]),
    listInvestments: vi.fn(async () => []),
    listBills: vi.fn(async () => []),
    listCards: vi.fn(async () => []),
    listTransactions: vi.fn(async (accountId: string) => {
      if (accountId === PC && options.cardFails) throw new PluggyError('http', 500);
      return tx[accountId] ?? [];
    }),
  };
}

type Row = Record<string, any>;

function fakeDb(options: { importFrom?: string | null; prumo?: Row[]; refs?: Row[]; captures?: Row[]; cardType?: string; rules?: Row[]; cardRules?: Row[] } = {}) {
  const importFrom = options.importFrom === undefined ? null : options.importFrom;
  const at = importFrom ? new Date(`${importFrom}T00:00:00Z`) : null;
  const state = {
    links: [
      { id: 'link-w', pluggyItemId: ITEM, pluggyAccountId: PW, accountId: ACC_W, importFrom: at, lastSyncAt: null, lastError: null },
      { id: 'link-c', pluggyItemId: ITEM, pluggyAccountId: PC, accountId: CARD, importFrom: at, lastSyncAt: null, lastError: null },
    ] as Row[],
    refs: [...(options.refs ?? [])] as Row[],
    captures: [...(options.captures ?? [])] as Row[],
  };
  const db = {
    openFinanceLink: {
      findMany: vi.fn(async () => state.links),
      update: vi.fn(async ({ where, data }: Row) => Object.assign(state.links.find((l) => l.id === where.id)!, data)),
    },
    account: { findMany: vi.fn(async () => [{ id: ACC_W, type: 'CHECKING' }, { id: CARD, type: options.cardType ?? 'CREDIT' }]) },
    openFinanceSavings: { findMany: vi.fn(async () => []) },
    transaction: { findMany: vi.fn(async () => options.prumo ?? []) },
    transactionExternalRef: {
      findMany: vi.fn(async () => state.refs),
      createMany: vi.fn(async ({ data }: Row) => {
        for (const r of data) if (!state.refs.some((x) => x.ref === r.ref)) state.refs.push(r);
        return { count: data.length };
      }),
    },
    capturedNotification: {
      findMany: vi.fn(async () => state.captures),
      createMany: vi.fn(async ({ data }: Row) => {
        for (const c of data) if (!state.captures.some((x) => x.dedupKey === c.dedupKey)) state.captures.push({ id: `cap-${c.dedupKey}`, ...c });
        return { count: data.length };
      }),
      // P50 04: the merge writes the bank data into a notification only while it is still PENDING.
      updateMany: vi.fn(async ({ where, data }: Row) => {
        const rows = state.captures.filter((c) => c.id === where.id && c.householdId === where.householdId && c.status === where.status);
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    // P50 04: the card of a notification comes from the same account rules as its suggestion.
    captureAccountRule: { findMany: vi.fn(async () => options.rules ?? []) },
    captureCardRule: { findMany: vi.fn(async () => options.cardRules ?? []) },
    householdMember: { findFirst: vi.fn(async () => ({ userId: OWNER })) },
  };
  return { db: db as unknown as ImportDb, raw: db, state };
}

const NOW = new Date('2026-12-10T15:00:00.000Z');
const cardCaptures = (state: { captures: Row[] }) => state.captures.filter((c) => c.package === 'open-finance' && c.parsed?.kind === 'CARD_PURCHASE');
const prumoExpense = (id: string, date: string, amount: string, over: Row = {}) => ({
  id,
  type: 'EXPENSE',
  accountId: CARD,
  fromAccountId: null,
  toAccountId: null,
  amount,
  date: new Date(`${date}T00:00:00Z`),
  description: 'Lançada antes',
  paid: true,
  totalInstallments: null,
  ...over,
});

describe('importOpenFinance: card purchases only the bank saw (P50 02)', () => {
  it('a POSTED purchase Prumo does not have becomes a capture in the box, with the card, the value, the day and the place', async () => {
    const line = buy('2026-12-08', 84.9, 'Padaria Exemplo');
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(cardCaptures(state)).toHaveLength(1);
    expect(cardCaptures(state)[0]).toMatchObject({
      householdId: HH,
      userId: OWNER,
      package: 'open-finance',
      title: 'Open Finance',
      status: 'PENDING',
      dedupKey: `of:${line.id}`,
      text: 'Padaria Exemplo',
      postedAt: new Date('2026-12-08T15:00:00.000Z'),
      parsed: {
        kind: 'CARD_PURCHASE',
        type: 'EXPENSE',
        method: 'CREDIT',
        amountCents: 8490,
        amount: 84.9,
        description: 'Padaria Exemplo',
        merchant: 'Padaria Exemplo',
        accountId: CARD,
        source: 'open-finance',
        pluggyTransactionId: line.id,
      },
    });
    expect(result).toMatchObject({ cardDrafts: 1, cardRefs: 0, drafts: 0 });
  });

  it('running again creates no second capture', async () => {
    const { db, state, raw } = fakeDb({ importFrom: '2026-12-01' });
    const client = fakeClient({ [PC]: [buy('2026-12-08', 84.9, 'Padaria Exemplo')] });

    await importOpenFinance({ householdId: HH, db, client, now: NOW });
    raw.capturedNotification.createMany.mockClear();
    const again = await importOpenFinance({ householdId: HH, db, client, now: NOW });

    expect(again).toMatchObject({ cardDrafts: 0, cardRefs: 0 });
    expect(raw.capturedNotification.createMany).not.toHaveBeenCalled();
    expect(cardCaptures(state)).toHaveLength(1);
  });

  it('first run: the card starts today (import_from is written), so the purchases of the past month never become captures', async () => {
    const old = buy('2026-12-03', 31.17, 'Mercado Exemplo');
    const fresh = buy('2026-12-10', 12.13, 'Banca Exemplo');
    const { db, state } = fakeDb({ importFrom: null });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [old, fresh] }), now: NOW });

    expect(state.links.find((l) => l.id === 'link-c')!.importFrom).toEqual(new Date('2026-12-10T00:00:00Z'));
    expect(cardCaptures(state).map((c) => c.parsed.pluggyTransactionId)).toEqual([fresh.id]);
    expect(result.cardDrafts).toBe(1);
  });

  it('a purchase before the start of the card import never becomes a capture, even on a later run', async () => {
    const before = buy('2026-11-30', 45.19, 'Livraria Exemplo');
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [before] }), now: NOW });

    expect(cardCaptures(state)).toEqual([]);
    expect(result.cardDrafts).toBe(0);
  });

  it('a purchase Prumo already has on the card (same value, up to 3 days away) only gets the bank reference', async () => {
    const line = buy('2026-12-08', 84.9, 'Padaria Exemplo');
    // Typed by hand, by a notification or by the invoice OFX: two days before the bank's day.
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-1', '2026-12-06', '84.90')] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(cardCaptures(state)).toEqual([]);
    expect(state.refs).toEqual([{ householdId: HH, transactionId: 'p-1', ref: `pluggy:${line.id}` }]);
    expect(result).toMatchObject({ cardRefs: 1, cardDrafts: 0 });
  });

  it('the reference also reaches purchases before the start (the past is only referenced), and never one 4 days away nor another card', async () => {
    const old = buy('2026-11-20', 20.23, 'Mercado Exemplo');
    const far = buy('2026-12-08', 33.29, 'Loja Longe');
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      prumo: [
        prumoExpense('p-old', '2026-11-20', '20.23'),
        prumoExpense('p-far', '2026-12-04', '33.29'),
        prumoExpense('p-other', '2026-12-08', '33.29', { accountId: ACC_W }),
      ],
    });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [old, far] }), now: NOW });

    expect(state.refs.map((r) => r.transactionId)).toEqual(['p-old']);
    expect(cardCaptures(state).map((c) => c.parsed.pluggyTransactionId)).toEqual([far.id]);
  });

  it('a Prumo purchase already referenced to another bank line, or in installments, is not taken', async () => {
    const line = buy('2026-12-08', 50.31, 'Loja Exemplo');
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      refs: [{ householdId: HH, transactionId: 'p-taken', ref: 'pluggy:outra-linha' }],
      prumo: [prumoExpense('p-taken', '2026-12-08', '50.31'), prumoExpense('p-inst', '2026-12-08', '50.31', { totalInstallments: 3 })],
    });

    // The other line is still listed (P50 15: a transaction is only released when its line is gone from the bank).
    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line, buy('2026-12-08', 50.31, 'Loja Exemplo', { id: 'outra-linha' })] }), now: NOW });

    expect(state.refs).toHaveLength(1);
    expect(cardCaptures(state)).toHaveLength(1);
  });

  it('a payment received and an installment 2 of N do not become captures here (refunds: P50 07)', async () => {
    const lines = [
      buy('2026-12-08', 900.43, 'Pagamento recebido', { type: 'CREDIT' }),
      buy('2026-12-08', 100.47, 'Loja Parcelada', { installment: { number: 2, total: 3, billMonth: '2027-02' } }),
    ];
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: lines }), now: NOW });

    expect(cardCaptures(state)).toEqual([]);
    expect(state.refs).toEqual([]);
    expect(result).toMatchObject({ cardDrafts: 0, cardRefs: 0 });
  });

  it('a purchase whose notification is still waiting in the box is left for the next run (no second capture)', async () => {
    const notification = {
      householdId: HH,
      package: 'com.nu.production',
      dedupKey: 'notif-1',
      status: 'PENDING',
      postedAt: new Date('2026-12-08T18:05:00.000Z'),
      parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 8490 },
    };
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [buy('2026-12-08', 84.9, 'Padaria Exemplo')] }), now: NOW });

    expect(state.captures).toEqual([notification]);
    expect(result.cardDrafts).toBe(0);
  });

  it('the day of the capture is the Sao Paulo day of the instant the bank sends', async () => {
    // 22:30 on 08/12 in Sao Paulo is 01:30 on 09/12 in UTC.
    const line = buy('2026-12-09', 84.9, 'Padaria Exemplo', { at: '2026-12-09T01:30:00.000Z' });
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(cardCaptures(state)[0].postedAt).toEqual(new Date('2026-12-08T15:00:00.000Z'));
  });

  it('the card ending the bank sends goes into the reading', async () => {
    const line = buy('2026-12-08', 84.9, 'Padaria Exemplo', { card: { cardLast4: '4321' } });
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(cardCaptures(state)[0].parsed.cardLast4).toBe('4321');
  });

  it('a card linked to a Prumo account that is not a card is not read', async () => {
    const { db, state } = fakeDb({ importFrom: '2026-12-01', cardType: 'CHECKING' });
    const client = fakeClient({ [PC]: [buy('2026-12-08', 84.9, 'Padaria Exemplo')] });

    await importOpenFinance({ householdId: HH, db, client, now: NOW });

    expect(state.captures).toEqual([]);
    expect(client.listTransactions).not.toHaveBeenCalledWith(PC, expect.anything());
  });

  it('the bank account keeps its drafts when the card cannot be read; the card link keeps the error', async () => {
    const pix: PluggyTransaction = { id: tid(), accountId: PW, date: '2026-12-08', amount: -7.53, description: 'Pagamento com Pix Feira', type: 'DEBIT', status: 'POSTED' };
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PW]: [pix] }, { cardFails: true }), now: NOW });

    expect(result.drafts).toBe(1);
    expect(state.captures.map((c) => c.parsed.kind)).toEqual(['PIX_OUT']);
    expect(result.cardFailed).toEqual([{ itemId: ITEM, reason: 'Pluggy answered with an error (HTTP 500)' }]);
    expect(state.links.find((l) => l.id === 'link-c')!.lastError).toBe('Pluggy answered with an error (HTTP 500)');
    expect(state.links.find((l) => l.id === 'link-w')!.lastError).toBeNull();
    expect(result.blocked).toEqual([]);
  });
});

describe('importOpenFinance: a purchase in installments the bank lists (P50 03)', () => {
  const part = (number: number, extra: Partial<PluggyTransaction> = {}) =>
    buy('2026-12-08', 100, 'Loja Exemplo', { installment: { number, total: 3, billMonth: `2027-0${number}` }, card: { totalAmount: 300 }, ...extra });
  const prumoPart = (id: string, number: number, date: string, amount = '100.00') =>
    prumoExpense(id, date, amount, { installmentId: 'plano-1', installmentNumber: number, totalInstallments: 3 });

  it('installment 1 of 3 and the installments 2 and 3 of the same purchase become ONE capture in 3x with the total', async () => {
    const [first, second, third] = [part(1), part(2), part(3)];
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first!, second!, third!] }), now: NOW });

    expect(cardCaptures(state)).toHaveLength(1);
    expect(cardCaptures(state)[0]).toMatchObject({
      dedupKey: `of:${first!.id}`,
      parsed: {
        kind: 'CARD_PURCHASE',
        type: 'EXPENSE',
        method: 'CREDIT',
        amountCents: 30000,
        amount: 300,
        installments: 3,
        installmentAmountCents: 10000,
        billMonth: '2027-01',
        accountId: CARD,
        pluggyTransactionId: first!.id,
      },
    });
    expect(result.cardDrafts).toBe(1);
  });

  it('without the total from the bank, the total is the installment times N', async () => {
    const first = part(1, { card: {} });
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first] }), now: NOW });

    expect(cardCaptures(state)[0].parsed).toMatchObject({ amountCents: 30000, installments: 3, installmentAmountCents: 10000 });
  });

  it('installments 2 and 3 alone (the series started before) never become captures', async () => {
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [part(2), part(3)] }), now: NOW });

    expect(cardCaptures(state)).toEqual([]);
    expect(result.cardDrafts).toBe(0);
  });

  it('a series Prumo already has: each listed installment gets the reference of the installment of the same number, no capture', async () => {
    const [first, second] = [part(1), part(2, { date: '2027-01-02' })];
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      prumo: [prumoPart('p-1', 1, '2026-12-08'), prumoPart('p-2', 2, '2027-01-08'), prumoPart('p-3', 3, '2027-02-08')],
    });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first!, second!] }), now: NOW });

    expect(cardCaptures(state)).toEqual([]);
    expect(state.refs).toEqual([
      { householdId: HH, transactionId: 'p-1', ref: `pluggy:${first!.id}` },
      { householdId: HH, transactionId: 'p-2', ref: `pluggy:${second!.id}` },
    ]);
    expect(result).toMatchObject({ cardRefs: 2, cardDrafts: 0 });
  });

  it('a 1-cent difference on the installment (the leftover cents of the division) still pairs', async () => {
    const first = buy('2026-12-08', 33.33, 'Loja Exemplo', { installment: { number: 1, total: 3, billMonth: '2027-01' } });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoPart('p-1', 1, '2026-12-08', '33.34')] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first] }), now: NOW });

    expect(cardCaptures(state)).toEqual([]);
    expect(state.refs.map((r) => r.transactionId)).toEqual(['p-1']);
  });

  it('an installment of another plan size or another card is not taken', async () => {
    const first = part(1);
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      prumo: [
        prumoExpense('p-6x', '2026-12-08', '100.00', { installmentNumber: 1, totalInstallments: 6 }),
        prumoExpense('p-other', '2026-12-08', '100.00', { installmentNumber: 1, totalInstallments: 3, accountId: ACC_W }),
        prumoExpense('p-cash', '2026-12-08', '100.00'),
      ],
    });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first] }), now: NOW });

    expect(state.refs).toEqual([]);
    expect(cardCaptures(state)).toHaveLength(1);
  });

  it('after the capture is confirmed (installment 1 referenced), running again creates no capture for any installment', async () => {
    const [first, second, third] = [part(1), part(2), part(3)];
    const { db, state, raw } = fakeDb({
      importFrom: '2026-12-01',
      refs: [{ householdId: HH, transactionId: 'p-1', ref: `pluggy:${first!.id}` }],
      prumo: [prumoPart('p-1', 1, '2026-12-08'), prumoPart('p-2', 2, '2027-01-08'), prumoPart('p-3', 3, '2027-02-08')],
    });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first!, second!, third!] }), now: NOW });

    expect(raw.capturedNotification.createMany).not.toHaveBeenCalled();
    expect(cardCaptures(state)).toEqual([]);
    expect(result.cardDrafts).toBe(0);
  });

  it('a notification of the purchase (its total) still waiting in the box leaves the installment 1 for the next run', async () => {
    const notification = {
      householdId: HH,
      package: 'com.nu.production',
      dedupKey: 'notif-3x',
      status: 'PENDING',
      postedAt: new Date('2026-12-08T18:05:00.000Z'),
      parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 30000 },
    };
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [part(1)] }), now: NOW });

    expect(state.captures).toEqual([notification]);
  });

  it('installment 1 of a purchase Prumo has as one expense of the whole total: no new purchase and no reference (P50 06 offers the fix)', async () => {
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-cash', '2026-12-08', '300.00')] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [part(1)] }), now: NOW });

    expect(cardCaptures(state).filter((c) => !c.parsed.adjust)).toEqual([]);
    expect(state.refs).toEqual([]);
  });
});

describe('importOpenFinance: the notification and the bank line of the same purchase become one capture (P50 04)', () => {
  const CARD_B = 'cccccccc-0000-4000-8000-0000000000c2';
  const NUBANK = 'com.nu.production';
  const rules = [{ package: NUBANK, kind: 'CARD_PURCHASE', accountId: CARD }];
  const notification = (cents: number, over: Row = {}) => ({
    id: 'n-1',
    householdId: HH,
    package: NUBANK,
    dedupKey: 'notif-1',
    status: 'PENDING',
    postedAt: new Date('2026-12-08T18:05:00.000Z'),
    parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: cents, amount: cents / 100, description: 'Farmácia Exemplo', merchant: 'Farmácia Exemplo', cardLast4: '1234' },
    ...over,
  });
  const visible = (state: { captures: Row[] }) => state.captures.filter((c) => c.status === 'PENDING');

  it('the notification waiting in the box takes the bank data; the line is kept only as a hidden mark, no capture to see', async () => {
    const bank = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });

    expect(visible(state).map((c) => c.dedupKey)).toEqual(['notif-1']);
    expect(state.captures[0]!.parsed).toEqual({
      ...notification(5990).parsed,
      bank: { pluggyTransactionId: bank.id, amountCents: 5990, date: '2026-12-08' },
    });
    const mark = state.captures.find((c) => c.dedupKey === `of:${bank.id}`);
    expect(mark).toMatchObject({ package: 'open-finance', status: 'DISMISSED', parsed: { pluggyTransactionId: bank.id, mergedInto: 'n-1' } });
    expect(result).toMatchObject({ cardDrafts: 0, cardMerged: 1 });
  });

  it('another value at the same place on the same day: one capture, with the bank value and the warning', async () => {
    const bank = buy('2026-12-08', 61.4, 'FARMACIA EXEMPLO');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });

    expect(visible(state)).toHaveLength(1);
    expect(state.captures[0]!.parsed).toMatchObject({ amountCents: 5990, warning: 'BANK_VALUE_DIFFERS', bank: { amountCents: 6140 } });
  });

  it('the notification of another card does not take the line (two cards, the same value)', async () => {
    const bank = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules: [{ package: NUBANK, kind: 'CARD_PURCHASE', accountId: CARD_B }] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });

    expect(state.captures[0]!.parsed).not.toHaveProperty('bank');
    expect(state.captures.some((c) => c.dedupKey === `of:${bank.id}` && c.parsed?.mergedInto)).toBe(false);
    expect(result.cardMerged).toBe(0);
  });

  it('installment 1 of 3: the notification of the total takes the installments from the bank', async () => {
    const first = buy('2026-12-08', 100, 'FARMACIA EXEMPLO', { installment: { number: 1, total: 3, billMonth: '2027-01' }, card: { totalAmount: 300 } });
    const second = buy('2026-12-08', 100, 'FARMACIA EXEMPLO', { installment: { number: 2, total: 3, billMonth: '2027-02' }, card: { totalAmount: 300 } });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(30000)], rules });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [first, second] }), now: NOW });

    expect(visible(state)).toHaveLength(1);
    expect(state.captures[0]!.parsed.bank).toEqual({
      pluggyTransactionId: first.id,
      amountCents: 30000,
      date: '2026-12-08',
      installments: 3,
      installmentAmountCents: 10000,
      billMonth: '2027-01',
    });
    expect(state.captures[0]!.parsed).not.toHaveProperty('warning');
  });

  it('a PENDING line also completes the notification (marked as pending): no second capture', async () => {
    const bank = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO', { status: 'PENDING' });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });

    expect(visible(state)).toHaveLength(1);
    expect(state.captures[0]!.parsed.bank).toEqual({ pluggyTransactionId: bank.id, amountCents: 5990, date: '2026-12-08', pending: true });
  });

  it('the posted line of a pending one with another id takes the notification over (no second capture)', async () => {
    const pending = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO', { status: 'PENDING' });
    const posted = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules });
    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [pending] }), now: NOW });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [posted] }), now: NOW });

    expect(visible(state)).toHaveLength(1);
    expect(state.captures[0]!.parsed.bank).toEqual({ pluggyTransactionId: posted.id, amountCents: 5990, date: '2026-12-08' });
  });

  it('after the merge, dismissing the notification does not make the next run bring the purchase back', async () => {
    const bank = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules });
    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });
    state.captures[0]!.status = 'DISMISSED';

    const again = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });

    expect(visible(state)).toEqual([]);
    expect(again).toMatchObject({ cardDrafts: 0, cardMerged: 0 });
  });

  it('a notification confirmed between the read and the write keeps its transaction: no mark, the line waits for the reference', async () => {
    const bank = buy('2026-12-08', 59.9, 'FARMACIA EXEMPLO');
    const { db, raw, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification(5990)], rules });
    raw.capturedNotification.updateMany.mockImplementationOnce(async () => ({ count: 0 }));

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [bank] }), now: NOW });

    expect(state.captures.map((c) => c.dedupKey)).toEqual(['notif-1']);
    expect(result).toMatchObject({ cardDrafts: 0, cardMerged: 0 });
  });
});

describe('importOpenFinance: a refund the bank lists on the card comes linked to its purchase (P50 07)', () => {
  const credit = (date: string, amount: number, description: string, extra: Partial<PluggyTransaction> = {}) => buy(date, amount, description, { type: 'CREDIT', ...extra });
  const refundCaptures = (state: { captures: Row[] }) => state.captures.filter((c) => c.package === 'open-finance' && c.parsed?.kind === 'REFUND');
  const streaming = (id: string, date: string, over: Row = {}) =>
    prumoExpense(id, date, '39.90', { description: 'Streaming Exemplo', categoryName: 'SUBSCRIPTIONS', isRefund: false, paidByPersonId: null, ...over });

  it('the credit becomes a REFUND capture with the one probable purchase (same store and value)', async () => {
    const line = credit('2026-12-08', 39.9, 'Estorno de Streaming Exemplo');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [streaming('p-s', '2026-11-28')] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    const origin = { transactionId: 'p-s', description: 'Streaming Exemplo', date: '2026-11-28', amountCents: 3990, categoryName: 'SUBSCRIPTIONS' };
    expect(refundCaptures(state)).toHaveLength(1);
    expect(refundCaptures(state)[0]).toMatchObject({
      package: 'open-finance',
      status: 'PENDING',
      dedupKey: `of:${line.id}`,
      text: 'Estorno de Streaming Exemplo',
      parsed: {
        kind: 'REFUND',
        type: 'INCOME',
        method: 'CREDIT',
        amountCents: 3990,
        amount: 39.9,
        description: 'Estorno de Streaming Exemplo',
        accountId: CARD,
        source: 'open-finance',
        pluggyTransactionId: line.id,
        refundOf: origin,
        refundCandidates: [origin],
      },
    });
    expect(result).toMatchObject({ cardDrafts: 1, cardRefs: 0 });
  });

  it('two equal purchases of the store: the capture comes without origin, with both to pick', async () => {
    const line = credit('2026-12-08', 39.9, 'Estorno de Streaming Exemplo');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [streaming('p-1', '2026-11-28'), streaming('p-2', '2026-10-28')] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(refundCaptures(state)[0]!.parsed.refundOf).toBeNull();
    expect(refundCaptures(state)[0]!.parsed.refundCandidates.map((c: Row) => c.transactionId)).toEqual(['p-1', 'p-2']);
  });

  it('a purchase already refunded in full, paid by another person or of another card is not the origin', async () => {
    const line = credit('2026-12-08', 39.9, 'Estorno de Streaming Exemplo');
    const prumo = [
      streaming('p-full', '2026-11-28'),
      prumoExpense('r-old', '2026-11-30', '39.90', { type: 'INCOME', isRefund: true, refundOfTransactionId: 'p-full', description: 'Estorno' }),
      streaming('p-other', '2026-11-27', { paidByPersonId: 'person-1' }),
      streaming('p-card', '2026-11-26', { accountId: 'cccccccc-0000-4000-8000-0000000000c9' }),
    ];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(refundCaptures(state)[0]!.parsed).toMatchObject({ refundOf: null, refundCandidates: [] });
  });

  it('a refund of a purchase in installments points to installment 1, with the total of the series', async () => {
    const line = credit('2026-12-08', 300, 'Estorno de Loja Parcelada');
    const part = (id: string, date: string, number: number) =>
      prumoExpense(id, date, '100.00', { description: 'Loja Parcelada', installmentId: 'series-1', installmentNumber: number, totalInstallments: 3, isRefund: false, paidByPersonId: null, categoryName: 'SHOPPING' });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [part('i-1', '2026-11-20', 1), part('i-2', '2026-12-20', 2), part('i-3', '2027-01-20', 3)] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(refundCaptures(state)[0]!.parsed.refundOf).toEqual({ transactionId: 'i-1', description: 'Loja Parcelada', date: '2026-11-20', amountCents: 30000, categoryName: 'SHOPPING' });
  });

  it('a refund Prumo already has (same value, isRefund, up to 3 days away) only gets the bank reference', async () => {
    const line = credit('2026-12-08', 39.9, 'Estorno de Streaming Exemplo');
    const typed = prumoExpense('r-1', '2026-12-06', '39.90', { type: 'INCOME', isRefund: true, description: 'Estorno' });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [streaming('p-s', '2026-11-28'), typed] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(refundCaptures(state)).toEqual([]);
    expect(state.refs).toEqual([{ householdId: HH, transactionId: 'r-1', ref: `pluggy:${line.id}` }]);
    expect(result).toMatchObject({ cardDrafts: 0, cardRefs: 1 });
  });

  it('"Pagamento recebido" and the discount of an early payment never become refund captures', async () => {
    const lines = [
      credit('2026-12-08', 900.43, 'Pagamento recebido'),
      credit('2026-12-08', 4.12, 'Desconto Antecipação Loja Exemplo'),
    ];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [streaming('p-s', '2026-11-28')] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: lines }), now: NOW });

    expect(refundCaptures(state)).toEqual([]);
    expect(result).toMatchObject({ cardDrafts: 0, cardRefs: 0 });
  });

  it('a refund before the start of the card import never becomes a capture', async () => {
    const { db, state } = fakeDb({ importFrom: '2026-12-09', prumo: [streaming('p-s', '2026-11-28')] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [credit('2026-12-08', 39.9, 'Estorno de Streaming Exemplo')] }), now: NOW });

    expect(refundCaptures(state)).toEqual([]);
  });

  it('the refund notification waiting in the box takes the bank data and the origin; no second capture', async () => {
    const NUBANK = 'com.nu.production';
    const notification = {
      id: 'n-r',
      householdId: HH,
      package: NUBANK,
      dedupKey: 'notif-r',
      status: 'PENDING',
      postedAt: new Date('2026-12-08T18:05:00.000Z'),
      parsed: { kind: 'REFUND', type: 'INCOME', amountCents: 3990, amount: 39.9, description: 'Streaming Exemplo', merchant: 'Streaming Exemplo', cardLast4: '1234' },
    };
    const line = credit('2026-12-08', 39.9, 'Estorno de Streaming Exemplo');
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      prumo: [streaming('p-s', '2026-11-28')],
      captures: [notification],
      rules: [{ package: NUBANK, kind: 'REFUND', accountId: CARD }],
      cardRules: [{ package: NUBANK, cardLast4: '1234', accountId: CARD }],
    });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(state.captures.filter((c) => c.status === 'PENDING').map((c) => c.dedupKey)).toEqual(['notif-r']);
    expect(state.captures[0]!.parsed).toMatchObject({
      kind: 'REFUND',
      bank: { pluggyTransactionId: line.id, amountCents: 3990, date: '2026-12-08' },
      refundOf: { transactionId: 'p-s' },
    });
    expect(state.captures.find((c) => c.dedupKey === `of:${line.id}`)).toMatchObject({ status: 'DISMISSED', parsed: { mergedInto: 'n-r' } });
    expect(result).toMatchObject({ cardDrafts: 0, cardMerged: 1 });
  });
});

describe('importOpenFinance: a purchase Prumo already has that the bank shows otherwise (P50 06)', () => {
  const adjusts = (state: { captures: Row[] }) => state.captures.filter((c) => c.package === 'open-finance' && c.parsed?.adjust);
  const firstOfTwo = (extra: Partial<PluggyTransaction> = {}) =>
    buy('2026-12-08', 120, 'Loja Exemplo', { installment: { number: 1, total: 2, billMonth: '2027-01' }, card: { totalAmount: 240 }, ...extra });
  const fromNotification = (id: string, amount: string, over: Row = {}) =>
    prumoExpense(id, '2026-12-08', amount, { description: 'Loja Exemplo', sourceRef: 'notif:aviso-inventado', ...over });

  it('Prumo has 240,00 in cash from a notification; the bank lists installment 1 of 2 of 120,00: one item "in 2x" tied to it', async () => {
    const line = firstOfTwo();
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-cash', '240.00')] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(adjusts(state)).toHaveLength(1);
    expect(adjusts(state)[0]).toMatchObject({
      status: 'PENDING',
      dedupKey: `of:${line.id}`,
      parsed: {
        kind: 'CARD_PURCHASE',
        type: 'EXPENSE',
        amountCents: 24000,
        installments: 2,
        installmentAmountCents: 12000,
        accountId: CARD,
        pluggyTransactionId: line.id,
        adjust: { transactionId: 'p-cash', kind: 'INSTALLMENTS', installments: 2, prumo: { amountCents: 24000, date: '2026-12-08', description: 'Loja Exemplo' } },
      },
    });
    expect(state.refs).toEqual([]);
    expect(result).toMatchObject({ cardDrafts: 0, cardAdjusts: 1, cardRefs: 0 });
  });

  it('P50 14: Prumo has 57,99 and the bank 2x of 29,00 (58,00): the item keeps the bank installment, within 5 cents each', async () => {
    const line = buy('2026-12-08', 29, 'Loja Exemplo', { installment: { number: 1, total: 2, billMonth: '2027-01' }, card: { totalAmount: 58 } });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-5799', '57.99')] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(adjusts(state)).toHaveLength(1);
    expect(adjusts(state)[0]!.parsed).toMatchObject({
      amountCents: 5800,
      installmentAmountCents: 2900,
      adjust: { transactionId: 'p-5799', kind: 'INSTALLMENTS', installments: 2, installmentAmountCents: 2900, prumo: { amountCents: 5799 } },
    });
    expect(result).toMatchObject({ cardDrafts: 0, cardAdjusts: 1 });
  });

  it('P50 14: the same total keeps the plain division (no bank installment in the item); over the limit or unequal bank installments, no item', async () => {
    const same = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-cash', '240.00')] });
    await importOpenFinance({ householdId: HH, db: same.db, client: fakeClient({ [PC]: [firstOfTwo()] }), now: NOW });
    expect(adjusts(same.state)[0]!.parsed.adjust.installmentAmountCents).toBeUndefined();

    const far = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-5700', '57.00')] });
    await importOpenFinance({
      householdId: HH,
      db: far.db,
      client: fakeClient({ [PC]: [buy('2026-12-08', 29, 'Loja Exemplo', { installment: { number: 1, total: 2, billMonth: '2027-01' }, card: { totalAmount: 58 } })] }),
      now: NOW,
    });
    expect(adjusts(far.state)).toEqual([]);

    // 100,00 in 3x of 33,34 + 33,33 + 33,33 at the bank: the first installment is not each one's amount
    const unequal = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-9999', '99.99')] });
    await importOpenFinance({
      householdId: HH,
      db: unequal.db,
      client: fakeClient({ [PC]: [buy('2026-12-08', 33.34, 'Loja Exemplo', { installment: { number: 1, total: 3, billMonth: '2027-01' }, card: { totalAmount: 100 } })] }),
      now: NOW,
    });
    expect(adjusts(unequal.state)).toEqual([]);
  });

  it('a purchase typed by hand (no reference) gets the item too; one imported from a file (ofx:) does not', async () => {
    const typed = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-hand', '240.00', { sourceRef: null })] });
    await importOpenFinance({ householdId: HH, db: typed.db, client: fakeClient({ [PC]: [firstOfTwo()] }), now: NOW });
    expect(adjusts(typed.state).map((c) => c.parsed.adjust.transactionId)).toEqual(['p-hand']);

    const filed = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-ofx', '240.00', { sourceRef: 'ofx:linha-inventada' })] });
    await importOpenFinance({ householdId: HH, db: filed.db, client: fakeClient({ [PC]: [firstOfTwo()] }), now: NOW });
    expect(filed.state.captures).toEqual([]);
  });

  it('running again does not bring a second item, not even from another line of the same purchase', async () => {
    const line = firstOfTwo();
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-cash', '240.00')] });
    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });
    // The bank lists the purchase again under another id (a line that changed when it was posted)
    const again = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line, firstOfTwo()] }), now: NOW });

    expect(adjusts(state)).toHaveLength(1);
    expect(again).toMatchObject({ cardAdjusts: 0, cardDrafts: 0 });
  });

  it('the past is not cut: an item also comes for a purchase before the start of the card import', async () => {
    const line = buy('2026-11-20', 120, 'Loja Exemplo', { installment: { number: 1, total: 2, billMonth: '2026-12' }, card: { totalAmount: 240 } });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-old', '2026-11-20', '240.00', { description: 'Loja Exemplo' })] });

    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(adjusts(state).map((c) => c.parsed.adjust)).toMatchObject([{ transactionId: 'p-old', kind: 'INSTALLMENTS', installments: 2 }]);
  });

  it('Prumo has 50,00 and the bank 53,70, the same store on the same day: one item with the bank value', async () => {
    const line = buy('2026-12-08', 53.7, 'LOJA EXEMPLO');
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-50', '50.00')] });

    const result = await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [line] }), now: NOW });

    expect(cardCaptures(state)).toHaveLength(1);
    expect(cardCaptures(state)[0]).toMatchObject({
      dedupKey: `of:${line.id}`,
      parsed: {
        amountCents: 5370,
        pluggyTransactionId: line.id,
        adjust: { transactionId: 'p-50', kind: 'AMOUNT', bankAmountCents: 5370, prumo: { amountCents: 5000, date: '2026-12-08', description: 'Loja Exemplo' } },
      },
    });
    expect(cardCaptures(state)[0]!.parsed.adjust.blocked).toBeUndefined();
    expect(result).toMatchObject({ cardDrafts: 0, cardAdjusts: 1 });
  });

  it('a purchase split with people or an occurrence of a recurrence: the item comes, but the new value is not offered', async () => {
    const split = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-split', '50.00', { isSplit: true })] });
    await importOpenFinance({ householdId: HH, db: split.db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo')] }), now: NOW });
    expect(adjusts(split.state)[0]!.parsed.adjust).toMatchObject({ kind: 'AMOUNT', blocked: 'split' });

    const shared = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-share', '50.00', { _count: { shares: 1 } })] });
    await importOpenFinance({ householdId: HH, db: shared.db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo')] }), now: NOW });
    expect(adjusts(shared.state)[0]!.parsed.adjust).toMatchObject({ kind: 'AMOUNT', blocked: 'split' });

    const recurring = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-rec', '50.00', { recurringTransactionId: 'rec-1' })] });
    await importOpenFinance({ householdId: HH, db: recurring.db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo')] }), now: NOW });
    expect(adjusts(recurring.state)[0]!.parsed.adjust).toMatchObject({ kind: 'AMOUNT', blocked: 'recurrence' });
  });

  it('no item when the pair is not one on each side, or on another day: the line becomes a new purchase as before', async () => {
    const two = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-a', '50.00'), fromNotification('p-b', '61.00')] });
    await importOpenFinance({ householdId: HH, db: two.db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo')] }), now: NOW });
    expect(adjusts(two.state)).toEqual([]);
    expect(cardCaptures(two.state)).toHaveLength(1);

    const twoLines = fakeDb({ importFrom: '2026-12-01', prumo: [fromNotification('p-a', '50.00')] });
    await importOpenFinance({ householdId: HH, db: twoLines.db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo'), buy('2026-12-08', 47.1, 'Loja Exemplo')] }), now: NOW });
    expect(adjusts(twoLines.state)).toEqual([]);

    const otherDay = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-a', '2026-12-07', '50.00', { description: 'Loja Exemplo' })] });
    await importOpenFinance({ householdId: HH, db: otherDay.db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo')] }), now: NOW });
    expect(adjusts(otherDay.state)).toEqual([]);
  });

  it('a purchase already referenced to a bank line is never offered again', async () => {
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      refs: [{ householdId: HH, transactionId: 'p-50', ref: 'pluggy:outra-linha' }],
      prumo: [fromNotification('p-50', '50.00')],
    });
    const other = buy('2026-12-08', 50, 'Loja Exemplo', { id: 'outra-linha' });
    await importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: [buy('2026-12-08', 53.7, 'Loja Exemplo'), other] }), now: NOW });
    expect(adjusts(state)).toEqual([]);
  });
});

describe('importOpenFinance: the open bill comes PENDING (P50 15)', () => {
  const PENDING = { status: 'PENDING' } as const;
  const run = (db: ImportDb, lines: PluggyTransaction[]) => importOpenFinance({ householdId: HH, db, client: fakeClient({ [PC]: lines }), now: NOW });
  const inBox = (state: { captures: Row[] }) => state.captures.filter((c) => c.package === 'open-finance' && c.status === 'PENDING');
  const purchase = (extra: Partial<PluggyTransaction> = {}) => buy('2026-12-08', 84.9, 'Padaria Exemplo', { ...PENDING, ...extra });
  /** What confirming a capture leaves: the transaction (returned) and its reference. */
  const confirm = (state: { captures: Row[]; refs: Row[] }, capture: Row, id: string, over: Row = {}) => {
    Object.assign(capture, { status: 'CONFIRMED', transactionId: id });
    state.refs.push({ householdId: HH, transactionId: id, ref: `pluggy:${capture.parsed.pluggyTransactionId}` });
    return prumoExpense(id, '2026-12-08', String(capture.parsed.amount), { description: capture.text, sourceRef: `notif:${capture.dedupKey}`, ...over });
  };

  it('a PENDING purchase Prumo does not have becomes a capture; the same line POSTED later brings nothing new', async () => {
    const line = purchase();
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });

    expect(await run(db, [line])).toMatchObject({ cardDrafts: 1 });
    expect(inBox(state)).toMatchObject([{ dedupKey: `of:${line.id}`, parsed: { kind: 'CARD_PURCHASE', amountCents: 8490, accountId: CARD } }]);

    expect(await run(db, [{ ...line, status: 'POSTED' }])).toMatchObject({ cardDrafts: 0, cardAdjusts: 0, cardRefs: 0 });
    expect(state.captures).toHaveLength(1);
  });

  it('PENDING installment 1 of 2 of a purchase Prumo has in cash: one item INSTALLMENTS, also before the start of the import; none again when POSTED', async () => {
    const line = buy('2026-11-20', 120, 'Loja Exemplo', { ...PENDING, installment: { number: 1, total: 2, billMonth: '2026-12' } });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-cash', '2026-11-20', '240.00', { description: 'Loja Exemplo' })] });

    expect(await run(db, [line])).toMatchObject({ cardAdjusts: 1, cardDrafts: 0 });
    expect(inBox(state)[0]!.parsed.adjust).toMatchObject({ transactionId: 'p-cash', kind: 'INSTALLMENTS', installments: 2 });

    expect(await run(db, [{ ...line, status: 'POSTED' }])).toMatchObject({ cardAdjusts: 0, cardDrafts: 0 });
    expect(await run(db, [{ ...line, id: tid(), status: 'POSTED' }])).toMatchObject({ cardAdjusts: 0, cardDrafts: 0 });
    expect(state.captures).toHaveLength(1);
  });

  it('a PENDING purchase of another value at the same store on the same day: one item AMOUNT', async () => {
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-50', '2026-12-08', '50.00', { description: 'Loja Exemplo' })] });
    expect(await run(db, [buy('2026-12-08', 53.7, 'Loja Exemplo', PENDING)])).toMatchObject({ cardAdjusts: 1, cardDrafts: 0 });
    expect(inBox(state)[0]!.parsed.adjust).toMatchObject({ transactionId: 'p-50', kind: 'AMOUNT', bankAmountCents: 5370 });
  });

  it('a PENDING refund becomes a capture linked to its purchase, and only from the start of the import on', async () => {
    const refund = buy('2026-12-08', 39.9, 'Estorno de Streaming Exemplo', { ...PENDING, type: 'CREDIT' });
    const origin = prumoExpense('p-s', '2026-11-28', '39.90', { description: 'Streaming Exemplo', categoryName: 'SUBSCRIPTIONS', isRefund: false, paidByPersonId: null });
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [origin] });

    expect(await run(db, [refund])).toMatchObject({ cardDrafts: 1 });
    expect(inBox(state)[0]!.parsed).toMatchObject({ kind: 'REFUND', refundOf: { transactionId: 'p-s' } });
    // The bank posts it under another id: the same capture, now of the new line.
    const posted = { ...refund, id: tid(), status: 'POSTED' };
    expect(await run(db, [posted])).toMatchObject({ cardDrafts: 0 });
    expect(inBox(state).map((c) => c.dedupKey)).toEqual([`of:${posted.id}`]);

    const late = fakeDb({ importFrom: '2026-12-09', prumo: [origin] });
    await run(late.db, [{ ...refund, id: tid() }, purchase()]);
    expect(late.state.captures).toEqual([]);
  });

  it('a future installment (a PENDING line after today, or 2 to N) and a PENDING line of a future day bring nothing, not even a reference', async () => {
    const series = (number: number, date: string) => buy(date, 100, 'Loja Parcelada', { ...PENDING, installment: { number, total: 3, billMonth: null } });
    const lines = [series(2, '2026-12-08'), series(3, '2027-01-08'), series(1, '2026-12-20'), buy('2026-12-20', 31.17, 'Hotel Exemplo', PENDING)];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo: [prumoExpense('p-2', '2026-12-08', '100.00', { totalInstallments: 3, installmentNumber: 2 })] });

    expect(await run(db, lines)).toMatchObject({ cardDrafts: 0, cardAdjusts: 0, cardRefs: 0 });
    expect(state.captures).toEqual([]);
    expect(state.refs).toEqual([]);
  });

  it('a PENDING purchase or refund Prumo already has gets the reference (the id is stable)', async () => {
    const line = purchase();
    const refund = buy('2026-12-08', 39.9, 'Estorno de Streaming Exemplo', { ...PENDING, type: 'CREDIT' });
    const { db, state } = fakeDb({
      importFrom: '2026-12-01',
      prumo: [prumoExpense('p-1', '2026-12-07', '84.90'), prumoExpense('p-r', '2026-12-07', '39.90', { type: 'INCOME', isRefund: true })],
    });

    expect(await run(db, [line, refund])).toMatchObject({ cardRefs: 2, cardDrafts: 0 });
    expect(state.refs.map((r) => [r.transactionId, r.ref]).sort()).toEqual([['p-1', `pluggy:${line.id}`], ['p-r', `pluggy:${refund.id}`]]);
  });

  it('another id for a capture still in the box: the capture follows the new line, also with another value at the same store on the same day', async () => {
    const line = purchase();
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });
    await run(db, [line]);
    const same = { ...line, id: tid(), description: 'PADARIA EXEMPLO LTDA', status: 'POSTED' };

    expect(await run(db, [same])).toMatchObject({ cardDrafts: 0 });
    expect(state.captures).toHaveLength(1);
    expect(state.captures[0]).toMatchObject({ dedupKey: `of:${same.id}`, status: 'PENDING', parsed: { pluggyTransactionId: same.id, amountCents: 8490 } });

    const repriced = { ...same, id: tid(), amount: 86.1 };
    expect(await run(db, [repriced])).toMatchObject({ cardDrafts: 0 });
    expect(state.captures).toHaveLength(1);
    expect(state.captures[0]).toMatchObject({ dedupKey: `of:${repriced.id}`, parsed: { amountCents: 8610 } });
  });

  it('another id for a dismissed capture: nothing comes back, and a second purchase of the same value still does', async () => {
    const line = purchase();
    const { db, state } = fakeDb({ importFrom: '2026-12-01' });
    await run(db, [line]);
    state.captures[0]!.status = 'DISMISSED';
    const posted = { ...line, id: tid(), status: 'POSTED' };

    expect(await run(db, [posted])).toMatchObject({ cardDrafts: 0 });
    expect(inBox(state)).toEqual([]);

    expect(await run(db, [posted, purchase({ date: '2026-12-09' })])).toMatchObject({ cardDrafts: 1 });
  });

  it('another id for a confirmed capture: the transaction gets the new reference, and a second purchase of the same value still becomes a capture', async () => {
    const line = purchase();
    const prumo: Row[] = [];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo });
    await run(db, [line]);
    prumo.push(confirm(state, state.captures[0]!, 'p-1'));
    const posted = { ...line, id: tid(), status: 'POSTED' };
    const second = purchase({ date: '2026-12-09' });

    expect(await run(db, [posted, second])).toMatchObject({ cardRefs: 1, cardDrafts: 1 });
    expect(state.refs.at(-1)).toMatchObject({ transactionId: 'p-1', ref: `pluggy:${posted.id}` });
    expect(inBox(state).map((c) => c.parsed.pluggyTransactionId)).toEqual([second.id]);
  });

  it('a third purchase of the same value after the new reference is a purchase of its own', async () => {
    const line = purchase();
    const prumo: Row[] = [];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo });
    await run(db, [line]);
    prumo.push(confirm(state, state.captures[0]!, 'p-1'));
    const posted = { ...line, id: tid(), status: 'POSTED' };
    await run(db, [posted]);

    expect(await run(db, [posted, purchase()])).toMatchObject({ cardRefs: 0, cardDrafts: 1 });
  });

  it('another id after the user edited the value of the confirmed purchase: still the same purchase', async () => {
    const line = purchase();
    const prumo: Row[] = [];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo });
    await run(db, [line]);
    prumo.push(confirm(state, state.captures[0]!, 'p-1', { amount: '42.45', date: new Date('2026-12-06T00:00:00Z') }));
    const posted = { ...line, id: tid(), status: 'POSTED' };

    expect(await run(db, [posted])).toMatchObject({ cardRefs: 1, cardDrafts: 0, cardAdjusts: 0 });
    expect(state.refs.at(-1)).toMatchObject({ transactionId: 'p-1', ref: `pluggy:${posted.id}` });
  });

  it('while the line is still listed, its transaction is never given to another line', async () => {
    const line = purchase();
    const prumo: Row[] = [];
    const { db, state } = fakeDb({ importFrom: '2026-12-01', prumo });
    await run(db, [line]);
    prumo.push(confirm(state, state.captures[0]!, 'p-1'));

    expect(await run(db, [line, purchase()])).toMatchObject({ cardRefs: 0, cardDrafts: 1 });
  });

  it('a notification that took a PENDING line does not swallow a second purchase of the same value', async () => {
    const NUBANK = 'com.nu.production';
    const notification = {
      id: 'n-1', householdId: HH, package: NUBANK, dedupKey: 'notif-1', status: 'PENDING', postedAt: new Date('2026-12-08T18:05:00.000Z'),
      parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 8490, amount: 84.9, merchant: 'Padaria Exemplo', description: 'Padaria Exemplo' },
    };
    const line = purchase();
    const second = purchase();
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification], rules: [{ package: NUBANK, kind: 'CARD_PURCHASE', accountId: CARD }] });
    await run(db, [line]);

    expect(await run(db, [line, second])).toMatchObject({ cardMerged: 0, cardDrafts: 1 });
    expect(state.captures[0]!.parsed.bank.pluggyTransactionId).toBe(line.id);
    expect(inBox(state).map((c) => c.parsed.pluggyTransactionId)).toEqual([second.id]);
  });

  it('another id for a line a dismissed notification took: the purchase does not come back', async () => {
    const NUBANK = 'com.nu.production';
    const notification = {
      id: 'n-1', householdId: HH, package: NUBANK, dedupKey: 'notif-1', status: 'PENDING', postedAt: new Date('2026-12-08T18:05:00.000Z'),
      parsed: { kind: 'CARD_PURCHASE', type: 'EXPENSE', amountCents: 8490, amount: 84.9, merchant: 'Padaria Exemplo', description: 'Padaria Exemplo' },
    };
    const line = purchase();
    const { db, state } = fakeDb({ importFrom: '2026-12-01', captures: [notification], rules: [{ package: NUBANK, kind: 'CARD_PURCHASE', accountId: CARD }] });
    await run(db, [line]);
    state.captures[0]!.status = 'DISMISSED';

    expect(await run(db, [{ ...line, id: tid(), status: 'POSTED' }])).toMatchObject({ cardDrafts: 0 });
    expect(inBox(state)).toEqual([]);
  });

  it('counts the card lines read, pending and posted', async () => {
    const { db } = fakeDb({ importFrom: '2026-12-01' });
    const lines = [purchase(), purchase(), buy('2026-12-08', 900.43, 'Pagamento recebido', { type: 'CREDIT' })];
    expect(await run(db, lines)).toMatchObject({ cardPending: 2, cardPosted: 1 });
  });
});
