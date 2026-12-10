import { randomInt } from 'node:crypto';
import { env } from '../../lib/env';
import { prisma } from '../../lib/prisma';
import { istDay } from './queue';

/**
 * Tracked ad links (brief 2026-12-10-whatsapp-ads-stage-b; parent brief R4; re-keyed by Follow-up 4). An ad is a scheduled Compose PROMO push (a course, product or
 * page push); on every WhatsApp list that carries it, its link is `https://push.taxscan.in/go/<code>`: one stable code per PUSH + LIST (a device, or the Premium
 * Group), created lazily the first time that list's page is built (`ensureAdLink`), never changed after (the link sits in WhatsApp groups for good).
 * `GET /go/:code` (routes/go.ts) counts a click in a DAILY counter (`recordClick`: push, list, IST day, a number) and redirects to the push's URL.
 *
 * WHAT IS STORED ABOUT A CLICK: nothing about the reader. The row is (campaignId, listKey, day, clicks): no IP address, no user agent, no referrer, no time of day.
 * Nothing here logs a request either.
 */

/** A code is 10 random characters from [A-Za-z0-9] (~60 bits); the route accepts 8–16 so the length can grow without breaking old links. */
export const GO_CODE_LENGTH = 10;
export const GO_CODE_RE = /^[A-Za-z0-9]{8,16}$/;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function newGoCode(length: number = GO_CODE_LENGTH): string {
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return out;
}

/** The public origin of the link: APP_BASE_URL (the admin's own origin), else the same default the digest's image links use (https://push.taxscan.in). */
export const goOrigin = (): string => env.appBaseUrl || env.digest.assetBaseUrl;
export const goUrl = (code: string): string => `${goOrigin()}/go/${code}`;

/** A (push, list) pair, and the map key of one in the result of `ensureAdLinks`. */
export type AdLinkPair = { campaignId: string; listKey: string };
export const adLinkKey = (p: AdLinkPair): string => `${p.campaignId}|${p.listKey}`;

/** Rounds of "create the missing ones, read the winners back" before giving up (a code collision is the only reason for a second round). */
const ENSURE_ROUNDS = 3;

/**
 * The link codes of many (push, list) pairs at once, created for the ones that have none yet — what every list page does on its way to building its posts
 * (brief 2026-12-10-whatsapp-lists-speed: one at a time, a page with N new promos was ~2N sequential queries on a cold database).
 *
 * THREE queries however many pairs there are: ONE `findMany` for the links that exist, ONE `createMany({ skipDuplicates })` for the missing ones (fresh random
 * codes), ONE `findMany` to read back what is there now. Race-safe: the (campaign, list) primary key decides, `ON CONFLICT DO NOTHING` leaves a concurrent
 * creator's row alone, and the read-back returns THAT row, so two pages built at once end with ONE code per pair. A pair whose fresh code collided with another
 * pair's code (never in practice) is simply still missing after the read-back and is tried again with a new code — those pairs only, at most `ENSURE_ROUNDS` times.
 * An existing pair keeps its code: the link sits in WhatsApp groups for good.
 *
 * Result: `adLinkKey(pair)` → code, for every pair asked for.
 */
export async function ensureAdLinks(pairs: AdLinkPair[], check?: () => void): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const want = new Map(pairs.map((p) => [adLinkKey(p), { campaignId: p.campaignId, listKey: p.listKey }]));
  if (want.size === 0) return out;
  const readBack = async (missing: AdLinkPair[]): Promise<void> => {
    const rows = await prisma.whatsAppAdLink.findMany({
      where: { campaignId: { in: [...new Set(missing.map((p) => p.campaignId))] }, listKey: { in: [...new Set(missing.map((p) => p.listKey))] } },
      select: { campaignId: true, listKey: true, code: true },
    });
    for (const r of rows) if (want.has(adLinkKey(r))) out.set(adLinkKey(r), r.code);
  };
  await readBack([...want.values()]);
  for (let round = 0; round < ENSURE_ROUNDS; round++) {
    const missing = [...want.values()].filter((p) => !out.has(adLinkKey(p)));
    if (missing.length === 0) return out;
    check?.(); // a list that has already run out of time stops here instead of writing more
    await prisma.whatsAppAdLink.createMany({ data: missing.map((p) => ({ campaignId: p.campaignId, listKey: p.listKey, code: newGoCode() })), skipDuplicates: true });
    await readBack(missing);
  }
  if ([...want.values()].some((p) => !out.has(adLinkKey(p)))) throw new Error('could not draw a free link code');
  return out;
}

/** The link code of ONE promo push on ONE list, created the first time it is asked for (the batch above, for a single pair). */
export async function ensureAdLink(campaignId: string, listKey: string): Promise<string> {
  const code = (await ensureAdLinks([{ campaignId, listKey }])).get(adLinkKey({ campaignId, listKey }));
  if (!code) throw new Error('could not draw a free link code');
  return code;
}

/** What `/go/:code` needs: the push and the list it was made for. null = unknown code. */
export async function resolveGoCode(code: string): Promise<{ campaignId: string; listKey: string; title: string; url: string } | null> {
  const link = await prisma.whatsAppAdLink.findUnique({ where: { code }, select: { campaignId: true, listKey: true, campaign: { select: { title: true, url: true } } } });
  if (!link) return null;
  return { campaignId: link.campaignId, listKey: link.listKey, title: link.campaign.title, url: link.campaign.url };
}

/** One click: +1 on today's (IST) counter of this push on this list. One atomic statement, so two clicks at once are two. */
export async function recordClick(campaignId: string, listKey: string, now: Date): Promise<void> {
  const day = istDay(now);
  await prisma.$executeRaw`
    INSERT INTO "WhatsAppAdClick" ("campaignId", "listKey", "day", "clicks") VALUES (${campaignId}, ${listKey}, ${day}::date, 1)
    ON CONFLICT ("campaignId", "listKey", "day") DO UPDATE SET "clicks" = "WhatsAppAdClick"."clicks" + 1`;
}

/**
 * Link-preview fetchers and crawlers are redirected but never counted: WhatsApp's own preview fetch (`WhatsApp/`), Facebook's, Telegram's, X's,
 * LinkedIn's, Slack's, Google's, Bing's, and anything calling itself a bot / crawler / spider / preview. A request with NO user agent is not a browser
 * either (every browser and WhatsApp's in-app browser sends one), so it is not counted.
 */
const CRAWLER_RE = /WhatsApp\/|facebookexternalhit|Facebot|TelegramBot|Twitterbot|LinkedInBot|Slackbot|Googlebot|bingbot|bot|crawler|spider|preview/i;
export function isCrawlerAgent(userAgent: string | undefined | null): boolean {
  if (typeof userAgent !== 'string' || userAgent.trim() === '') return true;
  return CRAWLER_RE.test(userAgent);
}
