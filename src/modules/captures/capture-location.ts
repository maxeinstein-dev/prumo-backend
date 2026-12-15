import type { CaptureItemInput } from './captures.schema.js';
import type { ParsedCapture } from './parsers/index.js';

/**
 * P46: where the phone was when the bank notice arrived (the "local da captura": not the address of the shop). Pure, no
 * database: what is stored for a new capture and what the API answers.
 */

/** The location columns of a new capture. */
export interface CaptureLocationColumns {
  latitude?: number;
  longitude?: number;
  locationAccuracyM?: number | null;
  locatedAt?: Date | null;
  locationAddress?: string | null;
}

/**
 * Only an outflow keeps where the phone was (a card or debit purchase, a Pix sent): the reading says so (an EXPENSE that
 * is not a notice). An income, a notice and a text no reader understood drop it, so the place is never stored for
 * nothing. A text no reader understands today loses its place for good, even if a later parser (reparse) reads it as an
 * outflow: keeping points of notices nobody understood is what the rule avoids. The accuracy is kept in whole meters.
 */
export function locationColumns(item: Pick<CaptureItemInput, 'location'>, parsed: ParsedCapture | null): CaptureLocationColumns {
  const location = item.location;
  if (!location || !parsed || parsed.ignore || parsed.type !== 'EXPENSE') return {};
  return {
    latitude: location.latitude,
    longitude: location.longitude,
    locationAccuracyM: location.accuracyMeters === undefined ? null : Math.round(location.accuracyMeters),
    locatedAt: location.locatedAt === undefined ? null : new Date(location.locatedAt),
    locationAddress: location.address ?? null,
  };
}

/** Where the phone was, as the API answers it. Accuracy and time may be unknown (the phone did not have them). */
export interface CaptureLocationDto {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  locatedAt: string | null;
  /** Street and neighborhood resolved on the phone (P46 #02); null when it had none. */
  address: string | null;
}

export function captureLocationOf(row: {
  latitude: number | null;
  longitude: number | null;
  locationAccuracyM: number | null;
  locatedAt: Date | null;
  locationAddress: string | null;
}): CaptureLocationDto | null {
  if (row.latitude == null || row.longitude == null) return null;
  return {
    latitude: row.latitude,
    longitude: row.longitude,
    accuracyMeters: row.locationAccuracyM ?? null,
    locatedAt: row.locatedAt ? row.locatedAt.toISOString() : null,
    address: row.locationAddress ?? null,
  };
}
