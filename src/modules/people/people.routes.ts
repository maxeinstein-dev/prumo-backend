import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { requireEditor, requireHouseholdMember } from '../../shared/middleware/authorization.middleware.js';
import { NotFoundError } from '../../shared/errors/app-error.js';
import {
  balancesQuerySchema,
  createPersonSchema,
  createSettlementSchema,
  deleteSettlementQuerySchema,
  householdHintQuerySchema,
  householdQuerySchema,
  idParamSchema,
  ledgerQuerySchema,
  listPeopleQuerySchema,
  putSharesSchema,
  updatePersonSchema,
  updateSettlementSchema,
} from './people.schema.js';
import {
  createPerson,
  deletePerson,
  findPersonHousehold,
  getLedger,
  listBalances,
  listMonths,
  listPeople,
  updatePerson,
} from './people.service.js';
import { createSettlement, deleteSettlement, findSettlementHousehold, listSettlements, updateSettlement } from './settlements.service.js';
import {
  findTransactionHousehold,
  getTransactionShares,
  previewTransactionShares,
  putTransactionShares,
} from './shares.service.js';

const transactionParamSchema = z.object({ transactionId: z.string().uuid() });

type Access = 'member' | 'editor';

/** The authorized household and the user who asks (from their membership, never from the client). */
interface Scope {
  householdId: string;
  userId: string;
}

async function authorize(request: FastifyRequest, householdId: string, access: Access): Promise<Scope> {
  const membership = access === 'editor' ? await requireEditor(request, householdId) : await requireHouseholdMember(request, householdId);
  return { householdId, userId: membership.userId };
}

/**
 * Household of a route keyed by an id alone (`PATCH /people/:id`, `PUT /transactions/:id/shares`, ...).
 *
 * With a `householdId` hint (query) the household is authorized first and scopes the lookup, so a foreign id is
 * a plain 404 inside it. Without one the household is read from the record; a caller who is not a member of it
 * gets the same 404 as for an id that does not exist, so ids of other households are not an oracle.
 */
async function resolveHousehold(
  request: FastifyRequest,
  hint: string | undefined,
  lookup: () => Promise<string | null>,
  access: Access,
  resource: string,
): Promise<Scope> {
  if (hint) return authorize(request, hint, access);
  const householdId = await lookup();
  if (!householdId) throw new NotFoundError(resource);
  let membership;
  try {
    membership = await requireHouseholdMember(request, householdId);
  } catch (error) {
    // Not an instanceof check: AppError subclasses all end up with AppError's prototype.
    if ((error as { code?: string }).code === 'FORBIDDEN') throw new NotFoundError(resource);
    throw error;
  }
  if (access === 'editor') membership = await requireEditor(request, householdId);
  return { householdId, userId: membership.userId };
}

function personHousehold(request: FastifyRequest, personId: string, hint: string | undefined, access: Access) {
  return resolveHousehold(request, hint, () => findPersonHousehold(personId), access, 'Person');
}

function transactionHousehold(request: FastifyRequest, transactionId: string, hint: string | undefined, access: Access) {
  return resolveHousehold(request, hint, () => findTransactionHousehold(transactionId), access, 'Transaction');
}

const docs = (description: string) => ({
  description,
  tags: ['People'],
  security: [{ bearerAuth: [] }],
});

/** /people: people, balances, ledgers and settlements. */
export async function peopleRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  app.get('/', { schema: docs('List the people of a household (read: member)') }, async (request, reply) => {
    const query = listPeopleQuerySchema.parse(request.query);
    const { userId } = await authorize(request, query.householdId, 'member');
    const data = await listPeople(query.householdId, query.includeInactive === true, userId);
    return reply.send({ success: true, data });
  });

  app.post('/', { schema: docs('Create a person with optional aliases (EDITOR+). 409 when a name or alias is taken') }, async (request, reply) => {
    const input = createPersonSchema.parse(request.body);
    const { userId } = await authorize(request, input.householdId, 'editor');
    const data = await createPerson(input, userId);
    return reply.status(201).send({ success: true, data });
  });

  app.get('/balances', { schema: docs('Balance of each person ("you" is left out): positive means the person owes me; with month (YYYY-MM), also split into the months before, that month and the ones after (read: member)') }, async (request, reply) => {
    const query = balancesQuerySchema.parse(request.query);
    const { userId } = await authorize(request, query.householdId, 'member');
    const data = await listBalances(query.householdId, userId, query.month);
    return reply.send({ success: true, data });
  });

  app.patch('/:id', { schema: docs('Rename a person, replace the aliases, activate or deactivate, or mark it as me with isMe (links it to the requesting user, EDITOR+)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { householdId: hint } = householdHintQuerySchema.parse(request.query);
    const input = updatePersonSchema.parse(request.body);
    const { householdId, userId } = await personHousehold(request, id, hint, 'editor');
    const data = await updatePerson(householdId, id, input, userId);
    return reply.send({ success: true, data });
  });

  app.delete('/:id', { schema: docs('Delete a person without data (204), or deactivate one that has shares or settlements (200 with the person) (EDITOR+)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { householdId: hint } = householdHintQuerySchema.parse(request.query);
    const { householdId, userId } = await personHousehold(request, id, hint, 'editor');
    const result = await deletePerson(householdId, id, userId);
    if (result.deleted) return reply.status(204).send();
    return reply.status(200).send({ success: true, data: result.person });
  });

  app.get('/:id/ledger', { schema: docs('Shares and settlements of a person with the running balance, cursor-paginated in a total order (read: member)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const query = ledgerQuerySchema.parse(request.query);
    await requireHouseholdMember(request, query.householdId);
    const page = await getLedger(query.householdId, id, { limit: query.limit, cursor: query.cursor, order: query.order });
    return reply.send({ success: true, data: page.data, pagination: page.pagination });
  });

  app.get('/:id/months', { schema: docs('Months with shares or settlements of a person, newest first, each with its balance and the entries that add up to it (read: member)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const query = householdQuerySchema.parse(request.query);
    await requireHouseholdMember(request, query.householdId);
    const data = await listMonths(query.householdId, id);
    return reply.send({ success: true, data });
  });

  app.get('/:id/settlements', { schema: docs('Settlements of a person, newest first (read: member)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const query = householdQuerySchema.parse(request.query);
    await requireHouseholdMember(request, query.householdId);
    const data = await listSettlements(query.householdId, id);
    return reply.send({ success: true, data });
  });

  app.post('/:id/settlements', { schema: docs('Register a settlement, linking a transaction or creating it on an account (EDITOR+)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const input = createSettlementSchema.parse(request.body);
    const { userId } = await authorize(request, input.householdId, 'editor');
    const data = await createSettlement(input.householdId, id, input, userId);
    return reply.status(201).send({ success: true, data });
  });
}

/** /transactions/:transactionId/shares: the people's parts of a transaction. */
export async function transactionSharesRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  app.get('/:transactionId/shares', { schema: docs('Shares of a transaction and my part (read: member)') }, async (request, reply) => {
    const { transactionId } = transactionParamSchema.parse(request.params);
    const { householdId: hint } = householdHintQuerySchema.parse(request.query);
    const { householdId } = await transactionHousehold(request, transactionId, hint, 'member');
    const data = await getTransactionShares(householdId, transactionId);
    return reply.send({ success: true, data });
  });

  app.put('/:transactionId/shares', { schema: docs('Replace the shares of one direction of a transaction (EDITOR+); no entries removes them') }, async (request, reply) => {
    const { transactionId } = transactionParamSchema.parse(request.params);
    const { householdId: hint } = householdHintQuerySchema.parse(request.query);
    const input = putSharesSchema.parse(request.body);
    const { householdId, userId } = await transactionHousehold(request, transactionId, hint, 'editor');
    const data = await putTransactionShares(householdId, transactionId, input, userId);
    return reply.send({ success: true, data });
  });

  app.post('/:transactionId/shares/preview', { schema: docs('Compute a split without saving it (read: member)') }, async (request, reply) => {
    const { transactionId } = transactionParamSchema.parse(request.params);
    const { householdId: hint } = householdHintQuerySchema.parse(request.query);
    const input = putSharesSchema.parse(request.body);
    const { householdId, userId } = await transactionHousehold(request, transactionId, hint, 'member');
    const data = await previewTransactionShares(householdId, transactionId, input, userId);
    return reply.send({ success: true, data });
  });
}

/** /settlements/:id */
export async function settlementRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  app.patch('/:id', { schema: docs('Correct the month a settlement is about (competenceMonth, YYYY-MM); null goes back to the month of its date (EDITOR+)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { householdId: hint } = householdHintQuerySchema.parse(request.query);
    const input = updateSettlementSchema.parse(request.body);
    const { householdId } = await resolveHousehold(request, hint, () => findSettlementHousehold(id), 'editor', 'Settlement');
    const data = await updateSettlement(householdId, id, input);
    return reply.send({ success: true, data });
  });

  app.delete('/:id', { schema: docs('Delete a settlement (204); the transaction it is linked to is kept, unless ?deleteTransaction=true deletes it too, in the same database transaction (EDITOR+)') }, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { householdId: hint, deleteTransaction } = deleteSettlementQuerySchema.parse(request.query);
    const { householdId } = await resolveHousehold(request, hint, () => findSettlementHousehold(id), 'editor', 'Settlement');
    await deleteSettlement(householdId, id, { deleteTransaction: deleteTransaction === true });
    return reply.status(204).send();
  });
}
