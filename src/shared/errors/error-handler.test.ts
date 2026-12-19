import { describe, expect, it, vi } from 'vitest';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

import { AppError, CodedError, NotFoundError, TooManyRequestsError } from './app-error.js';
import { errorHandler } from './error-handler.js';

function run(error: Error | FastifyError) {
  const send = vi.fn();
  const status = vi.fn(() => ({ send }));
  const header = vi.fn();
  const reply = { status, header } as unknown as FastifyReply;
  const request = { log: { error: vi.fn() } } as unknown as FastifyRequest;
  errorHandler(error, request, reply);
  return { status, send, header };
}

function fastifyError(statusCode: number, code: string, message: string): FastifyError {
  return Object.assign(new Error(message), { statusCode, code }) as FastifyError;
}

describe('errorHandler', () => {
  it('reports an upload over the multipart limit as 413 instead of 500', () => {
    const { status, send } = run(fastifyError(413, 'FST_REQ_FILE_TOO_LARGE', 'request file too large'));

    expect(status).toHaveBeenCalledWith(413);
    expect(send).toHaveBeenCalledWith({
      success: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'request file too large' },
    });
  });

  it('keeps other Fastify client errors as 4xx with the same envelope', () => {
    const { status, send } = run(fastifyError(415, 'FST_ERR_CTP_INVALID_MEDIA_TYPE', 'Unsupported Media Type'));

    expect(status).toHaveBeenCalledWith(415);
    expect(send).toHaveBeenCalledWith({
      success: false,
      error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported Media Type' },
    });
  });

  it('reports a rate limit as 429 TOO_MANY_REQUESTS', () => {
    const { status, send } = run(fastifyError(429, 'FST_ERR_RATE_LIMIT', 'Rate limit exceeded'));

    expect(status).toHaveBeenCalledWith(429);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ error: { code: 'TOO_MANY_REQUESTS' } });
  });

  it('answers a TooManyRequestsError with 429 and the Retry-After header', () => {
    const { status, send, header } = run(new TooManyRequestsError('slow down', 90));

    expect(status).toHaveBeenCalledWith(429);
    expect(header).toHaveBeenCalledWith('Retry-After', '90');
    expect(send.mock.calls[0]?.[0]).toMatchObject({ success: false, error: { code: 'TOO_MANY_REQUESTS', message: 'slow down' } });
  });

  it('reports a database unique violation (Prisma P2002) as a 409 conflict instead of a 500', () => {
    const violation = Object.assign(new Error('Unique constraint failed on transactions_household_id_source_ref_key'), {
      code: 'P2002',
    });

    const { status, send } = run(violation);

    expect(status).toHaveBeenCalledWith(409);
    expect(send).toHaveBeenCalledWith({
      success: false,
      error: { code: 'CONFLICT', message: 'A record with the same unique value already exists' },
    });
  });

  it('still answers application errors with their own status and code', () => {
    const { status, send } = run(new AppError('nope', 400, 'BAD_REQUEST'));

    expect(status).toHaveBeenCalledWith(400);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ success: false, error: { code: 'BAD_REQUEST', message: 'nope' } });
  });

  it('still answers unknown errors with 500', () => {
    const { status, send } = run(new Error('boom'));

    expect(status).toHaveBeenCalledWith(500);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });

  it('does not turn a 5xx Fastify error into a client error', () => {
    const { status } = run(fastifyError(503, 'FST_ERR_SOMETHING', 'unavailable'));

    expect(status).toHaveBeenCalledWith(500);
  });

  // P49 ticket 02: the data that goes inside the sentence also goes in `params`, so the app can write its own text.
  it('sends the params of a CodedError with the status of the catalog', () => {
    const { status, send } = run(new CodedError('SIMILAR_SALARY_RECURRENCE', 'Fulana is inactive', { name: 'Fulana', max: 3 }));

    expect(status).toHaveBeenCalledWith(409);
    expect(send).toHaveBeenCalledWith({
      success: false,
      error: { code: 'SIMILAR_SALARY_RECURRENCE', message: 'Fulana is inactive', params: { name: 'Fulana', max: 3 } },
    });
  });

  it('answers an error without params exactly as before (no params field)', () => {
    const coded = run(new CodedError('OPEN_FINANCE_AUTH_FAILED', 'Pluggy refused the server credentials'));
    expect(coded.status).toHaveBeenCalledWith(502);
    expect(coded.send).toHaveBeenCalledWith({
      success: false,
      error: { code: 'OPEN_FINANCE_AUTH_FAILED', message: 'An unexpected error occurred' },
    });

    const missing = run(new NotFoundError('Transaction'));
    expect(missing.status).toHaveBeenCalledWith(404);
    expect(missing.send).toHaveBeenCalledWith({
      success: false,
      error: { code: 'TRANSACTION_NOT_FOUND', message: 'Transaction not found' },
    });
  });
});
