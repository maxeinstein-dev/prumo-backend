import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { errorHandler } from '../../shared/errors/error-handler.js';
import { SheetMirrorError } from './google-sheets.js';

// P49 ticket 20: the errors that do not extend AppError and never reach a screen. The mirror of the spreadsheet
// (SheetMirrorError) and the job errors (OpenFinanceJobError, RecurrenceRunError, InvestmentRefreshError,
// StaleMarketDataError) are thrown only by the jobs, whose log goes to prumo-ops: no route imports them, so none needs
// a code. If one ever escaped through a route, the handler would answer 500 INTERNAL_ERROR with the generic sentence.

const src = fileURLToPath(new URL('../../', import.meta.url));

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'generated' && name !== 'node_modules') out.push(...productionFiles(full));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}
const rel = (file: string) => relative(src, file).split(sep).join('/');

// Where each error is declared, and the only places allowed to use it (the jobs and the module that declares it).
const JOB_ONLY_ERRORS: Record<string, string[]> = {
  SheetMirrorError: ['modules/sheet-mirror/google-sheets.ts', 'jobs/mirrorMaxfinSheet.ts'],
  OpenFinanceJobError: ['jobs/importOpenFinance.ts'],
  RecurrenceRunError: ['jobs/processRecurrences.ts'],
  InvestmentRefreshError: ['modules/investments/investments.refresh.ts', 'jobs/refreshInvestments.ts'],
  StaleMarketDataError: ['modules/investments/investments.staleness.ts', 'jobs/refreshInvestments.ts'],
};
// The modules of those errors are reached only by the jobs (re-exports in an index.ts do not count as use).
const JOB_ONLY_MODULES = ['sheet-mirror/google-sheets', 'investments/investments.refresh', 'investments/investments.staleness'];

describe('errors of the jobs and of the spreadsheet mirror stay out of the screens', () => {
  it('each one is used only by its own module and by the jobs', () => {
    const misplaced: string[] = [];
    for (const file of productionFiles(src)) {
      const r = rel(file);
      const text = readFileSync(file, 'utf8');
      for (const [name, allowed] of Object.entries(JOB_ONLY_ERRORS)) {
        if (new RegExp(`\\b${name}\\b`).test(text) && !allowed.includes(r)) misplaced.push(`${r}: ${name}`);
      }
      if (r.startsWith('jobs/') || r.endsWith('/index.ts')) continue;
      for (const mod of JOB_ONLY_MODULES) {
        const own = r === `modules/${mod}.ts`;
        if (!own && new RegExp(`from '[^']*${mod.split('/')[1]}\\.js'`).test(text) && !JOB_ONLY_MODULES.some((m) => r === `modules/${m}.ts`)) {
          misplaced.push(`${r}: imports ${mod}`);
        }
      }
    }
    expect(misplaced).toEqual([]);
  });

  it('if a SheetMirrorError ever escaped through a route, the answer is 500 INTERNAL_ERROR with the generic sentence', async () => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    app.get('/escaped', async () => {
      throw new SheetMirrorError('Google refused the service account (403): invented reason');
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/escaped' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ success: false, error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
    await app.close();
  });
});
