/**
 * P49: writes `error-codes.json` (the copy of the error catalog the frontend reads) from src/shared/errors/error-codes.ts.
 *
 *   npm run errors:catalog              regenerates error-codes.json
 *   npm run errors:catalog -- --pending also rewrites src/shared/errors/generic-code-pending.json with today's count of
 *                                       new BadRequestError( / new ConflictError( per file. The list only shrinks: raising
 *                                       a number in a PR is a review blocker (throw new CodedError instead).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { catalogJson, countGenericRefusals } from '../shared/errors/error-catalog.js';

const src = fileURLToPath(new URL('../', import.meta.url));
const repo = join(src, '..');

writeFileSync(join(repo, 'error-codes.json'), catalogJson());
console.log('error-codes.json written');

if (process.argv.includes('--pending')) {
  const counts = countGenericRefusals(src);
  writeFileSync(join(src, 'shared/errors/generic-code-pending.json'), `${JSON.stringify(counts, null, 2)}\n`);
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  console.log(`generic-code-pending.json written: ${Object.keys(counts).length} files, ${total} generic refusals`);
}
