import { prisma } from '../../shared/db/prisma.js';
import { captureLocationOf, type CaptureLocationDto } from './capture-location.js';

/**
 * P46: where the phone was for an entry born from a capture: the location of the capture of the same household that
 * became it. An entry typed by hand, imported or from a capture without a location has none.
 */
export async function entryCaptureLocation(transactionId: string, householdId: string): Promise<CaptureLocationDto | null> {
  const row = await prisma.capturedNotification.findFirst({
    where: { householdId, transactionId, latitude: { not: null }, longitude: { not: null } },
    orderBy: { postedAt: 'asc' },
    select: { latitude: true, longitude: true, locationAccuracyM: true, locatedAt: true },
  });
  return row ? captureLocationOf(row) : null;
}
