import { describe, expect, it } from 'vitest';

import { categoryLabel, formatDayFor, requestLocale, resolveLocale } from './locale.js';

// The language of the texts the API writes for a person (notifications, warnings): the `locale` of the account,
// Portuguese unless it says English. The same rule as the frontend (src/utils/locale.ts).
describe('resolveLocale', () => {
  it('English for any en-* value, Portuguese for everything else (missing, empty, other languages)', () => {
    expect(resolveLocale('en-US')).toBe('en-US');
    expect(resolveLocale('en')).toBe('en-US');
    expect(resolveLocale('EN-gb')).toBe('en-US');
    expect(resolveLocale('pt-BR')).toBe('pt-BR');
    expect(resolveLocale('es-ES')).toBe('pt-BR');
    expect(resolveLocale('')).toBe('pt-BR');
    expect(resolveLocale(null)).toBe('pt-BR');
    expect(resolveLocale(undefined)).toBe('pt-BR');
    expect(resolveLocale(42)).toBe('pt-BR');
  });
});

describe('requestLocale', () => {
  it('the locale the household check read from the account, Portuguese before it ran', () => {
    expect(requestLocale({ userLocale: 'en-US' } as never)).toBe('en-US');
    expect(requestLocale({} as never)).toBe('pt-BR');
  });
});

describe('categoryLabel', () => {
  it('system categories and the General budget in each language; a custom name stays as it is', () => {
    expect(categoryLabel('GROCERIES', 'pt-BR')).toBe('Supermercado');
    expect(categoryLabel('GROCERIES', 'en-US')).toBe('Groceries');
    expect(categoryLabel('FOOD', 'en-US')).toBe('Food & Dining');
    expect(categoryLabel('GENERAL', 'pt-BR')).toBe('Geral');
    expect(categoryLabel('GENERAL', 'en-US')).toBe('General');
    expect(categoryLabel('Feira do bairro', 'en-US')).toBe('Feira do bairro');
  });
});

describe('formatDayFor', () => {
  it('dd/mm/yyyy in Portuguese, "May 25, 2027" in English', () => {
    expect(formatDayFor('2027-05-25', 'pt-BR')).toBe('25/05/2027');
    expect(formatDayFor('2027-05-25', 'en-US')).toBe('May 25, 2027');
  });
});
