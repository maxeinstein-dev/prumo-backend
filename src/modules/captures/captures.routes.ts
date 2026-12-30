import type { FastifyInstance, FastifyRequest } from 'fastify';
import { deviceAuthMiddleware, extractBearer, getDevice } from '../devices/device-auth.middleware.js';
import { hashDeviceToken } from '../devices/device-token.js';
import { authMiddleware, getAuthUser } from '../../shared/middleware/auth.middleware.js';
import {
  ensurePersonalHousehold,
  getUserByFirebaseUid,
  requireEditor,
  requireHouseholdMember,
} from '../../shared/middleware/authorization.middleware.js';
import {
  captureActionQuerySchema,
  dismissCaptureSchema,
  captureIdParamSchema,
  confirmCaptureSchema,
  confirmCapturePaymentSchema,
  confirmInvestmentCaptureSchema,
  listStudyQuerySchema,
  confirmTransferSchema,
  countCapturesQuerySchema,
  createCapturesSchema,
  deviceCaptureActionSchema,
  linkCaptureSchema,
  applyAdjustSchema,
  listCapturesQuerySchema,
  possibleMatchesQuerySchema,
  cardRuleSchema,
  replaceAccountRulesSchema,
  replaceCardRulesSchema,
} from './captures.schema.js';
import { confirmSavingsMove } from './captures.savings.js';
import * as capturesService from './captures.service.js';
import * as xp from './captures.xp.js';
import * as capturePayment from './captures.payment.js';
import { applyCaptureAdjust } from './captures.adjust.js';
import { findPossibleMatches } from './capture-existing-match.js';
import { autoConfirmYields } from './capture-yield.js';

// A device posts in small bursts, so 120 requests a minute is far above real use and still bounds a leaked token.
// Keyed by the token hash (not the token) so every device has its own budget behind the same NAT/proxy; without a
// bearer it falls back to the IP. The limiter runs before authentication, so the key is only a bucket name.
export const capturesRateLimit = {
  rateLimit: {
    max: 120,
    timeWindow: '1 minute',
    keyGenerator: (request: FastifyRequest) => {
      const token = extractBearer(request);
      return token ? `device:${hashDeviceToken(token)}` : request.ip;
    },
  },
} as const;

const looseObject = { type: 'object', additionalProperties: true } as const;
const objectResponse = { type: 'object', properties: { success: { type: 'boolean' }, data: looseObject } } as const;
const jwtRoute = { tags: ['Captures'], security: [{ bearerAuth: [] }] } as const;

/** The household a drafts request works on: `householdId` when given, else the caller's personal one. */
async function resolveHousehold(request: FastifyRequest, householdId: string | undefined): Promise<string> {
  return householdId ?? (await ensurePersonalHousehold(request));
}

export async function captureRoutes(app: FastifyInstance) {
  /**
   * POST /captures
   * Intake of raw bank notifications from the Android app. Device token only (not the user JWT).
   * Household and user come from the token. Repeats are not errors: they answer `duplicate`.
   */
  app.post('/', {
    config: capturesRateLimit,
    preHandler: deviceAuthMiddleware(),
    schema: {
      description:
        'Store raw notification captures (1..50 per request). Authenticate with a device token (Bearer rdt_...). ' +
        'Idempotent: an item already stored for the household answers `duplicate`.',
      tags: ['Captures'],
      security: [{ bearerAuth: [] }],
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: {
              type: 'object',
              properties: {
                results: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      dedupKey: { type: 'string' },
                      status: { type: 'string', enum: ['created', 'duplicate', 'ignored'] },
                      // P01 D3: a new spending the server understood; the phone shows a local notice for it.
                      notice: {
                        type: 'object',
                        properties: {
                          kind: { type: 'string' },
                          amountCents: { type: 'integer' },
                          merchant: { type: 'string' },
                          // P27 L3: one tap on the notice can confirm it
                          complete: { type: 'boolean' },
                        },
                      },
                    },
                  },
                },
                // P50 10: the backlog of the Caixa after this intake, so the phone can warn when it piled up (and take
                // the warning away when it did not). Additive: an old app ignores it; absent when it could not be read.
                backlog: {
                  type: 'object',
                  properties: {
                    pending: { type: 'integer' },
                    oldestWaitingDays: { type: ['integer', 'null'] },
                    overLimit: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const device = getDevice(request);
    const { items } = createCapturesSchema.parse(request.body);

    const results = await capturesService.ingestCaptures(
      { householdId: device.householdId, userId: device.userId },
      items
    );
    // The intake is what matters: a failure reading the backlog never costs the captures already stored.
    const backlog = await capturesService.countCaptureBacklog(device.householdId).catch((err: unknown) => {
      request.log.warn({ err }, 'capture backlog unavailable after intake');
      return undefined;
    });
    return reply.status(200).send({ success: true, data: backlog ? { results, backlog } : { results } });
  });

  /**
   * POST /captures/device/confirm and /captures/device/dismiss (P27 L3): the buttons of the phone notice. Device token
   * only, the same check as the intake (an EDITOR or OWNER of the token's household). The body names the capture by its
   * dedup key and nothing else; confirm uses the server's own suggestion and answers 409 (CAPTURE_INCOMPLETE,
   * CAPTURE_OWN_TRANSFER, CAPTURE_INVESTMENT, CAPTURE_OVER_LIMIT above R$ 300) when the screen is needed. Static paths, so they win over /:id/confirm.
   */
  const deviceRoute = (description: string) => ({
    config: capturesRateLimit,
    preHandler: deviceAuthMiddleware(),
    schema: { description, tags: ['Captures'], security: [{ bearerAuth: [] }], body: looseObject, response: { 200: objectResponse, 201: objectResponse } },
  });

  app.post('/device/confirm', deviceRoute('Confirm a capture from the phone notice with the server suggestion (device token)'), async (request, reply) => {
    const device = getDevice(request);
    const { dedupKey } = deviceCaptureActionSchema.parse(request.body);
    const result = await capturesService.confirmFromDevice({ householdId: device.householdId, userId: device.userId }, dedupKey);
    return reply.status(result.created ? 201 : 200).send({ success: true, data: { created: result.created, capture: result.capture } });
  });

  app.post('/device/dismiss', deviceRoute('Dismiss a capture from the phone notice (device token)'), async (request, reply) => {
    const device = getDevice(request);
    const { dedupKey } = deviceCaptureActionSchema.parse(request.body);
    const capture = await capturesService.dismissFromDevice(device.householdId, dedupKey);
    return reply.status(200).send({ success: true, data: { id: capture.id, status: capture.status } });
  });

  // The routes below take the user's own login (never a device token) and work on one household. Fastify matches
  // the static paths (/count, /account-rules) before the parametric /:id/... ones, so they do not shadow each other.
  const jwt = { preHandler: authMiddleware() };

  /** GET /captures?status=&limit=&cursor=&householdId= : drafts, newest first. VIEWER may read. */
  app.get('/', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'List the household captures (default status PENDING), newest first, with a suggestion for each',
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: 'array', items: looseObject },
            pagination: { type: 'object', properties: { nextCursor: { type: ['string', 'null'] }, hasMore: { type: 'boolean' } } },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = listCapturesQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireHouseholdMember(request, householdId);
    const result = await capturesService.listCaptures(householdId, query);
    return reply.send({ success: true, ...result });
  });

  /** GET /captures/study?package= : the XP notifications no reader understands, outside the box (P21 L6). */
  app.get('/study', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'List the notifications "em estudo" (no reader understands them; never a draft or in the PENDING count), newest first, each with the day it will be deleted (60 days after it arrived). Filter with ?package=',
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: 'array', items: looseObject },
            pagination: { type: 'object', properties: { nextCursor: { type: ['string', 'null'] }, hasMore: { type: 'boolean' } } },
          },
        },
      },
    },
  }, async (request, reply) => {
    const query = listStudyQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireHouseholdMember(request, householdId);
    const result = await xp.listStudyCaptures(householdId, query);
    return reply.send({ success: true, ...result });
  });

  /**
   * GET /captures/count?status= : for a menu badge. With status PENDING (the default) it also answers the backlog of the
   * Caixa (P50 ticket 01): `{ pending, oldestWaitingDays, overLimit }`. Additive: `count` is as before.
   */
  app.get('/count', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Count the household captures with a status (default PENDING). For PENDING it also answers backlog { pending, oldestWaitingDays, overLimit }: over the limit when the oldest pending capture entered the Caixa more than 2 whole days ago, or 10 or more wait.',
      response: { 200: objectResponse },
    },
  }, async (request, reply) => {
    const query = countCapturesQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireHouseholdMember(request, householdId);
    if (query.status === 'PENDING') {
      const backlog = await capturesService.countCaptureBacklog(householdId);
      return reply.send({ success: true, data: { count: backlog.pending, backlog } });
    }
    const count = await capturesService.countCaptures(householdId, query.status);
    return reply.send({ success: true, data: { count } });
  });

  /** GET /captures/account-rules : which account receives each (package, kind). */
  app.get('/account-rules', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'List the household capture account rules',
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: looseObject } } } },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await capturesService.listAccountRules(householdId) });
  });

  /** PUT /captures/account-rules : replace all rules at once (EDITOR+). */
  app.put('/account-rules', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Replace all capture account rules of the household (EDITOR+). Duplicate (package, kind) is a 400; an account that is not an active account of the household is a 404.',
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: looseObject } } } },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const body = replaceAccountRulesSchema.parse(request.body);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await capturesService.replaceAccountRules(householdId, body.rules) });
  });

  /** GET /captures/card-rules : which account receives the purchases of each card ending, per app. */
  app.get('/card-rules', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'List the household card-ending rules ({ package, cardLast4, accountId }); they win over the (package, kind) rules',
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: looseObject } } } },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await capturesService.listCardRules(householdId) });
  });

  /** PUT /captures/card-rules : replace all card-ending rules at once (EDITOR+). */
  app.put('/card-rules', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Replace all card-ending rules of the household (EDITOR+). cardLast4 is four digits; a duplicate (package, cardLast4) is a 400; an account that is not an active account of the household is a 404.',
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: looseObject } } } },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const body = replaceCardRulesSchema.parse(request.body);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await capturesService.replaceCardRules(householdId, body.rules) });
  });

  /** POST /captures/card-rules : teach ONE card ending (P38 L1), keeping the other rules. */
  app.post('/card-rules', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Remember one card ending (EDITOR+): { package, cardLast4, accountId }. Updates the account when the ending already has a rule; the other rules are not touched. An account that is not an active account of the household is a 404. Answers the whole list.',
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: looseObject } } } },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const body = cardRuleSchema.parse(request.body);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await capturesService.rememberCardRule(householdId, body) });
  });

  /** GET /captures/possible-matches : the transactions a capture may repeat (P38 L1). Read-only; a member may ask. */
  app.get('/possible-matches', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Transactions of the household with the same account, amount and type on a day up to three away from `date` (closest first, at most 5), none of them already tied to a capture. The screen shows them as "parece com ..." before confirming; it never blocks. Read-only.',
      response: { 200: { type: 'object', properties: { success: { type: 'boolean' }, data: { type: 'array', items: looseObject } } } },
    },
  }, async (request, reply) => {
    const { householdId: requested, ...search } = possibleMatchesQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, requested);
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await findPossibleMatches(householdId, search) });
  });

  /** POST /captures/:id/link : "É o mesmo": the capture is linked to a transaction that already exists (P38 L1). */
  app.post('/:id/link', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Link a PENDING capture to a transaction already in the books instead of writing a new one (EDITOR+): the capture becomes CONFIRMED with that transactionId and no transaction is created. Atomic; a transaction of another household is a 404, one that already belongs to another capture, or a capture that is not pending (or was confirmed as another transaction) is a 409, a transfer is a 400. Linking the same pair again answers 200.',
      response: { 200: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const input = linkCaptureSchema.parse(request.body);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    const result = await capturesService.linkCaptureToTransaction({ householdId, userId: user.id }, id, input.transactionId);
    return reply.send({ success: true, data: { created: false, capture: result.capture, transaction: result.transaction } });
  });

  /** POST /captures/:id/apply-adjust : P50 06, the item "O banco mostra diferente" is applied or kept (nothing is created). */
  app.post('/:id/apply-adjust', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description:
        'Close the item "O banco mostra diferente" of a purchase already in the books (EDITOR+). Body { action: "apply" | "keep", acknowledgePaidInvoices? }. ' +
        'apply: INSTALLMENTS replans the purchase in N installments (the rules and refusals of PUT /transactions/:id/installment-plan), AMOUNT writes the bank value ' +
        '(409 CAPTURE_ADJUST_BLOCKED for a purchase split with people, an installment or a recurrence); the capture becomes CONFIRMED tied to the purchase. ' +
        'keep: nothing changes in the purchase; the capture is DISMISSED. Both reference the bank line, so it is not offered again. Repeating the same action answers 200.',
      response: { 200: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const input = applyAdjustSchema.parse(request.body);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await applyCaptureAdjust({ householdId, userId: user.id }, id, input) });
  });

  /** POST /captures/:id/confirm : creates the transaction (201), or returns the existing one when already confirmed (200). */
  app.post('/:id/confirm', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Confirm a PENDING capture as a transaction (EDITOR+). Idempotent: an already confirmed capture answers 200 with its transaction. DISMISSED/IGNORED, or a confirmed one whose transaction was deleted, answer 409.',
      response: { 200: objectResponse, 201: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const input = confirmCaptureSchema.parse(request.body);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);

    const result = await capturesService.confirmCapture({ householdId, userId: user.id }, id, input);
    return reply.status(result.created ? 201 : 200).send({
      success: true,
      data: { capture: result.capture, transaction: result.transaction },
    });
  });

  /** POST /captures/:id/confirm-investment : an XP draft becomes an investment movement (never a transaction). */
  app.post('/:id/confirm-investment', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Confirm a PENDING XP draft (income or executed reinvestment) as an investment movement, creating the position when asked (EDITOR+). Creates no transaction and does not change any balance. Idempotent: an already confirmed capture answers 200 with its movement. A purchase needs `quantity`; an income refuses it.',
      response: { 200: objectResponse, 201: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const input = confirmInvestmentCaptureSchema.parse(request.body);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);

    const result = await xp.confirmInvestmentCapture({ householdId, userId: user.id }, id, input);
    return reply.status(result.created ? 201 : 200).send({ success: true, data: result });
  });

  /** GET /captures/:id/payment-options : the bills the capture may have paid (invoices, recurrences, rows already paid). */
  app.get('/:id/payment-options', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'The bills a capture may be the payment of (member): open card invoices around its day, occurrences of recurrences (pending, not generated yet, or already paid near the day) and invoice payments already written with its value, none of them taken by another capture; plus the combination whose values add up to the debit, as a suggestion. Read-only. A capture that cannot pay bills (a card purchase, an income, no value) answers eligible: false.',
      response: { 200: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireHouseholdMember(request, householdId);
    const data = await capturePayment.capturePaymentOptions(householdId, id);
    return reply.send({ success: true, data });
  });

  /** POST /captures/:id/confirm-payment : the capture is the debit that paid these bills; it writes no expense of its own. */
  app.post('/:id/confirm-payment', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Confirm a PENDING capture as the payment of one or more bills (EDITOR+): pay a card invoice, mark a pending occurrence of a recurrence paid, pay the next occurrence of a recurrence ahead, or link a row already paid. The items must add up to the captured value (400 otherwise). The capture is linked to every row; a row paid by another capture is a 409. 201 when something was written, 200 when it only linked rows already paid or the capture was already confirmed.',
      response: { 200: objectResponse, 201: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const input = confirmCapturePaymentSchema.parse(request.body);
    const authUser = getAuthUser(request);
    const user = await getUserByFirebaseUid(authUser.uid, authUser.email);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);

    const result = await capturePayment.confirmCapturePayment({ householdId, userId: user.id }, id, input);
    return reply.status(result.created ? 201 : 200).send({ success: true, data: result });
  });

  /** POST /captures/:id/confirm-savings : money put into, or taken out of, a savings of a goal. No body: all comes from the bank line. */
  app.post('/:id/confirm-savings', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Confirm the draft of money moved between an account and a savings linked to a goal (EDITOR+): a TRANSFER with only the account side, neither an expense nor an income. Idempotent: answers 200 with the transaction when it was already confirmed. 400 for any other capture; 409 when the savings is gone or its money is in the account balance.',
      response: { 200: objectResponse, 201: objectResponse },
    },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);

    const result = await confirmSavingsMove(householdId, id);
    return reply.status(result.created ? 201 : 200).send({ success: true, data: result });
  });

  /** POST /captures/reparse : read again, with the current parser, the drafts an older parser read (EDITOR+). */
  app.post('/transfer', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description: 'Confirm an outflow capture and an own-income capture of the same Pix as one transfer between two accounts (EDITOR+). Idempotent: answers 200 with the transfer when both were already confirmed with it. A side that is no longer pending is a 409; two captures that are not an outflow and an own income of the same amount are a 400.',
      response: { 200: objectResponse, 201: objectResponse },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const input = confirmTransferSchema.parse(request.body);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);

    const result = await capturesService.confirmTransferPair(householdId, input);
    return reply.status(result.created ? 201 : 200).send({ success: true, data: result });
  });

  app.post('/reparse', {
    ...jwt,
    schema: {
      ...jwtRoute,
      description:
        'Re-read the PENDING (and legacy IGNORED) captures of the household whose parser version is older than the current one (EDITOR+). ' +
        'Notices become DISMISSED (restorable); CONFIRMED and DISMISSED captures are never touched; no transaction is created. ' +
        'Answers { scanned, updated, understood, dismissed, notUnderstood, parserVersion }; a second run finds nothing to do.',
      response: { 200: objectResponse },
    },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await capturesService.reparseCaptures(householdId) });
  });

  /**
   * POST /captures/auto-confirm-yields : confirms now the pending yields of the household (the daily yield of a linked
   * account, the income of a fund on the XP), by the rule of capture-yield.ts. Nothing when the household turned it off.
   */
  app.post('/auto-confirm-yields', {
    ...jwt,
    schema: { ...jwtRoute, description: 'Confirm the pending yields (Rendimentos) of the household by themselves (EDITOR+)', response: { 200: objectResponse } },
  }, async (request, reply) => {
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await autoConfirmYields(householdId) });
  });

  /** POST /captures/:id/dismiss : PENDING -> DISMISSED (idempotent). */
  app.post('/:id/dismiss', {
    ...jwt,
    schema: { ...jwtRoute, description: 'Dismiss a PENDING capture (EDITOR+). Idempotent on DISMISSED; CONFIRMED answers 409. Money moved to or from a savings of a goal needs { balanceSettled: true } (the account balance is already right), or answers 409.', response: { 200: objectResponse } },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    const options = dismissCaptureSchema.parse(request.body ?? {});
    return reply.send({ success: true, data: await capturesService.dismissCapture(householdId, id, options) });
  });

  /** POST /captures/:id/restore : DISMISSED -> PENDING. */
  app.post('/:id/restore', {
    ...jwt,
    schema: { ...jwtRoute, description: 'Restore a DISMISSED capture to PENDING (EDITOR+). Any other status answers 409.', response: { 200: objectResponse } },
  }, async (request, reply) => {
    const { id } = captureIdParamSchema.parse(request.params);
    const query = captureActionQuerySchema.parse(request.query);
    const householdId = await resolveHousehold(request, query.householdId);
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await capturesService.restoreCapture(householdId, id) });
  });
}
