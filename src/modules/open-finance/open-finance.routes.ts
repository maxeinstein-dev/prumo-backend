import type { FastifyInstance } from 'fastify';
import { autoConfirmYieldsQuietly } from '../captures/capture-yield.js';
import { z } from 'zod';

import { prisma } from '../../shared/db/prisma.js';
import { CodedError, NotFoundError } from '../../shared/errors/app-error.js';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { ensurePersonalHousehold, requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { balanceChecks, type BalancesDb } from './open-finance.balances.js';
import { checkOpenFinance, type CheckDb } from './open-finance.check.js';
import { checkCards, type CardsDb } from './open-finance.cards.js';
import { ignoreSeries, unignoreSeries, type IgnoresDb } from './installment-ignores.js';
import { recordInstallmentCheck, type InstallmentLogDb } from './installment-check-log.js';
import { calculateCreditCardInvoice } from '../transactions/credit-card-invoice.service.js';
import { checkInvestments, type InvestmentsDb, type PrumoPortfolio } from './open-finance.investments.js';
import { listPositions, loadAccount } from '../investments/investments.service.js';
import { checkIncomes, createIncomeMovement, launchIncomes, type IncomeCheckDb } from '../investments/income-check.js';
import { ForbiddenError } from '../../shared/errors/app-error.js';
import { importOpenFinance, type ImportDb } from './open-finance.import.js';
import { listSavings, replaceSavings, type SavingsDb } from './open-finance.savings.service.js';
import { addItem, listLinks, removeItem, replaceAccountLinks, replaceItem, type LinksDb } from './open-finance.links.js';
import { previewOpenFinance, type PreviewDb } from './open-finance.preview.js';
import { createPluggyClient, PluggyError } from './pluggy.client.js';
import { requestLocale } from '../../shared/i18n/locale.js';

const previewQuerySchema = z.object({ householdId: z.string().uuid().optional() });
const householdQuerySchema = previewQuerySchema;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const replaceSavingsSchema = z.object({
  savings: z
    .array(
      z
        .object({
          name: z.string().trim().min(1).max(80),
          aliases: z.array(z.string().max(80)).max(10).optional(),
          inPrumo: z.boolean(),
          approxBalance: z.number().finite().min(0).max(1e12).nullable().optional(),
          balanceAsOf: z.string().regex(YMD).nullable().optional(),
          // Absent = an older screen: the savings keeps the goal and the rate it has
          ratePercent: z.number().finite().positive().max(1000).nullable().optional(),
          savingsGoalId: z.string().uuid().nullable().optional(),
        })
        .refine((s) => (s.approxBalance ?? null) === null === ((s.balanceAsOf ?? null) === null), {
          message: 'approxBalance and balanceAsOf go together',
        }),
    )
    .max(20),
});
const checkQuerySchema = previewQuerySchema.extend({ ignoreSavings: z.string().max(500).optional() });
const replaceLinksSchema = z.object({
  links: z
    .array(z.object({ pluggyItemId: z.string().uuid(), pluggyAccountId: z.string().uuid(), accountId: z.string().uuid() }))
    .max(50),
});
const addItemSchema = z.object({ itemId: z.string().uuid() });
const itemParamsSchema = z.object({ itemId: z.string().uuid() });
const replaceItemSchema = z.object({ newItemId: z.string().uuid() });

const launchIncomeSchema = z.object({ transactionIds: z.array(z.string().trim().min(1).max(100)).min(1).max(50) });

/** Today in Brazil (the day of a payment at the broker), 'YYYY-MM-DD'. */
function todayString(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

const ignoreSeriesSchema = z.object({
  accountId: z.string().uuid(),
  description: z.string().trim().min(1).max(200),
  total: z.number().int().min(2).max(120),
  amountCents: z.number().int().min(1).max(100_000_000),
});
const ignoreParamsSchema = z.object({ id: z.string().uuid() });

const objectResponse = {
  200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } } },
} as const;

/** Pluggy failures as API errors with fixed texts (never the keys, never Pluggy's own message). */
function toAppError(error: PluggyError): CodedError {
  switch (error.kind) {
    case 'not_configured':
      return new CodedError('OPEN_FINANCE_NOT_CONFIGURED', 'Open Finance is not configured on this server');
    case 'auth':
      return new CodedError('OPEN_FINANCE_AUTH_FAILED', 'Pluggy refused the server credentials');
    default:
      return new CodedError('OPEN_FINANCE_UNAVAILABLE', error.message);
  }
}

function clientFromEnv() {
  // One client per request: the keys are traded for an API key once, here.
  return createPluggyClient({ clientId: process.env.PLUGGY_CLIENT_ID, clientSecret: process.env.PLUGGY_CLIENT_SECRET });
}

async function withPluggyErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PluggyError) throw toAppError(error);
    throw error;
  }
}

export async function openFinanceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());
  const db = prisma as unknown as LinksDb;

  /**
   * GET /open-finance/preview
   * What Pluggy shows for the items linked to the household: accounts and the last 30 days of transactions.
   * Reads only; nothing is written (importing is P25 L2).
   */
  app.get('/preview', {
    schema: {
      description: 'Preview of the linked Open Finance (Meu Pluggy) items: accounts and last 30 days of transactions. Writes nothing.',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: {
        200: {
          type: 'object',
          properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
        },
      },
    },
  }, async (request, reply) => {
    const query = previewQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    // One client per request: the keys are traded for an API key once, here.
    const client = createPluggyClient({
      clientId: process.env.PLUGGY_CLIENT_ID,
      clientSecret: process.env.PLUGGY_CLIENT_SECRET,
    });

    try {
      const data = await previewOpenFinance({ householdId, db: prisma as unknown as PreviewDb, client });
      return reply.send({ success: true, data });
    } catch (error) {
      if (error instanceof PluggyError) throw toAppError(error);
      throw error;
    }
  });

  /**
   * GET /open-finance/links
   * The Pluggy accounts of every registered item (no transactions) with the Prumo account each one feeds.
   */
  app.get('/links', {
    schema: {
      description: 'Open Finance links: the Pluggy accounts of each registered item and the Prumo account each one feeds (null = ignored); saved links whose Pluggy account is not listed come as orphanLinks',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const data = await withPluggyErrors(() => listLinks({ householdId, db, client: clientFromEnv() }));
    return reply.send({ success: true, data });
  });

  /**
   * PUT /open-finance/links
   * Replace every account link of the household at once (EDITOR+). A Pluggy account left out is ignored.
   */
  app.put('/links', {
    schema: {
      description: 'Replace all account links of the household (EDITOR+). Unknown item or account is a 404; the same Pluggy account twice, or two Pluggy accounts on one Prumo account, is a 400',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const body = replaceLinksSchema.parse(request.body);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    await replaceAccountLinks({ householdId, db, links: body.links });
    return reply.send({ success: true, data: { links: body.links } });
  });

  /** POST /open-finance/items : register an item id copied from the Meu Pluggy dashboard (EDITOR+). */
  app.post('/items', {
    schema: {
      description: 'Register a Meu Pluggy item id in the household (EDITOR+); already registered is a 409',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: { 201: objectResponse[200] },
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const body = addItemSchema.parse(request.body);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    await addItem({ householdId, db, itemId: body.itemId });
    return reply.status(201).send({ success: true, data: { itemId: body.itemId } });
  });

  /** PUT /open-finance/items/:itemId : the item got a new id (renewed authorization); links are kept (EDITOR+). */
  app.put('/items/:itemId', {
    schema: {
      description: 'Move an item to a new id after the authorization was renewed, keeping its account links (EDITOR+)',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const { itemId } = itemParamsSchema.parse(request.params);
    const body = replaceItemSchema.parse(request.body);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    await replaceItem({ householdId, db, itemId, newItemId: body.newItemId });
    return reply.send({ success: true, data: { itemId: body.newItemId } });
  });

  /** DELETE /open-finance/items/:itemId : stop reading an item, with its account links (EDITOR+). */
  app.delete('/items/:itemId', {
    schema: {
      description: 'Remove an item and its account links from the household (EDITOR+)',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const { itemId } = itemParamsSchema.parse(request.params);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    await removeItem({ householdId, db, itemId });
    return reply.send({ success: true, data: { itemId } });
  });

  /**
   * GET /open-finance/check?ignoreSavings=A,B
   * The last 30 days of every linked bank account against Prumo: what Prumo has, what is missing, own transfers,
   * internal and outside lines. Reads only (P25 L2a). ignoreSavings: savings whose money stays outside Prumo.
   */
  app.get('/check', {
    schema: {
      description: 'Check the last 30 days of the linked bank accounts against Prumo, without writing anything; ?ignoreSavings= lists savings (comma separated) whose money stays outside Prumo',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = checkQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const ignoredSavings = (query.ignoreSavings ?? '').split(',').map((name) => name.trim()).filter(Boolean);
    const data = await withPluggyErrors(() =>
      checkOpenFinance({ householdId, db: prisma as unknown as CheckDb, client: clientFromEnv(), ignoredSavings, locale: requestLocale(request) }),
    );
    return reply.send({ success: true, data });
  });

  /** GET /open-finance/savings : the household's savings (cofrinhos) register. */
  app.get('/savings', {
    schema: {
      description: 'The savings (cofrinhos) of the household: name, aliases, whether it is in the account balance, registered balance and its day, rate, the goal it is part of and the last estimate read from the bank',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: { savings: await listSavings(prisma as unknown as SavingsDb, householdId) } });
  });

  /** PUT /open-finance/savings : replace the savings register (EDITOR+). A repeated name or alias is a 400. */
  app.put('/savings', {
    schema: {
      description: 'Replace the savings (cofrinhos) register of the household (EDITOR+); approxBalance and balanceAsOf go together. savingsGoalId makes it part of a goal (null takes it out, absent keeps it): it needs a balance and cannot be in the account balance',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const body = replaceSavingsSchema.parse(request.body);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    await replaceSavings(prisma as unknown as SavingsDb, householdId, body.savings);
    return reply.send({ success: true, data: { savings: await listSavings(prisma as unknown as SavingsDb, householdId) } });
  });

  /**
   * POST /open-finance/import (EDITOR+): references what Prumo already has, drafts what is missing (from the day the
   * import started for each account), transfer drafts between own accounts and the monthly yield draft. Idempotent.
   */
  app.post('/import', {
    schema: {
      description: 'Import the linked bank accounts: references for what Prumo has, drafts in the captures box for what is missing (from the first run on), transfer drafts and the monthly savings yield draft. Safe to run again',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const data = await withPluggyErrors(() =>
      importOpenFinance({ householdId, db: prisma as unknown as ImportDb, client: clientFromEnv() }),
    );
    await autoConfirmYieldsQuietly(householdId); // the yield drafts just made confirm themselves (Rendimentos)
    return reply.send({ success: true, data });
  });

  /**
   * GET /open-finance/balances : the bank balance of the last import against each linked Prumo account (P25 L3).
   * Reads only the database; the Início shows the accounts with `alert`.
   */
  app.get('/balances', {
    schema: {
      description: 'Bank balance of the last Open Finance import against the Prumo balance of each linked account; alert when the difference passes the tolerance (1 cent, or R$ 5 when the bank balance has an estimated part)',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const balances = await balanceChecks({ db: prisma as unknown as BalancesDb, householdId });
    return reply.send({ success: true, data: { balances } });
  });

  /**
   * GET /open-finance/investments : the broker portfolio as Pluggy shows it against what P21 computes for each linked
   * investment account (P25 L5, only a warning: nothing is overwritten). Reads only.
   */
  app.get('/investments', {
    schema: {
      description: 'Compare the broker portfolio from Open Finance with the P21 positions of each linked investment account: stocks by ticker (quantity and value), the rest as a total, cash and the account total. Reads only',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const loadPortfolio = async (accountId: string): Promise<PrumoPortfolio> => {
      const account = await loadAccount(accountId);
      if (account.householdId !== householdId) throw new ForbiddenError();
      const { summary, positions } = await listPositions(account, {});
      return {
        summary: { cashBalance: summary.cashBalance, totalValue: summary.totalValue },
        positions: positions.map((p) => ({ kind: p.kind, ticker: p.ticker, name: p.name, quantity: p.quantity ?? 0, currentValue: p.currentValue, closedAt: p.closedAt })),
      };
    };
    const accounts = await withPluggyErrors(() =>
      checkInvestments({ householdId, db: prisma as unknown as InvestmentsDb, client: clientFromEnv(), loadPortfolio, locale: requestLocale(request) }),
    );
    return reply.send({ success: true, data: { accounts } });
  });

  /**
   * GET /open-finance/investments/income : the income the broker paid in the last 90 days, as Pluggy shows it, against
   * the INCOME movements of each linked investment account (carteira L11): paid and not launched, launched and not seen
   * at the bank, and income texts naming no position. Reads only.
   */
  app.get('/investments/income', {
    schema: {
      description: 'Check the income paid by the broker in the last 90 days (Open Finance transactions) against the INCOME movements of each linked investment account: paid and not launched, launched and not seen at the bank, unrecognized texts. Reads only',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const data = await withPluggyErrors(() =>
      checkIncomes({ householdId, db: prisma as unknown as IncomeCheckDb, client: clientFromEnv(), today: todayString(), locale: requestLocale(request) }),
    );
    return reply.send({ success: true, data });
  });

  /**
   * POST /open-finance/investments/income/launch (EDITOR+): launches the chosen bank incomes as INCOME movements
   * (`sourceRef = pluggy:<id>`), after reading Pluggy again. An income no longer paid and not launched is skipped and
   * reported; the same income is never launched twice.
   */
  app.post('/investments/income/launch', {
    schema: {
      description: 'Launch the chosen Open Finance incomes as INCOME movements (reference pluggy:<transaction id>); Pluggy is read again and anything launched meanwhile is skipped and reported (EDITOR+)',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const body = launchIncomeSchema.parse(request.body ?? {});
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const data = await withPluggyErrors(() =>
      launchIncomes({
        householdId,
        db: prisma as unknown as IncomeCheckDb,
        client: clientFromEnv(),
        today: todayString(),
        transactionIds: body.transactionIds,
        createIncome: createIncomeMovement(householdId),
      }),
    );
    return reply.send({ success: true, data });
  });

  /**
   * GET /open-finance/cards : the bills of each linked card at the bank against the Prumo invoice with the same due day,
   * and the card's balance and limit beside Prumo's (P25, decision 3: only checks; the OFX keeps creating purchases).
   */
  app.get('/cards', {
    schema: {
      description: 'Compare the card bills from Open Finance with the Prumo invoices of the same due day (statement total), and show the card balance and limit beside Prumo. Reads only',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const loadInvoice = async (accountId: string, month: string) => {
      const { data: invoice } = await calculateCreditCardInvoice(accountId, month, householdId, { limit: 1 });
      return { dueDate: invoice.dueDate ?? invoice.closingDate, statementTotal: invoice.statementTotal, state: invoice.state };
    };
    const cards = await withPluggyErrors(() =>
      checkCards({
        householdId,
        db: prisma as unknown as CardsDb,
        client: clientFromEnv(),
        loadInvoice,
        // The installment differences are kept, to be looked at after the next invoice OFX makes them go away
        record: (accountId, check) => recordInstallmentCheck(prisma as unknown as InstallmentLogDb, { householdId, accountId, check }),
        locale: requestLocale(request),
      }),
    );
    return reply.send({ success: true, data: { cards } });
  });

  /**
   * GET /open-finance/cards/installment-log : the latest records of the installment check (the differences between
   * Prumo's installments and the bank's, both sides side by side), newest first. Reads only.
   */
  app.get('/cards/installment-log', {
    schema: {
      description: 'The latest records of the card installment check (P25 L7): each check that found differences between Prumo and the bank, with both sides of every divergence (date, month, amount), and the first clean check after them. Newest first, at most 50. Reads only',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);
    const records = await prisma.installmentCheckRecord.findMany({
      where: { householdId },
      orderBy: { checkedAt: 'desc' },
      take: 50,
      select: { id: true, accountId: true, checkedAt: true, matched: true, waiting: true, divergences: true },
    });
    return reply.send({ success: true, data: { records } });
  });

  /**
   * POST /open-finance/cards/installment-ignores : "Ignorar esta diferença" of a series of installments of a card. The
   * series leaves the differences and the Início warning until the bank's amount or plan size changes.
   */
  app.post('/cards/installment-ignores', {
    schema: {
      description: 'Ignore a series of the card installment check (normalized shop name, plan size and amount of one installment); it comes back when the bank amount or the number of installments changes',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: { 201: objectResponse[200] },
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const body = ignoreSeriesSchema.parse(request.body ?? {});
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const card = await prisma.account.findFirst({ where: { id: body.accountId, householdId, type: 'CREDIT' }, select: { id: true } });
    if (!card) throw new NotFoundError('Card');
    const saved = await ignoreSeries(prisma as unknown as IgnoresDb, { householdId, ...body });
    return reply.status(201).send({ success: true, data: { id: saved.id } });
  });

  /** DELETE /open-finance/cards/installment-ignores/:id : go back to considering the series. */
  app.delete('/cards/installment-ignores/:id', {
    schema: {
      description: 'Stop ignoring a series of the card installment check',
      tags: ['Open Finance'],
      security: [{ bearerAuth: [] }],
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuerySchema.parse(request.query);
    const { id } = ignoreParamsSchema.parse(request.params);
    const householdId = query.householdId ?? await ensurePersonalHousehold(request);
    await requireEditor(request, householdId);
    const count = await unignoreSeries(prisma as unknown as IgnoresDb, { householdId, id });
    if (count === 0) throw new NotFoundError('Ignored series');
    return reply.send({ success: true, data: { id } });
  });
}
