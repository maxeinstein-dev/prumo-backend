import { describe, expect, it } from 'vitest';

import { AppError, CodedError } from './app-error.js';
import { ERROR_CODES, NOT_FOUND_RESOURCES, type ErrorCode } from './error-codes.js';

describe('CodedError', () => {
  it('takes the status from the catalog and keeps the message and params', () => {
    const error = new CodedError('SIMILAR_SALARY_RECURRENCE', 'A similar salary recurrence already exists', { name: 'Fulana', max: 3 });

    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('SIMILAR_SALARY_RECURRENCE');
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('A similar salary recurrence already exists');
    expect(error.params).toEqual({ name: 'Fulana', max: 3 });
  });

  it('has no params when none were given', () => {
    const error = new CodedError('OPEN_FINANCE_NOT_CONFIGURED', 'Open Finance is not configured on this server');

    expect(error.statusCode).toBe(503);
    expect(error.params).toBeUndefined();
    expect('params' in error && error.params !== undefined).toBe(false);
  });

  it('only accepts a code of the catalog (checked by the compiler)', () => {
    // @ts-expect-error: a code outside ERROR_CODES does not compile
    const make = () => new CodedError('NAO_EXISTE', 'x');
    const known: ErrorCode = 'BAD_REQUEST';
    expect(ERROR_CODES[known].status).toBe(400);
    expect(typeof make).toBe('function');
  });

  it('points every not-found label at a 404 code of the catalog', () => {
    for (const [label, code] of Object.entries(NOT_FOUND_RESOURCES)) {
      expect(ERROR_CODES[code].status, label).toBe(404);
      expect(code, label).toMatch(/_NOT_FOUND$/);
    }
  });
});
