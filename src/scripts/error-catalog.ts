/**
 * P49: writes `error-codes.json` (the copy of the error catalog the frontend reads) from src/shared/errors/error-codes.ts.
 *
 *   npm run errors:catalog              regenerates error-codes.json
 *
 * The list of pending generic refusals (generic-code-pending.json, `--pending`) is gone since ticket 21: there is no
 * BadRequestError or ConflictError any more, a refusal is new CodedError('<CODE>', …).
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { catalogJson } from '../shared/errors/error-catalog.js';

const src = fileURLToPath(new URL('../', import.meta.url));
const repo = join(src, '..');

writeFileSync(join(repo, 'error-codes.json'), catalogJson());
console.log('error-codes.json written');
