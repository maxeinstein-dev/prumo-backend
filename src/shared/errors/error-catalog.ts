import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { ERROR_CODES } from './error-codes.js';

/**
 * P49: what `npm run errors:catalog` writes and `error-codes.guard.test.ts` checks. Kept apart from error-codes.ts so the
 * server never loads `fs` for the catalog.
 */

/** `error-codes.json`: the catalog as a list ordered by code, the format the frontend copies to tests/backend-error-codes.json. */
export function catalogJson(): string {
  const entries = Object.entries(ERROR_CODES)
    .map(([code, entry]) => ({ code, status: entry.status, params: [...('params' in entry ? (entry.params as readonly string[]) : [])] }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** Production source files of `src` (no tests, no test fixtures, no generated Prisma client, no declarations). */
export function* productionFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'generated' || name === '__fixtures__') continue;
      yield* productionFiles(full);
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      yield full;
    }
  }
}

/** The code without block and line comments (a `//` right after `:` is a URL, not a comment). */
export function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}
