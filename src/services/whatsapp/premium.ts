import { isAllowedPushUrl } from '../../lib/urlAllowlist';
import { prisma } from '../../lib/prisma';
import { articleKey } from '../reports';
import { isPublicArticleCampaign } from '../social/publicCampaign';
import { articleContentOf, cleanHeadline } from './postText';
import { istTime } from './queue';
import { withWhatsAppPremiumUtm } from './utm';

/**
 * WhatsApp "Premium group" list (brief 2026-12-03-whatsapp-premium-group). Every taxscan.in article CAPTURED in the last 48 hours,
 * newest first, each with a ready post, so the team can paste a pair of stories into the paid readers' WhatsApp groups every 15-20
 * minutes. Nothing posts to WhatsApp by itself (it has no group-posting API); the team marks each article Posted or Skipped and the
 * marks are shared (`WhatsAppGroupPost`, one row per article, no row = To do).
 *
 * Unlike the channel queue (`queue.ts`), the source is not "what was pushed" but "what was published": any Campaign status counts
 * (DRAFT, REVIEW, SCHEDULED, SENT, EXPIRED), because the editorial pacer pushes only a fraction of what taxscan publishes. Reads
 * Campaign + WhatsAppGroupPost only (never Event).
 */

/** How far back a capture still lists. */
export const PREMIUM_WINDOW_HOURS = 48;
const HOUR_MS = 60 * 60 * 1000;

export type PremiumStatus = 'TODO' | 'POSTED' | 'SKIPPED';

export type PremiumRow = {
  articleKey: string;
  /** The article's EARLIEST captured campaign in the window (a backfill clone or re-push never adds a row). */
  campaignId: string;
  capturedAt: string;
  /** "HH:MM" IST. */
  capturedTime: string;
  headline: string;
  category: string | null;
  status: PremiumStatus;
  actedBy: { id: string; email: string } | null;
  actedAt: string | null;
  /** The ready post, built here and never in the client: `*headline*`, a blank line, the tagged link. */
  text: string;
};

export type PremiumResult = {
  rows: PremiumRow[];
  /** The two NEWEST To do articles (one when only one is left, null when none), their posts joined by one blank line. */
  next2: { keys: string[]; text: string } | null;
  counts: { todo: number; posted: number; skipped: number; all: number };
};

/**
 * `*<headline>*` + a blank line + the article link tagged `taxscan-whatsapp / whatsapp / whatsapp-premium / <id or slug>`.
 * No short line (the old Google Sheet carried title + link only). The link is the campaign's own URL with the UTMs SET, so any
 * UTM already on it is replaced, never duplicated. null when the URL isn't a taxscan.in article, the headline is empty once
 * WhatsApp's formatting characters are removed, or the final link fails the `ALLOWED_PUSH_HOSTS` check.
 */
export function buildPremiumPostText(c: { title: string; url: string }): string | null {
  const content = articleContentOf(c);
  if (!content) return null;
  const headline = cleanHeadline(c.title);
  if (!headline) return null;
  let link: string;
  try {
    link = withWhatsAppPremiumUtm(c.url.trim(), content);
  } catch {
    return null;
  }
  if (!isAllowedPushUrl(link)) return null;
  return `*${headline}*\n\n${link}`;
}

type Article = { key: string; campaignId: string; capturedAt: Date; headline: string; category: string | null; text: string };

/** The current list, newest first (no marks yet). One findMany over the window, grouped by `articleKey()`. */
async function listArticles(portal: string, now: Date): Promise<Article[]> {
  const since = new Date(now.getTime() - PREMIUM_WINDOW_HOURS * HOUR_MS);
  const captured = await prisma.campaign.findMany({
    where: { portal, createdAt: { gte: since }, url: { startsWith: 'http' } },
    select: { id: true, title: true, url: true, target: true, categories: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  // Ascending, so the first row met for a key is the article's earliest capture; later ones (a clone, a re-push) are ignored.
  const byKey = new Map<string, Article>();
  for (const c of captured) {
    // The channels' one shared rule: a taxscan.in article (never academy / shop / the home page / a section page) and not a TEST send.
    if (!isPublicArticleCampaign(c)) continue;
    const k = articleKey(c);
    if (byKey.has(k)) continue;
    const text = buildPremiumPostText(c); // an off-allowlist link or an empty headline: never listed
    if (!text) continue;
    byKey.set(k, { key: k, campaignId: c.id, capturedAt: c.createdAt, headline: c.title, category: c.categories[0] ?? null, text });
  }
  return [...byKey.values()].sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime() || (a.campaignId < b.campaignId ? 1 : -1));
}

export async function getPremiumList(portal: string, now: Date): Promise<PremiumResult> {
  const articles = await listArticles(portal, now);
  const marks = articles.length
    ? await prisma.whatsAppGroupPost.findMany({
        where: { articleKey: { in: articles.map((a) => a.key) } },
        include: { actedBy: { select: { id: true, email: true } } },
      })
    : [];
  const markOf = new Map(marks.map((m) => [m.articleKey, m]));
  const rows: PremiumRow[] = articles.map((a) => {
    const m = markOf.get(a.key);
    return {
      articleKey: a.key,
      campaignId: a.campaignId,
      capturedAt: a.capturedAt.toISOString(),
      capturedTime: istTime(a.capturedAt),
      headline: a.headline,
      category: a.category,
      status: m ? m.status : 'TODO',
      actedBy: m?.actedBy ?? null,
      actedAt: m ? m.actedAt.toISOString() : null,
      text: a.text,
    };
  });
  const pair = rows.filter((r) => r.status === 'TODO').slice(0, 2);
  const n = (s: PremiumStatus) => rows.filter((r) => r.status === s).length;
  return {
    rows,
    next2: pair.length ? { keys: pair.map((r) => r.articleKey), text: pair.map((r) => r.text).join('\n\n') } : null,
    counts: { todo: n('TODO'), posted: n('POSTED'), skipped: n('SKIPPED'), all: rows.length },
  };
}

export type PremiumMarkResult = { ok: true; status: PremiumStatus } | { ok: false; reason: 'not_found' };

/**
 * Marks ONE article Posted / Skipped, or undoes it (TODO deletes the mark). `not_found` when the key is not in the current 48-hour
 * list. Two people pressing at once: the last write wins, no error (a single-statement upsert on the unique `articleKey`).
 */
export async function markPremium(portal: string, key: string, status: PremiumStatus, userId: string | null, now: Date): Promise<PremiumMarkResult> {
  const hit = (await listArticles(portal, now)).find((a) => a.key === key);
  if (!hit) return { ok: false, reason: 'not_found' };
  if (status === 'TODO') {
    await prisma.whatsAppGroupPost.deleteMany({ where: { articleKey: key } });
    return { ok: true, status };
  }
  await prisma.whatsAppGroupPost.upsert({
    where: { articleKey: key },
    create: { articleKey: key, campaignId: hit.campaignId, status, actedByUserId: userId, actedAt: now },
    update: { campaignId: hit.campaignId, status, actedByUserId: userId, actedAt: now },
  });
  return { ok: true, status };
}
