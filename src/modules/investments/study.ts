import { CodedError } from '../../shared/errors/index.js';

/**
 * The study list (carteira L20, specs/investimentos-carteira-fase2.md section 8e): FIIs and stocks the user is weighing
 * before buying. The user types the ticker; the app brings no list, search, ranking or suggestion of funds, it only
 * checks the shape of what was typed. Pure: no database.
 */

export const MAX_STUDY_ASSETS = 20;
export const STUDY_CLASSES = ['REAL_ESTATE_FUND', 'STOCK'] as const;
export type StudyClass = (typeof STUDY_CLASSES)[number];

/** A ticker of the B3: four letters and one or two digits (TEST11, TEST4); a fractional one (TEST11F) is not. */
const TICKER = /^[A-Z]{4}\d{1,2}$/;
const MAX_NAME = 120;

export function validateStudyAsset(input: { ticker: string; assetClass: StudyClass; name?: string | null }) {
  const ticker = input.ticker.trim().toUpperCase();
  if (!TICKER.test(ticker)) throw new CodedError('STUDY_TICKER_INVALID', 'Type a ticker of the B3, like TEST11');
  if (!(STUDY_CLASSES as readonly string[]).includes(input.assetClass)) throw new CodedError('STUDY_TYPE_UNSUPPORTED', 'The study list takes only FIIs and stocks');
  const name = input.name?.trim() || ticker;
  if (name.length > MAX_NAME) throw new CodedError('STUDY_NAME_TOO_LONG', `A name has at most ${MAX_NAME} characters`, { max: MAX_NAME });
  return { ticker, assetClass: input.assetClass, name };
}
