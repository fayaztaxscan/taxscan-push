import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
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

const isUnique = (e: unknown, target: string): boolean => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && JSON.stringify(e.meta?.target ?? '').includes(target);

/**
 * The link code of this promo push on this list, created the first time it is asked for. Idempotent and race-safe: two pages built at once for the same
 * pair end up with ONE code (the loser of the unique (campaign, list) insert reads the winner's row); a code collision (never in practice) is retried.
 */
export async function ensureAdLink(campaignId: string, listKey: string): Promise<string> {
  const key = { campaignId_listKey: { campaignId, listKey } };
  const have = await prisma.whatsAppAdLink.findUnique({ where: key, select: { code: true } });
  if (have) return have.code;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return (await prisma.whatsAppAdLink.create({ data: { campaignId, listKey, code: newGoCode() }, select: { code: true } })).code;
    } catch (e) {
      if (isUnique(e, 'code')) continue; // a code collision: draw another
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const won = await prisma.whatsAppAdLink.findUnique({ where: key, select: { code: true } });
        if (won) return won.code; // someone else created this pair first
      }
      throw e;
    }
  }
  throw new Error('could not draw a free link code');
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
