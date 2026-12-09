import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Structural guard (P34 L3): "today" in production code is the Sao Paulo day, never the UTC day. Between 21:00 and 24:00 in
 * Sao Paulo the UTC day is already the next one: the month of the net worth and of the spending rolled over three hours
 * early, a card purchase the day before the closing day went to the next invoice, a payment dated tomorrow was accepted.
 *
 * `utcToday()` with no argument is the UTC day of now: it is not allowed in production files. `utcToday(someDate)` (turning
 * a stored date into a UTC-midnight day) is fine, and so are tests. The sources of "now" are `saoPauloTodayDate()` (a date
 * value, UTC midnight of the Sao Paulo day) and `saoPauloToday()` (the 'YYYY-MM-DD' text).
 */
const root = fileURLToPath(new URL('../../', import.meta.url));

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'generated') continue;
      yield* sourceFiles(full);
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      yield full;
    }
  }
}

describe('no production file takes "today" from the UTC day', () => {
  it('has no utcToday() call without an argument', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(root)) {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      const count = (code.match(/\butcToday\(\s*\)/g) ?? []).length;
      if (count > 0) offenders.push(`${relative(root, file).split(sep).join('/')} (${count})`);
    }
    expect(offenders).toEqual([]);
  });

  // The same mistake spelled as a string: `new Date().toISOString().slice(0, 10)` is the UTC day of now, a day ahead from 21:00.
  // Used for "today" (a movement date that cannot be in the future, a snapshot date, a due date) it must be `saoPauloToday()`.
  it('has no new Date().toISOString().slice(0, 10) (or split / substring) taken as today', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(root)) {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      const count = (code.match(/new Date\(\s*\)\s*\.toISOString\(\)\s*\.(?:slice|substring|split)\(/g) ?? []).length;
      if (count > 0) offenders.push(`${relative(root, file).split(sep).join('/')} (${count})`);
    }
    expect(offenders).toEqual([]);
  });
});
