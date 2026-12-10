import { env } from '../../lib/env';
import { prisma } from '../../lib/prisma';
import { isAllowedPushUrl } from '../../lib/urlAllowlist';
import { pageLinkOf, pageUtmContent, storeLinkOf, storeUtmContent } from '../social/allPushes';
import { socialImageUrl } from '../social/picture';
import { WHATSAPP_PREMIUM_SKIP_KEY, whatsappDeviceSkipKey } from '../social/pages';
import { adLinkKey, ensureAdLinks, goUrl } from './adLinks';
import { articleContentOf, cleanHeadline } from './postText';
import type { PromoCard } from './deviceTypes';
import { withWhatsAppDeviceUtm, withWhatsAppPremiumUtm } from './utm';

/**
 * ADS = SCHEDULED COMPOSE PUSHES (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 4). A PROMO is a push that is not a taxscan.in article (an academy course, a
 * shop product, or another allowed page: /subscription, /trackers…). The team already schedules them in Compose; the Compose "Post to" ticks decide which
 * WhatsApp lists carry one (`whatsapp_premium`, `whatsapp_device:<slug>`; unticked = in `Campaign.socialSkip`). On a list it is shown marked "Ad", never picked
 * by "Copy next 2" (articles only) and offered on the AD CARD. Its post is the push's own post with that list's UTMs, the link replaced by the tracked
 * `/go/<code>` link (one code per push + list).
 *
 * A LIST is a device (`device:<id>`) or the Premium Group (`premium`).
 */
export type ListRef = { kind: 'device'; id: string; slug: string } | { kind: 'premium' };

export const PREMIUM_LIST_KEY = 'premium';
/** The Premium Group's rhythm: an ad after every 2 articles (a device's is its own `articlesPerAd`). */
export const PREMIUM_ARTICLES_PER_AD = 2;

export const listKeyOf = (ref: ListRef): string => (ref.kind === 'premium' ? PREMIUM_LIST_KEY : `device:${ref.id}`);
export const skipKeyOf = (ref: ListRef): string => (ref.kind === 'premium' ? WHATSAPP_PREMIUM_SKIP_KEY : whatsappDeviceSkipKey(ref.slug));
/** `device:<id>` / `premium` → the id (null for premium or a malformed key). */
export const deviceIdOfListKey = (listKey: string): string | null => (listKey.startsWith('device:') && listKey.length > 7 ? listKey.slice(7) : null);

/** A list key back to its list: `premium`, or `device:<id>` for a device that exists (switched off or not: a link in a group lives on). null = unknown. */
export async function listRefOfKey(listKey: string): Promise<ListRef | null> {
  if (listKey === PREMIUM_LIST_KEY) return { kind: 'premium' };
  const id = deviceIdOfListKey(listKey);
  if (!id) return null;
  const d = await prisma.whatsAppDevice.findUnique({ where: { id }, select: { id: true, slug: true } });
  return d ? { kind: 'device', id: d.id, slug: d.slug } : null;
}

/**
 * Where the tracked link sends the reader: the push's URL with THIS list's UTMs SET (`taxscan-whatsapp / whatsapp / whatsapp-<slug> | whatsapp-premium /
 * <content>`), the same link a plain post of it would carry. null when the URL is not postable (not an article, course, product or allowed page, or off
 * `ALLOWED_PUSH_HOSTS` after tagging).
 */
export function promoDestination(url: string, ref: ListRef): string | null {
  const raw = url.trim();
  let content = articleContentOf({ url: raw });
  if (content === null) {
    const store = storeLinkOf(raw);
    const other = store ? null : pageLinkOf(raw);
    if (!store && !other) return null;
    if (!isAllowedPushUrl(raw)) return null;
    content = store ? storeUtmContent(store) : pageUtmContent(other!);
  }
  let link: string;
  try {
    link = ref.kind === 'premium' ? withWhatsAppPremiumUtm(raw, content) : withWhatsAppDeviceUtm(raw, ref.slug, content);
  } catch {
    return null;
  }
  return isAllowedPushUrl(link) ? link : null;
}

/** `*<headline>*` + a blank line + the tracked link. null when the headline is empty once WhatsApp's formatting characters are removed. */
export function promoPostText(title: string, goLink: string): string | null {
  const headline = cleanHeadline(title);
  return headline ? `*${headline}*\n\n${goLink}` : null;
}

/** The push a promo post is built from. */
export type PromoSource = { id: string; title: string; url: string };

/** Can this promo be posted on this list at all? (A postable URL and a headline that is not empty once WhatsApp's formatting characters are removed.) */
export const isPostablePromo = (c: PromoSource, ref: ListRef): boolean => promoDestination(c.url, ref) !== null && cleanHeadline(c.title) !== '';

/**
 * The posts of MANY promos on ONE list: title + this list's tracked link, with every missing link made in ONE batch (`ensureAdLinks`: three queries however
 * many promos; brief 2026-12-10-whatsapp-lists-speed). Keyed by the push's id; null = not postable. Nothing is looked up per row.
 */
export async function promoTexts(items: PromoSource[], ref: ListRef, check?: () => void): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const listKey = listKeyOf(ref);
  const postable = items.filter((c) => isPostablePromo(c, ref));
  for (const c of items) out.set(c.id, null);
  const codes = await ensureAdLinks(postable.map((c) => ({ campaignId: c.id, listKey })), check);
  for (const c of postable) out.set(c.id, promoPostText(c.title, goUrl(codes.get(adLinkKey({ campaignId: c.id, listKey }))!)));
  return out;
}

/** The post of ONE promo on a list: its title + this list's tracked link (made now if it does not exist yet). null when the push is not postable. */
export async function promoText(c: PromoSource, ref: ListRef, check?: () => void): Promise<string | null> {
  return (await promoTexts([c], ref, check)).get(c.id) ?? null;
}

/** Picture URLs for the campaigns that carry one (`Campaign.socialImageId`), keyed by campaign id. No bytes read. */
export async function promoImageUrls(campaignIds: string[]): Promise<Map<string, string>> {
  if (campaignIds.length === 0) return new Map();
  const camps = await prisma.campaign.findMany({ where: { id: { in: campaignIds }, socialImageId: { not: null } }, select: { id: true, socialImageId: true } });
  const ids = [...new Set(camps.map((c) => c.socialImageId!))];
  if (ids.length === 0) return new Map();
  const images = await prisma.socialImage.findMany({ where: { id: { in: ids } }, select: { id: true, mime: true } });
  const urlOf = new Map(images.map((i) => [i.id, socialImageUrl(i, env.digest.assetBaseUrl)]));
  return new Map(camps.flatMap((c) => (urlOf.has(c.socialImageId!) ? [[c.id, urlOf.get(c.socialImageId!)!] as [string, string]] : [])));
}

/** A promo as one list shows it (a row with `ad: true`): what the ad card needs. Newest first. */
export type PromoRowLite = { key: string; campaignId: string; headline: string; kind: 'course' | 'product' | 'page'; pushedAt: string; pushedTime: string; status: 'TODO' | 'POSTED' | 'SKIPPED'; text: string; /** when this list marked it (POSTED rows) */ actedAt: string | null };

/** A senior's open "Schedule again" (WhatsApp lists only) for this list: offered before any other promo. */
export type AgainLite = { targetId: string; campaignId: string; headline: string; kind: 'course' | 'product' | 'page'; askedBy: string | null; note: string | null; postFrom: string; postFromTime: string; text: string };

/**
 * The ad card of one list: an open "again" request first ("Again: <title> — asked by <name>"), else the NEWEST promo on it not yet marked on it; none left = the
 * plain-words message and, when one was posted, the latest one again for a re-copy. `articlesSinceAd` = articles marked on this list since its last promo mark
 * today; the card is due once it reaches `articlesPerAd`.
 */
export function buildPromoCard(o: { promos: PromoRowLite[]; images: Map<string, string>; articlesPerAd: number; articlesSinceAd: number; again?: AgainLite | null; lastAgain?: PromoRowLite | null }): PromoCard {
  const afterMore = Math.max(0, o.articlesPerAd - o.articlesSinceAd);
  const toPost = o.promos.find((p) => p.status === 'TODO') ?? null;
  const asCard = (p: PromoRowLite) => ({
    key: p.key, campaignId: p.campaignId, title: p.headline, kind: p.kind, pushedAt: p.pushedAt, pushedTime: p.pushedTime, imageUrl: o.images.get(p.campaignId) ?? null, again: null,
  });
  if (o.again) {
    const g = o.again;
    return {
      promo: {
        key: `again:${g.targetId}`, campaignId: g.campaignId, title: g.headline, kind: g.kind, pushedAt: g.postFrom, pushedTime: g.postFromTime, imageUrl: o.images.get(g.campaignId) ?? null,
        again: { targetId: g.targetId, askedBy: g.askedBy, note: g.note },
      },
      text: g.text, lastPosted: null, articlesSinceAd: o.articlesSinceAd, due: afterMore === 0, afterMore, message: null,
    };
  }
  if (toPost) {
    return { promo: asCard(toPost), text: toPost.text, lastPosted: null, articlesSinceAd: o.articlesSinceAd, due: afterMore === 0, afterMore, message: null };
  }
  // "the last ad" for a re-copy = the one this list marked MOST RECENTLY (an ordinary promo or a repeat), not the one pushed most recently
  const posted = [...o.promos.filter((p) => p.status === 'POSTED'), ...(o.lastAgain ? [o.lastAgain] : [])];
  const last = posted.reduce<PromoRowLite | null>((best, p) => (!best || (p.actedAt ?? '') > (best.actedAt ?? '') ? p : best), null);
  return {
    promo: null,
    text: null,
    lastPosted: last ? { ...asCard(last), text: last.text } : null,
    articlesSinceAd: o.articlesSinceAd,
    due: false,
    afterMore,
    message: last ? 'No new ad from Compose — the last one is already posted.' : 'No ad from Compose in the last 48 hours. Schedule one in Compose (Post to).',
  };
}
