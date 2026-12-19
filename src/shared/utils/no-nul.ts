import { CodedError } from '../errors/app-error.js';

/**
 * PostgreSQL text cannot store U+0000 ("invalid byte sequence for encoding UTF8: 0x00"), and a JSON body can carry it as
 * the escape \u0000. Left alone it reaches the insert or the query and comes back as a 500; this refuses it first.
 */
export function containsNul(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  if (depth > 20 || value === null || typeof value !== 'object') return false;
  const items = Array.isArray(value) ? value : Object.entries(value as Record<string, unknown>).flat();
  return items.some((item) => containsNul(item, depth + 1));
}

/** @throws TEXT_HAS_NUL (400) when any text in `value` (keys included, at any depth) has a NUL character. */
export function assertNoNul(value: unknown): void {
  if (containsNul(value)) throw new CodedError('TEXT_HAS_NUL', 'Text cannot contain NUL characters.');
}
