import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * The project is Prumo. The name it had before must not come back in any versioned file: code, comments, texts,
 * README, test names, paths. The old name is spelled in pieces here so this file does not flag itself.
 * "(?<![a-z])" keeps words that only contain it (correct, direct) out; "(?!ngl)" keeps "rectangle" out.
 */
const OLD_NAME = new RegExp(`(?<![a-z])${['re', 'cta'].join('')}(?!ngl)`, 'i');

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

describe('project name', () => {
  it('lists the versioned files', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('no versioned path carries the old name', () => {
    expect(files.filter((f) => OLD_NAME.test(f))).toEqual([]);
  });

  it('no line of a versioned text file carries the old name', () => {
    const hits: string[] = [];
    for (const file of files) {
      const bytes = readFileSync(join(root, file));
      if (bytes.includes(0)) continue; // binary (images)
      bytes
        .toString('utf8')
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (OLD_NAME.test(line)) hits.push(`${file}:${i + 1}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
