import { readFileSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { CodedError } from './app-error.js';
import { productionFiles, stripComments } from './error-catalog.js';
import { errorHandler } from './error-handler.js';

/**
 * P49 ticket 02: a route that declares a response schema for its errors serializes the error through it, and Fastify drops
 * every field the schema does not name. `params` must be named there, or the app gets the code without its values.
 */
function errorSchema(withParams: boolean) {
  return {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      error: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          ...(withParams ? { params: { type: 'object', additionalProperties: true } } : {}),
        },
      },
    },
  } as const;
}

async function refuse(withParams: boolean) {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  app.get('/x', { schema: { response: { 409: errorSchema(withParams) } } }, async () => {
    throw new CodedError('SIMILAR_SALARY_RECURRENCE', 'Fulana is inactive', { name: 'Fulana', max: 3 });
  });
  const res = await app.inject({ method: 'GET', url: '/x' });
  await app.close();
  return res;
}

describe('error response schemas and params', () => {
  it('a schema that names params lets them through; one that does not drops them', async () => {
    const kept = await refuse(true);
    expect(kept.statusCode).toBe(409);
    expect(kept.json()).toEqual({
      success: false,
      error: { code: 'SIMILAR_SALARY_RECURRENCE', message: 'Fulana is inactive', params: { name: 'Fulana', max: 3 } },
    });

    const dropped = await refuse(false);
    expect(dropped.json().error.params).toBeUndefined();
  });

  it('every error response schema of src names params', () => {
    const src = fileURLToPath(new URL('../../', import.meta.url));
    const offenders: string[] = [];
    for (const file of productionFiles(src)) {
      const code = stripComments(readFileSync(file, 'utf8'));
      // The `error` object of an error envelope: code and message as strings
      for (const match of code.matchAll(/error:\s*\{\s*type:\s*'object',\s*properties:\s*\{([^}]*\}){2,4}[^}]*\}/g)) {
        if (!/code:\s*\{\s*type:\s*'string'/.test(match[0])) continue;
        if (!/\bparams:/.test(match[0])) offenders.push(relative(src, file).split(sep).join('/'));
      }
    }
    expect(offenders.join('\n')).toBe('');
  });
});
