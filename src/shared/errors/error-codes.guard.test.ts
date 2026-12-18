import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ERROR_CODES } from './error-codes.js';
import { catalogJson, countGenericRefusals, productionFiles, stripComments } from './error-catalog.js';

/**
 * Structural guard (P49 ticket 02): every refusal the server sends carries a code the app can translate.
 *
 * 1. Every code of the catalog has the shape `^[A-Z][A-Z0-9_]+$`, at most 60 characters, and a 4xx or 5xx status.
 * 2. `error-codes.json` (the copy the frontend reads) is exactly what the catalog generates (`npm run errors:catalog`).
 * 3. The generic refusals (`new BadRequestError(` / `new ConflictError(`) per file are exactly the numbers of
 *    `generic-code-pending.json`: a new one breaks (more than listed), converting one without lowering the number breaks
 *    (the list cannot lie), a file outside the list has zero. Raising a number is a review blocker; the list only shrinks.
 * 4. No file outside `shared/errors/` writes an error code as a loose string (`new AppError(…, 'X')`, `super(…, 'X')`,
 *    `code: 'X'`) that is not in the catalog.
 */
const src = fileURLToPath(new URL('../../', import.meta.url));
const repo = join(src, '..');
const rel = (file: string) => relative(src, file).split(sep).join('/');

describe('error codes catalog', () => {
  it('has codes in the shape <SUBJECT>_<REASON>, up to 60 characters, with a 4xx or 5xx status', () => {
    const offenders: string[] = [];
    for (const [code, entry] of Object.entries(ERROR_CODES)) {
      if (!/^[A-Z][A-Z0-9_]+$/.test(code)) offenders.push(`${code}: not ^[A-Z][A-Z0-9_]+$`);
      if (code.length > 60) offenders.push(`${code}: ${code.length} characters (max 60)`);
      if (!Number.isInteger(entry.status) || entry.status < 400 || entry.status > 599) offenders.push(`${code}: status ${entry.status}`);
    }
    expect(offenders.join('\n')).toBe('');
  });

  it('error-codes.json is the one the catalog generates (run npm run errors:catalog)', () => {
    const file = join(repo, 'error-codes.json');
    expect(existsSync(file), 'error-codes.json is missing: run npm run errors:catalog').toBe(true);
    const onDisk = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const generated = catalogJson();
    if (onDisk === generated) return;
    // Name the codes that differ, so the failure says what to look at
    type Entry = { code: string; status: number; params: string[] };
    let disk: Entry[] = [];
    try {
      disk = JSON.parse(onDisk) as Entry[];
    } catch {
      // unreadable: every code differs
    }
    const byCode = (list: Entry[]) => new Map(list.map((e) => [e.code, JSON.stringify(e)]));
    const [a, b] = [byCode(disk), byCode(JSON.parse(generated) as Entry[])];
    const differing = [...new Set([...a.keys(), ...b.keys()])].filter((code) => a.get(code) !== b.get(code));
    expect(
      `error-codes.json differs from src/shared/errors/error-codes.ts (run npm run errors:catalog): ${differing.join(', ') || 'formatting or order'}`,
    ).toBe('');
  });
});

describe('generic refusals only shrink (generic-code-pending.json)', () => {
  it('counts exactly the listed new BadRequestError( / new ConflictError( per file, and zero elsewhere', () => {
    const pending = JSON.parse(readFileSync(join(src, 'shared/errors/generic-code-pending.json'), 'utf8')) as Record<string, number>;
    const found = countGenericRefusals(src);
    const offenders: string[] = [];
    for (const file of new Set([...Object.keys(pending), ...Object.keys(found)])) {
      const listed = pending[file] ?? 0;
      const actual = found[file] ?? 0;
      if (listed === 0 && file in pending) offenders.push(`${file}: listed with ${listed}; a file with no generic refusal leaves the list`);
      else if (actual > listed) offenders.push(`${file}: ${actual} generic refusals, the list allows ${listed}; throw new CodedError('<CODE>', …) instead`);
      else if (actual < listed) offenders.push(`${file}: ${actual} generic refusals, the list says ${listed}; lower the number in generic-code-pending.json`);
    }
    expect(offenders.join('\n')).toBe('');
  });
});

describe('no loose error code outside the catalog', () => {
  it('has every code written as text (new AppError, super, code:) in ERROR_CODES', () => {
    const loose = [
      /\bnew AppError\([^;]*?,\s*['"`]([A-Z][A-Z0-9_]+)['"`]\s*(?:,[^;)]*)?\)/g,
      /\bsuper\([^;]*?,\s*['"`]([A-Z][A-Z0-9_]+)['"`]\s*\)/g,
      /\bcode:\s*['"`]([A-Z][A-Z0-9_]+)['"`]/g,
    ];
    const offenders: string[] = [];
    for (const file of productionFiles(src)) {
      const name = rel(file);
      if (name.startsWith('shared/errors/')) continue;
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const pattern of loose) {
        for (const match of code.matchAll(pattern)) {
          if (!(match[1] in ERROR_CODES)) offenders.push(`${name}: ${match[1]}`);
        }
      }
    }
    expect(offenders.join('\n')).toBe('');
  });
});
