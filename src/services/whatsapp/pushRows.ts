import { prisma } from '../../lib/prisma';
import { getQueue, istDay, istDayBounds, type QueueOpts } from './queue';

/** The 48-hour window every WhatsApp list shows (devices, and the promos on Premium). */
export const DEVICE_WINDOW_HOURS = 48;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type PushKind = 'article' | 'course' | 'product' | 'page';

/** A promo = a push that is not a taxscan.in article: an academy course, a shop product or another allowed page (what the team calls an "ad"). */
export const isPromoKind = (kind: PushKind | null | undefined): boolean => !!kind && kind !== 'article';

/** Does the sender's Compose "Post to" untick name this list? (`whatsapp_device:<slug>` / `whatsapp_premium`.) */
export const skippedOn = (r: { socialSkip: readonly string[] }, key: string): boolean => r.socialSkip.includes(key);

// --- The 48-hour list --------------------------------------------------------------------------------------------------------------------

export type PushRow = { key: string; campaignId: string; pushedAt: Date; headline: string; category: string | null; kind?: PushKind; url: string; socialSkip: string[] };

/**
 * Every push of the last 48 hours, newest first: the channel queue's rows for the IST days the window touches (`getQueue`, so the same rules),
 * minus the pushes whose sender unticked WhatsApp on Compose (those never list on a device), plus each row's URL (the queue row carries the
 * channel's own post text, which is tagged for the channel, not for a device).
 */
export async function listPushRows(portal: string, now: Date, opts: QueueOpts = {}): Promise<PushRow[]> {
  const since = new Date(now.getTime() - DEVICE_WINDOW_HOURS * HOUR_MS);
  const days: string[] = [];
  for (let t = istDayBounds(istDay(since)).start.getTime(); t <= now.getTime(); t += DAY_MS) days.push(istDay(new Date(t)));
  const seen = new Map<string, { key: string; campaignId: string; pushedAt: Date; headline: string; category: string | null; kind?: PushKind }>();
  // the days are independent reads (brief 2026-12-10-whatsapp-lists-speed); folded in day order, so the first day to list a key still wins
  for (const q of await Promise.all(days.map((day) => getQueue(portal, day, opts)))) {
    for (const r of q.rows) {
      if (r.skipReason) continue;
      const at = new Date(r.pushedAt);
      if (at < since || at > now || seen.has(r.articleKey)) continue;
      seen.set(r.articleKey, { key: r.articleKey, campaignId: r.campaignId, pushedAt: at, headline: r.headline, category: r.category, ...(r.kind ? { kind: r.kind } : {}) });
    }
  }
  if (seen.size === 0) return [];
  opts.deadline?.check();
  const camps = await prisma.campaign.findMany({ where: { id: { in: [...seen.values()].map((r) => r.campaignId) } }, select: { id: true, url: true, socialSkip: true } });
  const campOf = new Map(camps.map((c) => [c.id, c]));
  return [...seen.values()]
    .flatMap((r) => (campOf.has(r.campaignId) ? [{ ...r, url: campOf.get(r.campaignId)!.url, socialSkip: campOf.get(r.campaignId)!.socialSkip }] : []))
    .sort((a, b) => b.pushedAt.getTime() - a.pushedAt.getTime() || (a.campaignId < b.campaignId ? 1 : -1));
}

