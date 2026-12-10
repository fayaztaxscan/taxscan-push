import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { env } from '../../lib/env';
import { prisma } from '../../lib/prisma';
import { SOCIAL_IMAGE_ID, socialImageUrl } from '../social/picture';
import { istDay, istDayBounds, istTime } from './queue';
import { withWhatsAppDeviceUtm } from './utm';
import type { AdInput, AdView, AdWindow, DeviceAdView } from './deviceTypes';

/**
 * WhatsApp ads for the devices (brief 2026-12-10-whatsapp-devices, Stage A, Revision 1 R2). An ad is LIVE on a device when its stored status is
 * SCHEDULED, now is in [startsAt, endsAt), the device is a target (`allDevices` = every active device, also ones added later), now (IST) is inside
 * one of its time-of-day windows when it has any, and the device has not reached the ad's daily cap today (IST). When several are live on a
 * device they take turns: fewest posts today on that device first, then the one posted longest ago (never posted = oldest), then by id.
 * Ads are written and edited by seniors only (routes check). Stage A links: the destination URL as saved, tagged with the device UTMs when it is
 * a Taxscan host, else plain (Stage B replaces this with a tracked /go/ link).
 */

export type AdRow = Prisma.WhatsAppAdGetPayload<{ include: { devices: true } }>;

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_URL = 2000;

export function parseWindows(json: unknown): AdWindow[] {
  if (!Array.isArray(json)) return [];
  const out: AdWindow[] = [];
  for (const w of json) {
    const f = (w as { from?: unknown })?.from;
    const t = (w as { to?: unknown })?.to;
    if (typeof f === 'string' && typeof t === 'string' && HHMM.test(f) && HHMM.test(t)) out.push({ from: f, to: t });
  }
  return out;
}

/** No windows = all day. Otherwise now's IST "HH:MM" must be in some [from, to). */
export function inWindows(windows: AdWindow[], now: Date): boolean {
  if (windows.length === 0) return true;
  const t = istTime(now);
  return windows.some((w) => w.from <= t && t < w.to);
}

export function adTargetsDevice(ad: Pick<AdRow, 'allDevices' | 'devices'>, deviceId: string): boolean {
  return ad.allDevices || ad.devices.some((d) => d.deviceId === deviceId);
}

/** The short id used in `utm_content=ad-<id>`: the last 8 characters (a cuid's start is a timestamp, its end is the part that differs). */
export const adShortId = (id: string): string => id.slice(-8);

/** Is `ad` live on this device now? `postedToday` = this ad's posts on this device today (IST). */
export function isAdLive(ad: AdRow, deviceId: string, now: Date, postedToday: number): boolean {
  if (ad.status !== 'SCHEDULED') return false;
  if (!(ad.startsAt <= now && now < ad.endsAt)) return false;
  if (!adTargetsDevice(ad, deviceId)) return false;
  if (!inWindows(parseWindows(ad.windows), now)) return false;
  if (ad.dailyCap !== null && postedToday >= ad.dailyCap) return false;
  return true;
}

/** The rotation: least-posted-today first, then oldest last post (null = oldest), then id. Pure, so it is tested without a database. */
export function pickAd(live: AdRow[], countsToday: Map<string, number>, lastPostAt: Map<string, Date>): AdRow | null {
  if (live.length === 0) return null;
  return [...live].sort((a, b) => {
    const ca = countsToday.get(a.id) ?? 0;
    const cb = countsToday.get(b.id) ?? 0;
    if (ca !== cb) return ca - cb;
    const la = lastPostAt.get(a.id)?.getTime() ?? 0;
    const lb = lastPostAt.get(b.id)?.getTime() ?? 0;
    if (la !== lb) return la - lb;
    return a.id < b.id ? -1 : 1;
  })[0];
}

/** What the rotation says for one device right now: the ad to hand out (or null) and how many are live. */
export async function adForDevice(deviceId: string, now: Date): Promise<{ ad: AdRow | null; liveCount: number }> {
  const candidates = await prisma.whatsAppAd.findMany({
    where: { status: 'SCHEDULED', startsAt: { lte: now }, endsAt: { gt: now } },
    include: { devices: true },
  });
  const targeting = candidates.filter((a) => adTargetsDevice(a, deviceId));
  if (targeting.length === 0) return { ad: null, liveCount: 0 };
  const { start, end } = istDayBounds(istDay(now));
  const ids = targeting.map((a) => a.id);
  const [today, last] = await Promise.all([
    prisma.whatsAppAdPost.groupBy({ by: ['adId'], where: { deviceId, adId: { in: ids }, postedAt: { gte: start, lt: end } }, _count: { _all: true } }),
    prisma.whatsAppAdPost.groupBy({ by: ['adId'], where: { deviceId, adId: { in: ids } }, _max: { postedAt: true } }),
  ]);
  const countsToday = new Map(today.map((r) => [r.adId, r._count._all]));
  const lastPostAt = new Map(last.flatMap((r) => (r._max.postedAt ? [[r.adId, r._max.postedAt] as [string, Date]] : [])));
  const live = targeting.filter((a) => isAdLive(a, deviceId, now, countsToday.get(a.id) ?? 0));
  return { ad: pickAd(live, countsToday, lastPostAt), liveCount: live.length };
}

/** `<ad text>` + a blank line + the link (tagged for the device when it is a Taxscan host). No link = the text alone. */
export function adBlockText(ad: Pick<AdRow, 'id' | 'text' | 'url'>, slug: string): string {
  const link = adLinkFor(ad, slug);
  return link ? `${ad.text.trim()}\n\n${link}` : ad.text.trim();
}

const TAXSCAN_HOST = /(^|\.)taxscan\.in$/i;

/** The ad's destination for this device. A Taxscan host gets the device UTMs (`utm_content=ad-<short id>`); any other host is left exactly as saved. */
export function adLinkFor(ad: Pick<AdRow, 'id' | 'url'>, slug: string): string | null {
  if (!ad.url) return null;
  try {
    const u = new URL(ad.url);
    if (TAXSCAN_HOST.test(u.hostname)) return withWhatsAppDeviceUtm(ad.url, slug, `ad-${adShortId(ad.id)}`);
  } catch {
    return null;
  }
  return ad.url;
}

/** Picture URLs for a set of SocialImage ids (no bytes read). */
export async function imageUrlsOf(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (want.length === 0) return new Map();
  const rows = await prisma.socialImage.findMany({ where: { id: { in: want } }, select: { id: true, mime: true } });
  return new Map(rows.map((r) => [r.id, socialImageUrl(r, env.digest.assetBaseUrl)]));
}

export async function deviceAdView(ad: AdRow): Promise<DeviceAdView> {
  const urls = await imageUrlsOf([ad.imageId]);
  return { id: ad.id, title: ad.title, advertiser: ad.advertiser, imageUrl: ad.imageId ? (urls.get(ad.imageId) ?? null) : null };
}

// --- Validation -------------------------------------------------------------------------------------------------------------------------

/** null when `raw` is an acceptable ad destination (https only, no user:pass@, at most 2,000 characters), else the plain-words reason. */
export function urlProblem(raw: string): string | null {
  if (raw.length > MAX_URL) return `The link is longer than ${MAX_URL} characters.`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'The link is not a web address.';
  }
  if (u.protocol !== 'https:') return 'The link must start with https://.';
  if (u.username || u.password) return 'The link must not contain a user name or password.';
  return null;
}

const windowSchema = z
  .object({ from: z.string().regex(HHMM), to: z.string().regex(HHMM) })
  .strict()
  .refine((w) => w.from < w.to, { message: 'window_order' });

export const AdInputSchema = z
  .object({
    title: z.string().trim().min(1).max(100),
    advertiser: z.string().trim().min(1).max(100),
    text: z.string().trim().min(1).max(2000),
    url: z.string().trim().max(10_000).nullish(), // the real limit (and its sentence) is urlProblem()
    imageId: z.string().regex(SOCIAL_IMAGE_ID).nullish(),
    startsAt: z.string().datetime({ offset: true }),
    endsAt: z.string().datetime({ offset: true }),
    dailyCap: z.number().int().min(1).max(1000).nullish(),
    windows: z.array(windowSchema).max(6).optional(),
    allDevices: z.boolean().optional(),
    deviceIds: z.array(z.string().min(1)).max(50).optional(),
  })
  .strict();
export const AdPatchSchema = AdInputSchema.partial();

export type AdResult = { ok: true; ad: AdView } | { ok: false; status: 400 | 404 | 409; error: string; message: string };
const bad = (error: string, message: string, status: 400 | 404 | 409 = 400): AdResult => ({ ok: false, status, error, message });

type Merged = {
  title: string; advertiser: string; text: string; url: string | null; imageId: string | null; startsAt: Date; endsAt: Date;
  dailyCap: number | null; windows: AdWindow[]; allDevices: boolean; deviceIds: string[];
};

async function validate(m: Merged): Promise<{ ok: true } | { ok: false; res: AdResult }> {
  if (!(m.startsAt < m.endsAt)) return { ok: false, res: bad('invalid_dates', 'The start must be before the end.') };
  if (m.url) {
    const p = urlProblem(m.url);
    if (p) return { ok: false, res: bad('invalid_url', p) };
  }
  if (!m.allDevices && m.deviceIds.length === 0) return { ok: false, res: bad('no_devices', 'Choose the devices this ad is for (or all devices).') };
  if (m.deviceIds.length) {
    const found = await prisma.whatsAppDevice.count({ where: { id: { in: m.deviceIds }, active: true } });
    if (found !== new Set(m.deviceIds).size) return { ok: false, res: bad('unknown_device', 'One of the chosen devices does not exist or is switched off.') };
  }
  if (m.imageId && !(await prisma.socialImage.findUnique({ where: { id: m.imageId }, select: { id: true } }))) {
    return { ok: false, res: bad('unknown_picture', 'That picture is not stored. Upload it again.') };
  }
  return { ok: true };
}

export async function listAds(now: Date): Promise<AdView[]> {
  const ads = await prisma.whatsAppAd.findMany({ include: { devices: true }, orderBy: [{ startsAt: 'desc' }, { id: 'desc' }], take: 300 });
  return viewAds(ads, now);
}

async function viewAds(ads: AdRow[], now: Date): Promise<AdView[]> {
  if (ads.length === 0) return [];
  const { start, end } = istDayBounds(istDay(now));
  const ids = ads.map((a) => a.id);
  const [total, today, urls] = await Promise.all([
    prisma.whatsAppAdPost.groupBy({ by: ['adId'], where: { adId: { in: ids } }, _count: { _all: true } }),
    prisma.whatsAppAdPost.groupBy({ by: ['adId'], where: { adId: { in: ids }, postedAt: { gte: start, lt: end } }, _count: { _all: true } }),
    imageUrlsOf(ads.map((a) => a.imageId)),
  ]);
  const t = new Map(total.map((r) => [r.adId, r._count._all]));
  const d = new Map(today.map((r) => [r.adId, r._count._all]));
  return ads.map((a) => ({
    id: a.id,
    title: a.title,
    advertiser: a.advertiser,
    text: a.text,
    url: a.url,
    imageId: a.imageId,
    imageUrl: a.imageId ? (urls.get(a.imageId) ?? null) : null,
    startsAt: a.startsAt.toISOString(),
    endsAt: a.endsAt.toISOString(),
    dailyCap: a.dailyCap,
    windows: parseWindows(a.windows),
    allDevices: a.allDevices,
    deviceIds: a.devices.map((x) => x.deviceId),
    status: a.status,
    displayStatus: displayStatusOf(a, now),
    postsTotal: t.get(a.id) ?? 0,
    postsToday: d.get(a.id) ?? 0,
  }));
}

export function displayStatusOf(a: Pick<AdRow, 'status' | 'startsAt' | 'endsAt'>, now: Date): AdView['displayStatus'] {
  if (a.status !== 'SCHEDULED') return a.status;
  if (now >= a.endsAt) return 'ENDED';
  return now >= a.startsAt ? 'LIVE' : 'SCHEDULED';
}

/** Creates an ad as a DRAFT (a senior then schedules it). */
export async function createAd(input: AdInput, userId: string | null, now: Date): Promise<AdResult> {
  const m: Merged = {
    title: input.title, advertiser: input.advertiser, text: input.text, url: input.url?.trim() || null, imageId: input.imageId ?? null,
    startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), dailyCap: input.dailyCap ?? null, windows: input.windows ?? [],
    allDevices: input.allDevices ?? false, deviceIds: input.allDevices ? [] : [...new Set(input.deviceIds ?? [])],
  };
  const v = await validate(m);
  if (!v.ok) return v.res;
  const ad = await prisma.whatsAppAd.create({
    data: {
      title: m.title, advertiser: m.advertiser, text: m.text, url: m.url, imageId: m.imageId, startsAt: m.startsAt, endsAt: m.endsAt, dailyCap: m.dailyCap,
      windows: m.windows.length ? m.windows : undefined, allDevices: m.allDevices, status: 'DRAFT', createdByUserId: userId,
      devices: { create: m.deviceIds.map((deviceId) => ({ deviceId })) },
    },
    include: { devices: true },
  });
  return { ok: true, ad: (await viewAds([ad], now))[0] };
}

/** Edits the given fields of an ad (the rest are kept); validated as a whole. */
export async function updateAd(id: string, patch: Partial<AdInput>, now: Date): Promise<AdResult & { changed?: string[] }> {
  const cur = await prisma.whatsAppAd.findUnique({ where: { id }, include: { devices: true } });
  if (!cur) return bad('not_found', 'That ad does not exist.', 404);
  const allDevices = patch.allDevices ?? cur.allDevices;
  const m: Merged = {
    title: patch.title ?? cur.title,
    advertiser: patch.advertiser ?? cur.advertiser,
    text: patch.text ?? cur.text,
    url: patch.url === undefined ? cur.url : patch.url?.trim() || null,
    imageId: patch.imageId === undefined ? cur.imageId : patch.imageId,
    startsAt: patch.startsAt ? new Date(patch.startsAt) : cur.startsAt,
    endsAt: patch.endsAt ? new Date(patch.endsAt) : cur.endsAt,
    dailyCap: patch.dailyCap === undefined ? cur.dailyCap : patch.dailyCap,
    windows: patch.windows ?? parseWindows(cur.windows),
    allDevices,
    deviceIds: allDevices ? [] : patch.deviceIds ? [...new Set(patch.deviceIds)] : cur.devices.map((d) => d.deviceId),
  };
  const v = await validate(m);
  if (!v.ok) return v.res;
  const changed = Object.keys(patch);
  await prisma.$transaction(async (tx) => {
    await tx.whatsAppAd.update({
      where: { id },
      data: {
        title: m.title, advertiser: m.advertiser, text: m.text, url: m.url, imageId: m.imageId, startsAt: m.startsAt, endsAt: m.endsAt,
        dailyCap: m.dailyCap, windows: m.windows.length ? m.windows : Prisma.DbNull, allDevices: m.allDevices,
      },
    });
    if (patch.deviceIds !== undefined || patch.allDevices !== undefined) {
      await tx.whatsAppAdDevice.deleteMany({ where: { adId: id } });
      if (m.deviceIds.length) await tx.whatsAppAdDevice.createMany({ data: m.deviceIds.map((deviceId) => ({ adId: id, deviceId })) });
    }
  });
  const fresh = await prisma.whatsAppAd.findUniqueOrThrow({ where: { id }, include: { devices: true } });
  return { ok: true, ad: (await viewAds([fresh], now))[0], changed };
}

export type AdStatusInput = 'DRAFT' | 'SCHEDULED' | 'PAUSED' | 'ENDED';

/** Moves an ad between Draft / Scheduled / Paused / Ended. Scheduling one whose end has passed is refused. */
export async function setAdStatus(id: string, status: AdStatusInput, now: Date): Promise<AdResult & { from?: string }> {
  const cur = await prisma.whatsAppAd.findUnique({ where: { id }, include: { devices: true } });
  if (!cur) return bad('not_found', 'That ad does not exist.', 404);
  if (status === 'SCHEDULED' && cur.endsAt <= now) return bad('ad_in_past', 'This ad’s end time has passed. Change its dates first.', 409);
  const ad = await prisma.whatsAppAd.update({ where: { id }, data: { status }, include: { devices: true } });
  return { ok: true, ad: (await viewAds([ad], now))[0], from: cur.status };
}

/** Does `deviceId` (an active device) carry this ad? Used to accept an ad post for a bundle even when the ad stopped being live meanwhile. */
export async function adBelongsToDevice(adId: string, deviceId: string): Promise<boolean> {
  const ad = await prisma.whatsAppAd.findUnique({ where: { id: adId }, include: { devices: true } });
  return !!ad && ad.status !== 'DRAFT' && adTargetsDevice(ad, deviceId);
}
