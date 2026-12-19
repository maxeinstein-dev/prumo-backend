import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { ERROR_CODES } from './error-codes.js';
import { catalogJson, productionFiles, stripComments } from './error-catalog.js';

/**
 * Structural guard (P49 ticket 02): every refusal the server sends carries a code the app can translate.
 *
 * 1. Every code of the catalog has the shape `^[A-Z][A-Z0-9_]+$`, at most 60 characters, and a 4xx or 5xx status.
 * 2. `error-codes.json` (the copy the frontend reads) is exactly what the catalog generates (`npm run errors:catalog`).
 * 3. No generic refusal is left (P49 ticket 21): zero `new BadRequestError(` / `new ConflictError(` in `src`, the two
 *    classes are not declared, exported nor imported by any production file (a refusal only compiles as
 *    `new CodedError('<CODE>', …)`), and the list of pending files (`generic-code-pending.json`) is gone.
 * 4. No file outside `shared/errors/` writes an error code as a loose string (`new AppError(…, 'X')`, `super(…, 'X')`,
 *    `code: 'X'`) that is not in the catalog.
 */
const src = fileURLToPath(new URL('../../', import.meta.url));
const repo = join(src, '..');
const rel = (file: string) => relative(src, file).split(sep).join('/');

/** `new BadRequestError(` + `new ConflictError(` per file of `src`, files with none left out (kept here, in a test file,
 * so the names never appear in production code). */
function countGenericRefusals(srcRoot: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of productionFiles(srcRoot)) {
    const count = (stripComments(readFileSync(file, 'utf8')).match(/\bnew (?:BadRequestError|ConflictError)\(/g) ?? []).length;
    if (count > 0) counts[rel(file)] = count;
  }
  return counts;
}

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

describe('no generic refusal is left (P49 ticket 21)', () => {
  it('has zero new BadRequestError( / new ConflictError( in src', () => {
    const found = countGenericRefusals(src);
    const offenders = Object.entries(found).map(([file, n]) => `${file}: ${n} generic refusals; throw new CodedError('<CODE>', …) instead`);
    expect(offenders.join('\n')).toBe('');
  });

  it('has no production file declaring, exporting or importing BadRequestError or ConflictError', () => {
    const offenders: string[] = [];
    for (const file of productionFiles(src)) {
      const code = stripComments(readFileSync(file, 'utf8'));
      const names = [...new Set([...code.matchAll(/\b(BadRequestError|ConflictError)\b/g)].map((m) => m[1]))];
      if (names.length) offenders.push(`${rel(file)}: ${names.join(', ')} (a refusal is new CodedError('<CODE>', …) with a code of the catalog)`);
    }
    expect(offenders.join('\n')).toBe('');
  });

  it('has no list of pending files any more (generic-code-pending.json)', () => {
    expect(existsSync(join(src, 'shared/errors/generic-code-pending.json')), 'generic-code-pending.json still exists').toBe(false);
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
