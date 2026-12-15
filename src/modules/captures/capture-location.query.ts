import { prisma } from '../../shared/db/prisma.js';
import { captureLocationOf, type CaptureLocationDto } from './capture-location.js';

/**
 * P46: where the phone was for an entry born from a capture: the location of the capture of the same household that
 * became it, or that was confirmed as its payment (a capture that paid several entries points at the first one only;
 * the others are reached through its payments). An entry typed by hand, imported or from a capture without a location
 * has none.
 */
export async function captureLocationOfTransaction(transactionId: string, householdId: string): Promise<CaptureLocationDto | null> {
  const row = await prisma.capturedNotification.findFirst({
    where: {
      householdId,
      latitude: { not: null },
      longitude: { not: null },
      OR: [{ transactionId }, { payments: { some: { transactionId } } }],
    },
    orderBy: { postedAt: 'asc' },
    select: { latitude: true, longitude: true, locationAccuracyM: true, locatedAt: true, locationAddress: true },
  });
  return row ? captureLocationOf(row) : null;
}
