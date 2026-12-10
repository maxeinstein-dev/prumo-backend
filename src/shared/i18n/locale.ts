/**
 * Language of the texts the API writes for a person (notifications, warnings, descriptions). The account keeps it in
 * `User.locale`; Portuguese is the default and English the other language, the same rule as the frontend
 * (src/utils/locale.ts there). Error messages are not here: they stay in English, and the frontend maps them.
 */
import type { FastifyRequest } from 'fastify';

import { CATEGORY_NAME_DISPLAY, CategoryName, GENERAL_BUDGET_CATEGORY } from '../enums/index.js';

export type AppLocale = 'pt-BR' | 'en-US';
export const DEFAULT_LOCALE: AppLocale = 'pt-BR';

declare module 'fastify' {
  interface FastifyRequest {
    /** Language of the account asking, set by requireHouseholdMember once it has read the account. */
    userLocale?: AppLocale;
  }
}

/** English for any `en*` value, Portuguese for everything else. */
export function resolveLocale(value: unknown): AppLocale {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith('en') ? 'en-US' : DEFAULT_LOCALE;
}

/** The language of the account behind a request, Portuguese before the household check read it. */
export function requestLocale(request: Pick<FastifyRequest, 'userLocale'>): AppLocale {
  return request.userLocale ?? DEFAULT_LOCALE;
}

/** A 'YYYY-MM-DD' day: "25/05/2027" in Portuguese, "May 25, 2027" in English. */
export function formatDayFor(ymd: string, locale: AppLocale): string {
  const [y, m, d] = ymd.split('-');
  if (locale === 'pt-BR') return `${d}/${m}/${y}`;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(date);
}

/** An amount in reais the way the account reads it: "R$ 1.234,50" in Portuguese, "R$1,234.50" in English. */
export function formatMoneyFor(value: number, locale: AppLocale): string {
  const text = new Intl.NumberFormat(locale, { style: 'currency', currency: 'BRL' }).format(value);
  return text.replace(/\u00a0/g, ' ');
}

/** A percentage with two decimals: "80,06%" in Portuguese, "80.06%" in English. */
export function formatPercentFor(value: number, locale: AppLocale): string {
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}%`;
}

/** English names of the system categories: the same ones the frontend shows (en-US.json, `category<NAME>`). */
const CATEGORY_NAME_DISPLAY_EN: Record<CategoryName, string> = {
  [CategoryName.SALARY]: 'Salary',
  [CategoryName.FREELANCE]: 'Freelance',
  [CategoryName.INVESTMENTS]: 'Investments',
  [CategoryName.SALES]: 'Sales',
  [CategoryName.RENTAL_INCOME]: 'Rental Income',
  [CategoryName.OTHER_INCOME]: 'Other Income',
  [CategoryName.FOOD]: 'Food & Dining',
  [CategoryName.TRANSPORTATION]: 'Transportation',
  [CategoryName.HOUSING]: 'Housing',
  [CategoryName.HEALTHCARE]: 'Healthcare',
  [CategoryName.EDUCATION]: 'Education',
  [CategoryName.ENTERTAINMENT]: 'Entertainment',
  [CategoryName.CLOTHING]: 'Clothing',
  [CategoryName.UTILITIES]: 'Utilities',
  [CategoryName.SUBSCRIPTIONS]: 'Subscriptions',
  [CategoryName.ONLINE_SHOPPING]: 'Online Shopping',
  [CategoryName.GROCERIES]: 'Groceries',
  [CategoryName.RESTAURANT]: 'Restaurant',
  [CategoryName.FUEL]: 'Fuel',
  [CategoryName.PHARMACY]: 'Pharmacy',
  [CategoryName.OTHER_EXPENSES]: 'Other Expenses',
  [CategoryName.TRANSFER]: 'Internal Transfer',
  [CategoryName.ALLOCATION]: 'Allocation',
};

/**
 * Display name of a system category or of the General budget in a language; anything else (a custom name already
 * read) is returned as it is. CATEGORY_NAME_DISPLAY stays the Portuguese one the imports compare names with.
 */
export function categoryLabel(categoryName: string, locale: AppLocale): string {
  if (categoryName === GENERAL_BUDGET_CATEGORY) return locale === 'en-US' ? 'General' : 'Geral';
  const names = locale === 'en-US' ? CATEGORY_NAME_DISPLAY_EN : CATEGORY_NAME_DISPLAY;
  return names[categoryName as CategoryName] ?? categoryName;
}
