import { prisma } from '../lib/prisma';

/**
 * A Review-queue item waiting for an editor: a DRAFT campaign routed to REVIEW and not yet decided. ONE definition, read by
 * `GET /api/review` (the list) and the Today screen (the count, brief 2026-12-03-today-screen).
 */
export const PENDING_REVIEW_WHERE = { status: 'DRAFT', sendQueue: 'REVIEW', reviewedAt: null } as const;

/** How many items wait in the Review queue (every portal, like the list). */
export async function pendingReviewCount(): Promise<number> {
  return prisma.campaign.count({ where: PENDING_REVIEW_WHERE });
}
