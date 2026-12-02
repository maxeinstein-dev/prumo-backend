import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { shouldRunStartupMigrations } from './migrations.js';

// The deploy runs `prisma migrate deploy` in the build, through the direct connection. Running it again when the server
// starts went through the Neon pooler, where the advisory lock is taken and released on different connections: the
// lock stayed held and the next build timed out waiting for it (02/12/2026). The server migrates on start only when
// asked to (FIRST_RUN=true, a first local run), never just because it is production.
describe('migrations when the server starts', () => {
  it('production does not migrate on start: the build already did, through the direct connection', () => {
    expect(shouldRunStartupMigrations({ NODE_ENV: 'production' })).toBe(false);
    expect(shouldRunStartupMigrations({ NODE_ENV: 'production', FIRST_RUN: 'false' })).toBe(false);
  });

  it('FIRST_RUN=true still migrates on start, in any environment', () => {
    expect(shouldRunStartupMigrations({ NODE_ENV: 'production', FIRST_RUN: 'true' })).toBe(true);
    expect(shouldRunStartupMigrations({ NODE_ENV: 'development', FIRST_RUN: 'true' })).toBe(true);
  });

  it('development without FIRST_RUN does not migrate on start', () => {
    expect(shouldRunStartupMigrations({ NODE_ENV: 'development' })).toBe(false);
  });

  it('the server asks this function, and nothing else, before running the migrations', () => {
    const app = readFileSync(new URL('../../app.ts', import.meta.url), 'utf-8');
    expect(app).toMatch(/if \(shouldRunStartupMigrations\(process\.env\)\)/);
    expect(app).not.toMatch(/isProduction \|\| process\.env\.FIRST_RUN/);
  });
});
