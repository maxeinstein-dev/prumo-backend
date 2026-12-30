import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import {
  requireHouseholdMember,
  requireEditor,
  ensurePersonalHousehold,
} from '../../shared/middleware/authorization.middleware.js';
import { cashFlowQuerySchema, monthForecastQuerySchema, dashboardOverviewQuerySchema, homeQuerySchema, incomeSplitQuerySchema, monthCloseBodySchema, monthCloseQuerySchema, netWorthQuerySchema, purchaseSimulationBodySchema, savingsQuerySchema, spendingByMethodQuerySchema } from './dashboard.schema.js';
import { loadSpendingByMethod } from './spending-by-method.loader.js';
import { loadCashFlow } from './cash-flow.loader.js';
import { loadMonthForecast } from './month-forecast.loader.js';
import { loadMonthClose, saveMonthClosing } from './month-close.js';
import { loadNetWorth } from './net-worth.loader.js';
import { loadHomeSummary } from './home-summary.loader.js';
import { loadSavingsSummary } from './savings-summary.loader.js';
import { loadIncomeSplit } from './income-split.loader.js';
import { loadPurchaseSimulation } from './purchase-simulation.loader.js';
import * as dashboardService from './dashboard.service.js';
import { requestLocale } from '../../shared/i18n/locale.js';
import { loadCardDebtSummary, loadMoneyInAccountsCents } from '../accounts/money-definitions.loader.js';
import { saoPauloToday } from '../../shared/utils/sao-paulo-today.js';

export async function dashboardRoutes(app: FastifyInstance) {
  // All routes require authentication
  app.addHook('preHandler', authMiddleware());

  /**
   * GET /dashboard/overview
   * Get complete dashboard overview with all aggregated data
   */
  app.get('/overview', {
    schema: {
      description: 'Get complete dashboard overview with all aggregated data',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                summary: {
                  type: 'object',
                  properties: {
                    totalIncome: { type: 'number' },
                    totalExpense: { type: 'number' },
                    balance: { type: 'number' },
                  },
                },
                cashSummary: {
                  type: 'object',
                  properties: {
                    totalIncome: { type: 'number' },
                    totalExpense: { type: 'number' },
                    balance: { type: 'number' },
                  },
                },
                trend: {
                  type: 'object',
                  properties: {
                    incomeChange: { type: 'number' },
                    expenseChange: { type: 'number' },
                    balanceChange: { type: 'number' },
                    incomeTrend: { type: 'string' },
                    expenseTrend: { type: 'string' },
                  },
                },
                forecast: {
                  type: 'object',
                  properties: {
                    predictedIncome: { type: 'number' },
                    predictedExpense: { type: 'number' },
                    predictedBalance: { type: 'number' },
                  },
                },
                categoryBreakdown: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      income: { type: 'number' },
                      expense: { type: 'number' },
                      ownExpense: { type: 'number' },
                      total: { type: 'number' },
                    },
                  },
                },
                monthlyComparison: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      month: { type: 'string' },
                      income: { type: 'number' },
                      expense: { type: 'number' },
                    },
                  },
                },
                balanceEvolution: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      month: { type: 'string' },
                      balance: { type: 'number' },
                    },
                  },
                },
                fixedVsVariable: {
                  type: 'object',
                  properties: {
                    fixed: { type: 'number' },
                    variable: { type: 'number' },
                    fixedPercentage: { type: 'number' },
                    variablePercentage: { type: 'number' },
                  },
                },
                budgetVsRealized: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      category: { type: 'string' },
                      type: { type: 'string' },
                      budgeted: { type: 'number' },
                      spent: { type: 'number' },
                      ownSpent: { type: 'number' },
                      remaining: { type: 'number' },
                      percentage: { type: 'number' },
                      status: { type: 'string' },
                    },
                  },
                },
                heatmap: {
                  type: 'object',
                  properties: {
                    month: { type: 'string' },
                    data: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          day: { type: 'number' },
                          amount: { type: 'number' },
                        },
                      },
                    },
                    total: { type: 'number' },
                    daysInMonth: { type: 'number' },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = dashboardOverviewQuerySchema.parse(request.query);

    // If no householdId provided, ensure user has a personal household
    const householdId = query.householdId || await ensurePersonalHousehold(request);

    await requireHouseholdMember(request, householdId);

    // The month names of the comparison and the balance follow the language of the account.
    const data = await dashboardService.getDashboardOverview({ ...query, householdId }, requestLocale(request));

    return reply.send({
      success: true,
      data,
    });
  });

  /**
   * GET /dashboard/cash-flow
   * Balance of the cash accounts day by day from today, from what is already known (pending entries, recurrence
   * occurrences not yet generated, invoice payments on their due dates). Read-only.
   */
  const eventSchema = {
    type: 'object',
    properties: {
      date: { type: 'string' },
      description: { type: 'string' },
      amount: { type: 'number' },
      source: { type: 'string', enum: ['pending', 'recurrence', 'payroll', 'invoice', 'reserve'] },
      certainty: { type: 'string', enum: ['confirmed', 'expected', 'estimated'] },
      overdue: { type: 'boolean' },
      originalDate: { type: ['string', 'null'] },
      sourceId: { type: 'string' },
      accountId: { type: 'string' },
      invoiceMonth: { type: ['string', 'null'] },
      // Recurrence with an early-payment discount that can still be had: `amount` is the discounted one
      earlyDiscount: {
        type: 'object',
        properties: {
          limitDate: { type: 'string' },
          fullAmount: { type: 'number' },
          discountedAmount: { type: 'number' },
          savings: { type: 'number' },
          recurringId: { type: 'string' },
          occurrenceDate: { type: 'string' },
          canPayNow: { type: 'boolean' },
        },
      },
      // P48 07: the next occurrence of a recurrence; P48 08: the 13th, vacation and FGTS birthday withdrawal of an
      // employment (kind 'payroll', with employmentId and eventKey). What "Lançar a partir deste" opens the form with
      launch: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['recurrence', 'payroll'] },
          recurringId: { type: 'string' },
          employmentId: { type: 'string' },
          eventKey: { type: 'string' },
          dueDate: { type: 'string' },
          type: { type: 'string', enum: ['INCOME', 'EXPENSE'] },
          categoryName: { type: 'string' },
          accountId: { type: 'string' },
          description: { type: 'string' },
          amount: { type: 'number' },
        },
      },
    },
  };
  app.get('/cash-flow', {
    schema: {
      description: 'Projected cash flow of the cash accounts, day by day, from known events only',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          accountId: { type: 'string', format: 'uuid' },
          days: { type: 'integer', minimum: 1, maximum: 180 },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                currency: { type: ['string', 'null'] },
                period: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, days: { type: 'integer' } } },
                // Free balance (accounts minus what the savings goals keep); every balance below is free balance too
                startingBalance: { type: 'number' },
                allocated: { type: 'number' },
                totalBalance: { type: 'number' },
                days: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      date: { type: 'string' },
                      events: { type: 'array', items: eventSchema },
                      inflow: { type: 'number' },
                      outflow: { type: 'number' },
                      net: { type: 'number' },
                      endBalance: { type: 'number' },
                    },
                  },
                },
                summary: {
                  type: 'object',
                  properties: {
                    lowestBalance: { type: 'object', properties: { date: { type: 'string' }, amount: { type: 'number' } } },
                    firstNegativeDate: { type: ['string', 'null'] },
                    endingBalance: { type: 'number' },
                    balanceAfterDays: {
                      type: 'array',
                      items: { type: 'object', properties: { days: { type: 'integer' }, date: { type: 'string' }, balance: { type: 'number' } } },
                    },
                    totalInflow: { type: 'number' },
                    totalOutflow: { type: 'number' },
                    eventCount: { type: 'integer' },
                    estimatedCount: { type: 'integer' },
                    overdueCount: { type: 'integer' },
                    // First day after today with money coming in; null when none falls in the period
                    nextIncome: {
                      type: ['object', 'null'],
                      properties: { date: { type: 'string' }, amount: { type: 'number' }, description: { type: 'string' } },
                    },
                    // Lowest FREE balance from today to that day, never negative; null without a next income
                    spendableUntilNextIncome: {
                      type: ['object', 'null'],
                      properties: { amount: { type: 'number' }, lowestDate: { type: 'string' }, balance: { type: 'string', enum: ['free'] } },
                    },
                  },
                },
                unassignedInvoices: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      accountId: { type: 'string' },
                      accountName: { type: 'string' },
                      month: { type: 'string' },
                      dueDate: { type: ['string', 'null'] },
                      amount: { type: 'number' },
                      reason: { type: 'string', enum: ['no_payer_account', 'no_due_date'] },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = cashFlowQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadCashFlow({ householdId, accountId: query.accountId, days: query.days, locale: requestLocale(request) });
    return reply.send({ success: true, data });
  });
  /**
   * GET /dashboard/month-forecast
   * Month by month (1 to 12 months from `from`): what is expected to come in (salary, benefits, 13th, vacation, other
   * income), to go out (recurrences, card invoices on their due month, pending entries) and to be kept (savings goals), for
   * the whole household. Built on the same events as the cash flow. Read-only.
   */
  const forecastLineSchema = {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['posted', 'salary', 'benefit', 'thirteenth', 'vacation', 'fgts', 'income', 'recurrence', 'invoice', 'pending', 'reserve'] },
      description: { type: 'string' },
      date: { type: ['string', 'null'] },
      amount: { type: 'number' },
      certainty: { type: 'string', enum: ['confirmed', 'expected', 'estimated'] },
      sourceId: { type: ['string', 'null'] },
      invoiceMonth: { type: ['string', 'null'] },
      inTotal: { type: 'boolean' },
    },
  };
  const forecastBlockSchema = {
    type: 'object',
    properties: { total: { type: 'number' }, lines: { type: 'array', items: forecastLineSchema } },
  };
  app.get('/month-forecast', {
    schema: {
      description: 'Expected income, spending and savings month by month, from the same events as the cash flow',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          from: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
          months: { type: 'integer', minimum: 1, maximum: 12 },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                currency: { type: ['string', 'null'] },
                from: { type: 'string' },
                months: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      month: { type: 'string' },
                      receive: forecastBlockSchema,
                      pay: forecastBlockSchema,
                      save: forecastBlockSchema,
                      leftover: { type: 'number' },
                      afterSaving: { type: 'number' },
                      posted: { type: 'object', properties: { income: { type: 'number' }, expense: { type: 'number' } } },
                      paidByOthers: forecastBlockSchema,
                      unassignedInvoices: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            accountName: { type: 'string' },
                            dueDate: { type: 'string' },
                            invoiceMonth: { type: 'string' },
                            amount: { type: 'number' },
                            reason: { type: 'string', enum: ['no_payer_account', 'no_due_date'] },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = monthForecastQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadMonthForecast({ householdId, from: query.from, months: query.months, locale: requestLocale(request) });
    return reply.send({ success: true, data });
  });
  /**
   * GET /dashboard/month-close
   * Is the month conferred? Cash account balances, card invoices and what is still pending. Read only.
   */
  app.get('/month-close', {
    schema: {
      description: 'What still stops a month from being conferred: balances, invoices, pending entries',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
        },
      },
    },
  }, async (request, reply) => {
    const query = monthCloseQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadMonthClose({ householdId, month: query.month });
    return reply.send({ success: true, data });
  });

  /**
   * POST /dashboard/month-close
   * Records the conference of one account (or card) for a month. The system figure is computed on the server.
   */
  app.post('/month-close', {
    schema: {
      description: 'Record the conference of one account for a month: informed balance against the system balance',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const body = monthCloseBodySchema.parse(request.body);
    const householdId = body.householdId || await ensurePersonalHousehold(request);
    const membership = await requireEditor(request, householdId);

    const data = await saveMonthClosing({ householdId, month: body.month, accountId: body.accountId, informedBalance: body.informedBalance, userId: membership.userId });
    return reply.send({ success: true, data });
  });

  /**
   * GET /dashboard/net-worth
   * Net worth by month: cash accounts, investments, reserves, FGTS (estimated) minus the card debt. Read-only.
   */
  app.get('/net-worth', {
    schema: {
      description: 'Net worth by month: accounts, investments, reserves and FGTS minus the card debt, with the savings rate',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          months: { type: 'integer', minimum: 1, maximum: 36 },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
        },
      },
    },
  }, async (request, reply) => {
    const query = netWorthQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadNetWorth({ householdId, months: query.months });
    // P36 L1: the money in the accounts and the card debt as every route reads them (the series above keeps its own
    // history: the debt of each month is the one owed up to that date); the debt is null when its read fails
    const [moneyInAccountsCents, cardDebt] = await Promise.all([
      loadMoneyInAccountsCents(householdId),
      loadCardDebtSummary(householdId, saoPauloToday()).catch(() => null),
    ]);
    return reply.send({ success: true, data: { ...data, moneyInAccountsCents, cardDebt } });
  });

  /**
   * GET /dashboard/income-split
   * Where the month's income goes: spending per group (realized own share + still committed), the leftover and the
   * housing share against 0.30. The income is the household's expected income of the month. Read-only, except that the
   * default groups are created on the first use.
   */
  const shareSchema = { type: ['number', 'null'] };
  app.get('/income-split', {
    schema: {
      description: 'Where the month income goes: spending per group, leftover and housing share',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                month: { type: 'string' },
                income: { type: 'object', properties: { amount: { type: 'number' }, basis: { type: 'string', enum: ['expected'] } } },
                groups: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: ['string', 'null'] },
                      key: { type: 'string' },
                      name: { type: 'string' },
                      color: { type: ['string', 'null'] },
                      isHousing: { type: 'boolean' },
                      sortOrder: { type: 'integer' },
                      realized: { type: 'number' },
                      committed: { type: 'number' },
                      amount: { type: 'number' },
                      percentOfIncome: shareSchema,
                    },
                  },
                },
                totalSpent: { type: 'number' },
                leftover: { type: 'object', properties: { amount: { type: 'number' }, percentOfIncome: shareSchema } },
                housing: {
                  type: 'object',
                  properties: { amount: { type: 'number' }, percentOfIncome: shareSchema, reference: { type: 'number' }, housingGroups: { type: 'integer' } },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = incomeSplitQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadIncomeSplit({ householdId, month: query.month });
    return reply.send({ success: true, data });
  });

  /**
   * GET /dashboard/home
   * The Início of the phone (P27 L2): saved this month against the Investimentos budget, the accumulated investments and
   * reserves, and what to look at (categories over or ahead of their budget, possible double charges, new places).
   * Read-only; the rules are in home-summary.ts.
   */
  const watchItem = { type: 'object', properties: { kind: { type: 'string' }, key: { type: 'string' }, label: { type: 'string' }, cents: { type: 'integer' } } };
  const watchCategory = {
    type: 'object',
    properties: {
      categoryName: { type: 'string' },
      state: { type: 'string', enum: ['over', 'forecast', 'ahead'] },
      paidCents: { type: 'integer' },
      forecastCents: { type: 'integer' },
      limitCents: { type: 'integer' },
      pacePercent: { type: ['integer', 'null'] },
    },
  };
  const cardDebtSchema = {
    type: 'object',
    nullable: true,
    properties: {
      totalCents: { type: 'integer' },
      currentInvoiceCents: { type: 'integer' },
      currentInvoiceAmountCents: { type: 'integer' },
      previousOpenCents: { type: 'integer' },
      installmentInvoices: { type: 'integer' },
      lastMonth: { type: ['string', 'null'] },
      cards: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            accountId: { type: 'string' },
            name: { type: 'string' },
            totalCents: { type: 'integer' },
            currentInvoiceCents: { type: 'integer' },
            // P36: the invoice each card has to pay now; without them the screens fall back to the month of today
            currentInvoiceMonth: { type: ['string', 'null'] },
            dueDate: { type: ['string', 'null'] },
            state: { type: ['string', 'null'], enum: ['open', 'closed', 'paid', null] },
          },
        },
      },
    },
  };
  app.get('/home', {
    schema: {
      description: 'The Início: saved this month against the Investimentos budget, accumulated, and what to look at',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                month: { type: 'string' },
                elapsedPercent: { type: 'integer' },
                savings: {
                  type: 'object',
                  properties: {
                    savedCents: { type: 'integer' },
                    goalCents: { type: ['integer', 'null'] },
                    accumulatedCents: { type: 'integer' },
                    estimated: { type: 'boolean' },
                  },
                },
                watch: {
                  type: 'object',
                  properties: { items: { type: 'array', items: watchItem }, categories: { type: 'array', items: watchCategory } },
                },
                moneyInAccountsCents: { type: 'integer' },
                cardDebt: cardDebtSchema,
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = homeQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    // The server runs in the household's zone (America/Sao_Paulo): its local day is the user's today
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const data = await loadHomeSummary({ householdId, month: query.month, today });
    return reply.send({ success: true, data });
  });

  /**
   * GET /dashboard/savings
   * The Economias screen of the phone (P27 L5): saved this month against the goal (the Início's own block), the
   * accumulated with its lines (goals, investments, other assets, debt to settle on the cards), the income of the month
   * and the economy confirmed by the review. Read-only; the rules are in savings-summary.ts. The debt, the expected
   * income and the confirmed economy are null when their own read fails.
   */
  const nullable = (schema: Record<string, unknown>) => ({ ...schema, nullable: true });
  const goalsLine = { type: 'object', properties: { cents: { type: 'integer' }, count: { type: 'integer' }, inInvestmentsCount: { type: 'integer' } } };
  const valueLine = { type: 'object', properties: { cents: { type: 'integer' }, estimated: { type: 'boolean' } } };
  app.get('/savings', {
    schema: {
      description: 'The Economias screen: saved against the goal, accumulated with its lines and the debt to settle, income of the month, confirmed economy',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                month: { type: 'string' },
                savings: {
                  type: 'object',
                  properties: {
                    savedCents: { type: 'integer' },
                    goalCents: { type: ['integer', 'null'] },
                    accumulatedCents: { type: 'integer' },
                    estimated: { type: 'boolean' },
                  },
                },
                accumulated: {
                  type: 'object',
                  properties: {
                    totalCents: { type: 'integer' },
                    goals: goalsLine,
                    investments: valueLine,
                    otherAssets: valueLine,
                    debt: nullable({
                      type: 'object',
                      properties: {
                        cents: { type: 'integer' },
                        totalCents: { type: 'integer' },
                        currentInvoiceCents: { type: 'integer' },
                        installmentInvoices: { type: 'integer' },
                        lastMonth: { type: ['string', 'null'] },
                      },
                    }),
                  },
                },
                moneyInAccountsCents: { type: 'integer' },
                cardDebt: cardDebtSchema,
                income: {
                  type: 'object',
                  properties: { receivedCents: { type: 'integer' }, expectedCents: { type: ['integer', 'null'] } },
                },
                confirmed: nullable({
                  type: 'object',
                  properties: {
                    realizedCents: { type: 'integer' },
                    count: { type: 'integer' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          key: { type: 'string' },
                          label: { type: 'string' },
                          realizedCents: { type: 'integer' },
                          confirmedMonths: { type: 'integer' },
                          decidedMonth: { type: 'string' },
                        },
                      },
                    },
                  },
                }),
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = savingsQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    // The server runs in the household's zone (America/Sao_Paulo): its local day is the user's today
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const data = await loadSavingsSummary({ householdId, month: query.month, today });
    return reply.send({ success: true, data });
  });

  /**
   * GET /dashboard/spending-by-method
   * How the spending of each of the last months was paid: on a credit card or from the other accounts, by the own share,
   * with the credit fraction. Same rows as the General expense budget. Read-only.
   */
  const methodAmounts = {
    credit: { type: 'number' },
    other: { type: 'number' },
    total: { type: 'number' },
    creditShare: { type: ['number', 'null'] },
  };
  app.get('/spending-by-method', {
    schema: {
      description: 'Spending of the last months split between credit cards and the other accounts, with the credit fraction',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          householdId: { type: 'string', format: 'uuid' },
          months: { type: 'integer', minimum: 1, maximum: 12 },
          to: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                basis: { type: 'string', enum: ['own-share'] },
                months: { type: 'array', items: { type: 'object', properties: { month: { type: 'string' }, ...methodAmounts } } },
                totals: { type: 'object', properties: methodAmounts },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = spendingByMethodQuerySchema.parse(request.query);
    const householdId = query.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadSpendingByMethod({ householdId, months: query.months, to: query.to });
    return reply.send({ success: true, data });
  });

  /**
   * POST /dashboard/purchase-simulation
   * How the coming months look if a purchase were made in N installments (committed, new installment, expected income,
   * leftover, tightest month, budgets it breaks, average of the last 6 months). Read-only: nothing is saved, so a
   * member who can only view may use it.
   */
  app.post('/purchase-simulation', {
    schema: {
      description: 'Simulate an installment purchase over the coming months (read-only)',
      tags: ['Dashboard'],
      security: [{ bearerAuth: [] }],
    },
  }, async (request, reply) => {
    const body = purchaseSimulationBodySchema.parse(request.body);
    const householdId = body.householdId || await ensurePersonalHousehold(request);
    await requireHouseholdMember(request, householdId);

    const data = await loadPurchaseSimulation({
      householdId,
      totalAmount: body.totalAmount,
      installments: body.installments,
      ...(body.accountId && { accountId: body.accountId }),
      ...(body.categoryName && { categoryName: body.categoryName }),
      ...(body.firstMonth && { firstMonth: body.firstMonth }),
      ...(body.ownSharePercent !== undefined && { ownSharePercent: body.ownSharePercent }),
      ...(body.cashPrice !== undefined && { cashPrice: body.cashPrice }),
      ...(body.downPayment !== undefined && { downPayment: body.downPayment }),
      ...(body.cashbackPercent !== undefined && { cashbackPercent: body.cashbackPercent }),
      ...(body.yieldCdiPercent !== undefined && { yieldCdiPercent: body.yieldCdiPercent }),
    });
    return reply.send({ success: true, data });
  });
}
