import { isAllowedPushUrl } from '../../lib/urlAllowlist';
import { prisma } from '../../lib/prisma';
import { articleKey } from '../reports';
import { isPublicArticleCampaign } from '../social/publicCampaign';
import { articleContentOf, cleanHeadline } from './postText';
import { WHATSAPP_PREMIUM_SKIP_KEY } from '../social/pages';
import { PUSH_KEY_PREFIX } from '../social/allPushes';
import { PREMIUM_ARTICLES_PER_AD, buildPromoCard, promoImageUrls, promoTexts, type PromoRowLite } from './promos';
import { isPromoKind, listPushRows, skippedOn } from './pushRows';
import { istDay, istDayBounds, istTime, type QueueOpts } from './queue';
import { lastAgainPostedOf, openAgainOf } from './promoAgain';
import type { PromoCard } from './deviceTypes';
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
 *
 * ADS (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 4): a PROMO is a pushed course / product / page (what the team calls an ad). The list ADDS the
 * promos pushed in the window, unless the sender unticked "WhatsApp Premium Group" on Compose (`socialSkip` names `whatsapp_premium`): a row marked "Ad" with
 * the push's title + this list's tracked /go/ link, NEVER in "Copy next 2" (articles only) and offered on the ad card. Their marks are the same
 * `WhatsAppGroupPost` marks (the key is the push key `push:<id>:<ms>`, never an article's).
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
  /** The ready post, built here and never in the client: `*headline*`, a blank line, the tagged link (a promo's: the tracked /go/ link). */
  text: string;
  /** true = a PROMO (a pushed course / product / page): marked "Ad", never in Copy next 2, offered on the ad card. */
  ad: boolean;
  kind?: 'course' | 'product' | 'page';
};

export type PremiumResult = {
  rows: PremiumRow[];
  /** The two NEWEST To do articles (one when only one is left, null when none), their posts joined by one blank line. */
  next2: { keys: string[]; text: string } | null;
  counts: { todo: number; posted: number; skipped: number; all: number };
  /** The ad card: the newest promo not yet marked, "Ad due now" after 2 articles. */
  adCard: PromoCard;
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

type Article = { key: string; campaignId: string; capturedAt: Date; headline: string; category: string | null; text: string; ad?: boolean; kind?: 'course' | 'product' | 'page' };

/** The current list, newest first (no marks yet). One findMany over the window, grouped by `articleKey()`. */
async function listArticles(portal: string, now: Date): Promise<Article[]> {
  const since = new Date(now.getTime() - PREMIUM_WINDOW_HOURS * HOUR_MS);
  const captured = await prisma.campaign.findMany({
    // a cancelled push, or one not sent for a dead page, is not listed (an article's own capture row still is)
    where: { portal, createdAt: { gte: since }, url: { startsWith: 'http' }, status: { not: 'CANCELLED' }, notSentReason: null },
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

/** The promos pushed in the window that were not unticked for Premium on Compose, newest first, each with its tracked-link post. */
async function listPromoArticles(portal: string, now: Date, opts: QueueOpts): Promise<Article[]> {
  const out: Article[] = [];
  const promos = (await listPushRows(portal, now, opts)).filter((r) => isPromoKind(r.kind) && !skippedOn(r, WHATSAPP_PREMIUM_SKIP_KEY));
  opts.deadline?.check();
  // every missing tracked link is made in ONE batch, not one round trip per promo (brief 2026-12-10-whatsapp-lists-speed)
  const texts = await promoTexts(promos.map((r) => ({ id: r.campaignId, title: r.headline, url: r.url })), { kind: 'premium' }, opts.deadline?.check);
  for (const r of promos) {
    const text = texts.get(r.campaignId);
    if (!text) continue;
    out.push({ key: r.key, campaignId: r.campaignId, capturedAt: r.pushedAt, headline: r.headline, category: null, text, ad: true, kind: r.kind as 'course' | 'product' | 'page' });
  }
  return out;
}

/** The articles + the promos, newest first. */
async function listAll(portal: string, now: Date, opts: QueueOpts): Promise<Article[]> {
  const [articles, promos] = await Promise.all([listArticles(portal, now), listPromoArticles(portal, now, opts)]);
  return [...articles, ...promos].sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime() || (a.campaignId < b.campaignId ? 1 : -1));
}

/** Articles marked posted since the last ad mark today (IST); with no ad mark today, all of today's. Promo marks are the push-keyed ones. */
async function articlesSinceAd(now: Date): Promise<number> {
  const { start, end } = istDayBounds(istDay(now));
  const [marks, againMarks] = await Promise.all([
    prisma.whatsAppGroupPost.findMany({ where: { status: 'POSTED', actedAt: { gte: start, lt: end } }, select: { articleKey: true, actedAt: true } }),
    // a "Schedule again" of a promo, marked by the Premium Group, is an ad mark too (Follow-up 5)
    prisma.whatsAppPremiumTarget.findMany({ where: { status: 'POSTED', actedAt: { gte: start, lt: end } }, select: { actedAt: true } }),
  ]);
  const lastAd = Math.max(
    marks.filter((m) => m.articleKey.startsWith(PUSH_KEY_PREFIX)).reduce((t, m) => Math.max(t, m.actedAt.getTime()), 0),
    againMarks.reduce((t, m) => Math.max(t, m.actedAt ? m.actedAt.getTime() : 0), 0),
  );
  return marks.filter((m) => !m.articleKey.startsWith(PUSH_KEY_PREFIX) && m.actedAt.getTime() > lastAd).length;
}

export async function getPremiumList(portal: string, now: Date, opts: QueueOpts = {}): Promise<PremiumResult> {
  const articles = await listAll(portal, now, opts);
  opts.deadline?.check();
  // The follow-up reads do not depend on each other, so they go out together (brief 2026-12-10-whatsapp-lists-speed): the marks of the listed articles, the
  // open "again" request (and its picture), today's article count, the last repeat posted, and the pictures of the listed promos.
  const premiumRef = { kind: 'premium' } as const;
  const promoIds = articles.filter((a) => a.ad).map((a) => a.campaignId);
  const [marks, againPair, sinceAd, lastAgain, promoImages] = await Promise.all([
    articles.length
      ? prisma.whatsAppGroupPost.findMany({
          where: { articleKey: { in: articles.map((a) => a.key) } },
          include: { actedBy: { select: { id: true, email: true } } },
        })
      : Promise.resolve([]),
    openAgainOf(premiumRef, now, opts.deadline?.check).then(async (g) => ({ again: g, images: g ? await promoImageUrls([g.campaignId]) : new Map<string, string>() })),
    articlesSinceAd(now),
    lastAgainPostedOf(premiumRef, now, opts.deadline?.check),
    promoImageUrls(promoIds),
  ]);
  const { again } = againPair;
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
      ad: !!a.ad,
      ...(a.kind ? { kind: a.kind } : {}),
    };
  });
  const pair = rows.filter((r) => r.status === 'TODO' && !r.ad).slice(0, 2); // articles only: an ad is posted on its own, from the ad card
  const n = (s: PremiumStatus) => rows.filter((r) => r.status === s).length;
  const promos: PromoRowLite[] = rows
    .filter((r) => r.ad)
    .map((r) => ({ key: r.articleKey, campaignId: r.campaignId, headline: r.headline, kind: r.kind!, pushedAt: r.capturedAt, pushedTime: r.capturedTime, status: r.status, text: r.text, actedAt: r.actedAt }));
  return {
    rows,
    next2: pair.length ? { keys: pair.map((r) => r.articleKey), text: pair.map((r) => r.text).join('\n\n') } : null,
    counts: { todo: n('TODO'), posted: n('POSTED'), skipped: n('SKIPPED'), all: rows.length },
    adCard: buildPromoCard({
      promos,
      images: new Map([...promoImages, ...againPair.images]),
      articlesPerAd: PREMIUM_ARTICLES_PER_AD,
      articlesSinceAd: sinceAd,
      again,
      lastAgain,
    }),
  };
}

export type PremiumMarkResult = { ok: true; status: PremiumStatus } | { ok: false; reason: 'not_found' };

/**
 * Marks ONE article Posted / Skipped, or undoes it (TODO deletes the mark). `not_found` when the key is not in the current 48-hour
 * list. Two people pressing at once: the last write wins, no error (a single-statement upsert on the unique `articleKey`).
 */
export async function markPremium(portal: string, key: string, status: PremiumStatus, userId: string | null, now: Date, opts: QueueOpts = {}): Promise<PremiumMarkResult> {
  const hit = (await listAll(portal, now, opts)).find((a) => a.key === key);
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
