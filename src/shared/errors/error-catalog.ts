import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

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

/** `new BadRequestError(` + `new ConflictError(` per file of `src` (path relative to `src`, with /), files with none left out. */
export function countGenericRefusals(srcRoot: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of productionFiles(srcRoot)) {
    const count = (stripComments(readFileSync(file, 'utf8')).match(/\bnew (?:BadRequestError|ConflictError)\(/g) ?? []).length;
    if (count > 0) counts[relative(srcRoot, file).split(sep).join('/')] = count;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
