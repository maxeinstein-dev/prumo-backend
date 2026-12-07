import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { BadRequestError } from '../../shared/errors/index.js';
import type { ManualQuoteInput } from './investments.schema.js';

/**
 * The close the user types for a stock position (carteira L8), for when brapi does not know the ticker and the position
 * would be worth only what was paid. It is stored like any close (asset_quotes, one per ticker and day) with source
 * 'manual': the newest close up to a date values the position, wherever it came from (valueStockPosition), and the daily
 * routine never deletes or rewrites a manual close (investments.refresh.ts).
 */

export const MANUAL_QUOTE_SOURCE = 'manual';

interface QuotablePosition {
  kind: string;
  ticker: string | null;
  closedAt: Date | null;
}

export interface SavedQuote {
  ticker: string;
  date: string;
  close: number;
  source: typeof MANUAL_QUOTE_SOURCE;
}

export async function saveManualQuote(position: QuotablePosition, input: ManualQuoteInput): Promise<SavedQuote> {
  if (position.kind !== 'STOCK_EXCHANGE' || !position.ticker) throw new BadRequestError('Only a stock exchange position has a quote');
  if (position.closedAt) throw new BadRequestError('The position is closed');
  const date = new Date(`${input.date}T00:00:00.000Z`);
  const close = new Prisma.Decimal(input.close);
  await prisma.assetQuote.upsert({
    where: { ticker_date: { ticker: position.ticker, date } },
    create: { ticker: position.ticker, date, close, source: MANUAL_QUOTE_SOURCE },
    update: { close, source: MANUAL_QUOTE_SOURCE },
  });
  return { ticker: position.ticker, date: input.date, close: input.close, source: MANUAL_QUOTE_SOURCE };
}
