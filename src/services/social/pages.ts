import { env } from '../../lib/env';
import { portalPages } from '../linkedin/pages';
import { portalPages as facebookPortalPages, pageConfig as facebookPageConfig } from '../facebook/pages';
import { PORTAL_TO_PAGE as TELEGRAM_PORTAL_TO_PAGE, telegramConfig } from '../telegram/pages';
import { prisma } from '../../lib/prisma';
import { getPause, type SocialChannel } from './pause';

/**
 * The social destinations a Compose send can untick for ONE push (brief 2026-11-09-compose-skip-pages). ONE list, built from what is
 * ACTIVE at the moment it is asked for and never hard-coded anywhere else (the Compose screen only renders what
 * `GET /api/social/pages` returns), so a page switched on later (a Facebook Academy / Shopscan page, say) joins the list with no change
 * to Compose:
 *
 *   linkedin:<page>   every page of `portalPages()` (Taxscan, Academy, Shopscan; the last two only while their variables are valid),
 *                     only while LINKEDIN_POSTING_ENABLED is on;
 *   facebook:<page>   every page of Facebook's `portalPages()` (Taxscan, Shopscan, Academy; the last two only while their variables are valid)
 *                     with a valid id and token, only while FACEBOOK_POSTING_ENABLED is on;
 *   telegram:<page>   the Telegram channel, only while it is switched on AND all four variables are valid (brief 2026-11-09-telegram-channel);
 *   whatsapp          the WhatsApp channel queue, only while WHATSAPP_QUEUE_ENABLED is on;
 *   whatsapp_premium  the WhatsApp Premium Group list, only while WHATSAPP_PREMIUM_ENABLED is on;
 *   whatsapp_device:<slug>  one tick per ACTIVE WhatsApp device, only while WHATSAPP_DEVICES_ENABLED is on (brief 2026-12-10-whatsapp-ads-stage-b,
 *                     Follow-up 4: ads are scheduled Compose pushes, and these ticks decide which phones' lists carry them). Read from the database,
 *                     so they come from `whatsappListPages()` (async), not from `activeSocialPages()`.
 *
 * `Campaign.socialSkip` stores the keys the sender unticked. Each worker (LinkedIn, Facebook) and the WhatsApp queue read it and treat a
 * campaign that names their key as deliberately skipped: no call, a SKIPPED row, reason `compose_skip`. Nothing else ever sets it: the
 * pacer, Push now, Breaking and the morning backfill all leave it empty and post everywhere.
 */

/** The reason a worker writes on the SKIPPED row of a push the sender unticked (and the screens' `skipReason`). */
export const COMPOSE_SKIP = 'compose_skip';
export const WHATSAPP_SKIP_KEY = 'whatsapp';
export const WHATSAPP_PREMIUM_SKIP_KEY = 'whatsapp_premium';
export const WHATSAPP_DEVICE_SKIP_PREFIX = 'whatsapp_device:';
export const whatsappDeviceSkipKey = (slug: string): string => `${WHATSAPP_DEVICE_SKIP_PREFIX}${slug}`;
export const linkedinSkipKey = (page: string): string => `linkedin:${page}`;
export const facebookSkipKey = (page: string): string => `facebook:${page}`;
export const telegramSkipKey = (page: string): string => `telegram:${page}`;

export type SocialPage = { key: string; label: string };
/** A Post-to entry with its pause state (brief 2026-11-09-social-page-alerts-pause): `paused` is present (true) only on a paused page. */
export type SocialPageState = SocialPage & { paused?: true };

const capitalised = (k: string): string => k.charAt(0).toUpperCase() + k.slice(1);

/** The active destinations, in display order: LinkedIn pages (Taxscan first), Facebook pages, Telegram, WhatsApp. Read at call time. */
export function activeSocialPages(): SocialPage[] {
  const out: SocialPage[] = [];
  if (env.linkedin.enabled) {
    const pages = [...new Set(Object.values(portalPages()).flat())];
    for (const p of pages) out.push({ key: linkedinSkipKey(p), label: `LinkedIn · ${capitalised(p)}` });
  }
  if (env.facebook.enabled) {
    for (const p of new Set(Object.values(facebookPortalPages()).flat())) if (facebookPageConfig(p)) out.push({ key: facebookSkipKey(p), label: `Facebook · ${capitalised(p)}` });
  }
  for (const p of new Set(Object.values(TELEGRAM_PORTAL_TO_PAGE))) if (telegramConfig(p)) out.push({ key: telegramSkipKey(p), label: `Telegram · ${capitalised(p)}` });
  if (env.whatsapp.queueEnabled) out.push({ key: WHATSAPP_SKIP_KEY, label: 'WhatsApp channel' });
  return out;
}

/** The keys in `keys` that are not an active destination right now (empty = all fine). Each name once, in the order given. */
export function unknownSocialKeys(keys: readonly string[], pages: readonly SocialPage[] = activeSocialPages()): string[] {
  const known = new Set(pages.map((p) => p.key));
  return [...new Set(keys)].filter((k) => !known.has(k));
}

/** The WhatsApp lists Compose can untick: Premium Group, then one entry per ACTIVE device (by name). Async: the devices are database rows. */
export async function whatsappListPages(): Promise<SocialPage[]> {
  const out: SocialPage[] = [];
  if (env.whatsapp.premiumEnabled) out.push({ key: WHATSAPP_PREMIUM_SKIP_KEY, label: 'WhatsApp Premium Group' });
  if (env.whatsapp.devicesEnabled) {
    const devices = await prisma.whatsAppDevice.findMany({ where: { active: true }, select: { name: true, slug: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    for (const d of devices) out.push({ key: whatsappDeviceSkipKey(d.slug), label: `WhatsApp · ${d.name}` }); // "WhatsApp · ABD" reads as WhatsApp next to LinkedIn and Facebook (planner, 10 Dec); device screens and reports keep the bare name
  }
  return out;
}

/**
 * `unknownSocialKeys` plus the WhatsApp lists: `whatsapp_premium` while Premium is on, `whatsapp_device:<slug>` for any EXISTING device slug while Devices is
 * on (a deactivated device is accepted, with no effect). Same order as given, each name once. Async because the devices are database rows.
 */
export async function unknownSocialKeysWithWhatsApp(keys: readonly string[]): Promise<string[]> {
  const bad = new Set(unknownSocialKeys(keys));
  const deviceKeys = [...bad].filter((k) => k.startsWith(WHATSAPP_DEVICE_SKIP_PREFIX));
  for (const k of [...bad]) if (k === WHATSAPP_PREMIUM_SKIP_KEY && env.whatsapp.premiumEnabled) bad.delete(k);
  if (deviceKeys.length && env.whatsapp.devicesEnabled) {
    const slugs = deviceKeys.map((k) => k.slice(WHATSAPP_DEVICE_SKIP_PREFIX.length));
    const have = new Set((await prisma.whatsAppDevice.findMany({ where: { slug: { in: slugs } }, select: { slug: true } })).map((d) => d.slug));
    for (const k of deviceKeys) if (have.has(k.slice(WHATSAPP_DEVICE_SKIP_PREFIX.length))) bad.delete(k);
  }
  return [...bad];
}

/** True when the campaign's sender unticked `key` on Compose. A campaign that never had the choice (an RSS capture, a clone) is never skipped. */
export const isComposeSkipped = (c: { socialSkip?: readonly string[] | null }, key: string): boolean => !!c.socialSkip && c.socialSkip.includes(key);

/**
 * The same list with each PAUSED page marked (brief 2026-11-09-social-page-alerts-pause). An ADMIN's Pause is read from `DigestSetting`
 * (`social:pause:<channel>:<page>`), so this is async and only the Compose list endpoint uses it. A paused page stays a KNOWN page: a send
 * that names its key in `socialSkip` is accepted (`unknownSocialKeys` is unchanged), and the result is the same either way: nothing is
 * posted there. WhatsApp is posted by hand and cannot be paused.
 */
export async function activeSocialPagesWithPause(): Promise<SocialPageState[]> {
  const pages = activeSocialPages();
  const out: SocialPageState[] = [];
  for (const p of pages) {
    const m = /^(linkedin|facebook|telegram):(.+)$/.exec(p.key);
    const paused = m ? (await getPause(m[1] as SocialChannel, m[2])) !== null : false;
    out.push(paused ? { ...p, paused: true } : p);
  }
  out.push(...(await whatsappListPages())); // after "WhatsApp channel"; posted by hand like it, so never paused
  return out;
}
