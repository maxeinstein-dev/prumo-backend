import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { NotFoundError } from './app-error.js';
import { NOT_FOUND_RESOURCES } from './error-codes.js';

/**
 * P49 ticket 02: "not found" names the resource in its code, so the app can say "Essa transação não existe mais." instead of
 * "Isso não existe mais.". The sentence and the 404 stay as they were.
 */
describe('NotFoundError', () => {
  it('gives a transaction its own code, keeping the 404 and the sentence', () => {
    const error = new NotFoundError('Transaction');

    expect(error.code).toBe('TRANSACTION_NOT_FOUND');
    expect(error.statusCode).toBe(404);
    expect(error.message).toBe('Transaction not found');
  });

  it('folds the account labels into ACCOUNT_NOT_FOUND', () => {
    for (const label of ['Account', 'Source account', 'Destination account', 'Credit card account', 'Investment account', 'Card']) {
      expect(new NotFoundError(label).code, label).toBe('ACCOUNT_NOT_FOUND');
    }
    // P49 10: the label that already said "not found" ("Account not found not found") is gone from the code and the list
    expect(Object.keys(NOT_FOUND_RESOURCES).filter((label) => /not found/i.test(label))).toEqual([]);
    const src = fileURLToPath(new URL('../..', import.meta.url));
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('generated'));
    // ('Notification not found' in notifications.service.ts doubles too; it is not an account and stays for its own ticket)
    const doubled = files.filter((f) => /new NotFoundError\(\s*['"`]Account not found/.test(readFileSync(join(src, f), 'utf8')));
    expect(doubled, 'a NotFoundError("Account not found") that says "not found" twice').toEqual([]);
  });

  it('maps every label of the P49 table to its code', () => {
    const table: Record<string, string> = {
      Transactions: 'TRANSACTION_NOT_FOUND',
      'Payment transaction': 'TRANSACTION_NOT_FOUND',
      Installments: 'TRANSACTION_NOT_FOUND',
      'Recurring transaction': 'RECURRING_NOT_FOUND',
      'Skipped occurrence': 'RECURRING_NOT_FOUND',
      'Savings goal': 'SAVINGS_GOAL_NOT_FOUND',
      Person: 'PERSON_NOT_FOUND',
      User: 'USER_NOT_FOUND',
      Employment: 'EMPLOYMENT_NOT_FOUND',
      Category: 'CATEGORY_NOT_FOUND',
      'Target category': 'CATEGORY_NOT_FOUND',
      'Category group': 'CATEGORY_GROUP_NOT_FOUND',
      Position: 'POSITION_NOT_FOUND',
      Household: 'HOUSEHOLD_NOT_FOUND',
      Capture: 'CAPTURE_NOT_FOUND',
      Budget: 'BUDGET_NOT_FOUND',
      Member: 'MEMBER_NOT_FOUND',
      Membership: 'MEMBER_NOT_FOUND',
      Invite: 'INVITE_NOT_FOUND',
      Settlement: 'SETTLEMENT_NOT_FOUND',
    };
    for (const [label, code] of Object.entries(table)) {
      const error = new NotFoundError(label);
      expect(error.code, label).toBe(code);
      expect(error.statusCode, label).toBe(404);
      expect(error.message, label).toBe(`${label} not found`);
    }
  });

  it('keeps NOT_FOUND for a label outside the list, and for the default', () => {
    for (const label of ['Valuation', 'Notification not found', 'Open Finance item', 'transaction']) {
      expect(new NotFoundError(label).code, label).toBe('NOT_FOUND');
    }
    const fallback = new NotFoundError();
    expect(fallback.code).toBe('NOT_FOUND');
    expect(fallback.message).toBe('Resource not found');
  });
});
