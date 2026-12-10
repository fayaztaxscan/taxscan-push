import { Prisma } from '@prisma/client';
import { env } from '../../lib/env';
import { isAllowedPushUrl } from '../../lib/urlAllowlist';
import { prisma } from '../../lib/prisma';
import { pageLinkOf, pageUtmContent, storeLinkOf, storeUtmContent } from '../social/allPushes';
import { whatsappDeviceSkipKey } from '../social/pages';
import { articleContentOf, cleanHeadline } from './postText';
import { pushKindOf } from './pushText';
import { DEVICE_WINDOW_HOURS, isPromoKind, listPushRows, skippedOn } from './pushRows';
import { istDay, istDayBounds, istTime, type QueueOpts } from './queue';
import { buildPromoCard, promoDestination, promoImageUrls, promoTexts, skipKeyOf, type ListRef, type PromoRowLite } from './promos';
import { lastAgainPostedOf, openAgainCounts, openAgainOf } from './promoAgain';
import { withWhatsAppDeviceUtm } from './utm';
import type {
  BundleItemRef, DeviceList, DeviceRepostRow, DeviceRow, DeviceSummary, ManageResult, MeResult, NextArticles, Person, PlanOverview, RowStatus,
} from './deviceTypes';

/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices, Stage A): one list per WhatsApp phone. Nothing posts to WhatsApp by itself; each device's
 * manager copies posts into that phone's groups and marks them. Reads Campaign + the device tables only (never Event).
 *
 *  - The list is every push of the last 48 hours: the WhatsApp Channel queue's rows and rules (`getQueue`: the all-pushes rule, courses / products /
 *    pages, a push unticked for WhatsApp on Compose is absent), newest first, each with a ready post tagged for THIS device.
 *  - Marks are per device: ABD posting an article never ticks it for Blue.
 *  - Who may do what is decided here and in the routes, never only by hiding buttons: ADMIN (and the bearer) everything; a member opens and marks
 *    their own devices only; a senior (ADMIN or ticked) also runs plan notes, repost requests and the Ad report.
 *  - ADS are scheduled Compose pushes (Follow-up 4): a course / product / page push is a PROMO, listed as an "Ad" row and offered on the ad card; the
 *    Compose "Post to" tick `whatsapp_device:<slug>` decides whether a push is on this device's list at all.
 */

export { DEVICE_WINDOW_HOURS, listPushRows } from './pushRows';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type Actor = { id: string | null; admin: boolean; senior: boolean };

/** Who is asking. The bearer (no user) counts as an administrator, as it does everywhere else. */
export async function actorFrom(user: { id: string; role: string } | undefined): Promise<Actor> {
  if (!user) return { id: null, admin: true, senior: true };
  if (user.role === 'ADMIN') return { id: user.id, admin: true, senior: true };
  const senior = await prisma.whatsAppSenior.findUnique({ where: { userId: user.id }, select: { userId: true } });
  return { id: user.id, admin: false, senior: !!senior };
}

/** May this person open (and mark) the device? ADMIN: any active device; others: only one they are assigned to. */
export async function canOpenDevice(actor: Actor, deviceId: string): Promise<boolean> {
  if (actor.admin) return true;
  if (!actor.id) return false;
  return !!(await prisma.whatsAppDeviceMember.findUnique({ where: { deviceId_userId: { deviceId, userId: actor.id } }, select: { id: true } }));
}

const summary = (d: { id: string; name: string; slug: string; active: boolean; articlesPerAd: number }): DeviceSummary => ({
  id: d.id, name: d.name, slug: d.slug, active: d.active, articlesPerAd: d.articlesPerAd,
});

// --- Devices, members, seniors ------------------------------------------------------------------------------------------------------------

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;

/** Every ACTIVE device, for the ad form's device choice. */
export async function listDeviceSummaries(): Promise<DeviceSummary[]> {
  return (await prisma.whatsAppDevice.findMany({ where: { active: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] })).map(summary);
}

export async function myDevices(actor: Actor): Promise<MeResult> {
  const where: Prisma.WhatsAppDeviceWhereInput = actor.admin ? { active: true } : { active: true, members: { some: { userId: actor.id ?? '__none__' } } };
  const devices = await prisma.whatsAppDevice.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  return { isAdmin: actor.admin, senior: actor.senior, devices: devices.map(summary) };
}

export async function getManage(): Promise<ManageResult> {
  const [devices, users, seniors] = await Promise.all([
    prisma.whatsAppDevice.findMany({ orderBy: [{ active: 'desc' }, { name: 'asc' }], include: { members: { include: { user: { select: { id: true, email: true } } } } } }),
    prisma.user.findMany({ where: { isActive: true, role: { in: ['ADMIN', 'PUBLISHER'] } }, select: { id: true, email: true, role: true }, orderBy: { email: 'asc' } }),
    prisma.whatsAppSenior.findMany({ select: { userId: true } }),
  ]);
  const senior = new Set(seniors.map((s) => s.userId));
  return {
    devices: devices.map((d) => ({ ...summary(d), members: d.members.map((m) => ({ id: m.user.id, email: m.user.email })) })),
    users: users.map((u) => ({ id: u.id, email: u.email, role: u.role as 'ADMIN' | 'PUBLISHER', senior: u.role === 'ADMIN' || senior.has(u.id) })),
  };
}

export type DeviceMutation = { ok: true; device: DeviceSummary } | { ok: false; status: 400 | 404 | 409; error: string; message: string };

/** A new device posts an ad after every 2 articles unless a senior says otherwise (existing devices keep what they have). 1–4 allowed. */
export const DEFAULT_ARTICLES_PER_AD = 2;
export const MAX_ARTICLES_PER_AD = 4;

export async function createDevice(input: { name: string; slug: string; articlesPerAd?: number }): Promise<DeviceMutation> {
  const name = input.name.trim();
  if (!name || name.length > 40) return { ok: false, status: 400, error: 'invalid_name', message: 'Give the device a name of up to 40 characters.' };
  if (!SLUG_RE.test(input.slug)) {
    return { ok: false, status: 400, error: 'invalid_slug', message: 'The code uses lowercase letters, digits and "-" only, 1 to 30 characters, and must not start or end with "-".' };
  }
  if (await prisma.whatsAppDevice.findFirst({ where: { name: { equals: name, mode: 'insensitive' } }, select: { id: true } })) {
    return { ok: false, status: 409, error: 'name_taken', message: 'A device with that name already exists.' };
  }
  try {
    const d = await prisma.whatsAppDevice.create({ data: { name, slug: input.slug, articlesPerAd: input.articlesPerAd ?? DEFAULT_ARTICLES_PER_AD } });
    return { ok: true, device: summary(d) };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { ok: false, status: 409, error: 'slug_taken', message: 'That code is already used by another device.' };
    }
    throw err;
  }
}

/** Rename / (de)activate / articles-per-ad. The slug is not here on purpose: it never changes. Returns the names of the fields that changed. */
export async function updateDevice(id: string, patch: { name?: string; active?: boolean; articlesPerAd?: number }): Promise<DeviceMutation & { changed?: string[] }> {
  const cur = await prisma.whatsAppDevice.findUnique({ where: { id } });
  if (!cur) return { ok: false, status: 404, error: 'not_found', message: 'That device does not exist.' };
  const data: Prisma.WhatsAppDeviceUpdateInput = {};
  const changed: string[] = [];
  if (patch.name !== undefined && patch.name.trim() !== cur.name) {
    const name = patch.name.trim();
    if (!name || name.length > 40) return { ok: false, status: 400, error: 'invalid_name', message: 'Give the device a name of up to 40 characters.' };
    const clash = await prisma.whatsAppDevice.findFirst({ where: { id: { not: id }, name: { equals: name, mode: 'insensitive' } }, select: { id: true } });
    if (clash) return { ok: false, status: 409, error: 'name_taken', message: 'A device with that name already exists.' };
    data.name = name;
    changed.push('name');
  }
  if (patch.active !== undefined && patch.active !== cur.active) { data.active = patch.active; changed.push('active'); }
  if (patch.articlesPerAd !== undefined && patch.articlesPerAd !== cur.articlesPerAd) { data.articlesPerAd = patch.articlesPerAd; changed.push('articlesPerAd'); }
  const d = changed.length ? await prisma.whatsAppDevice.update({ where: { id }, data }) : cur;
  return { ok: true, device: summary(d), changed };
}

/** Replaces the device's managers by exactly `userIds` (active ADMIN / PUBLISHER users only). */
export async function setMembers(deviceId: string, userIds: string[]): Promise<{ ok: true; members: Person[]; added: number; removed: number } | { ok: false; status: 400 | 404; error: string; message: string }> {
  if (!(await prisma.whatsAppDevice.findUnique({ where: { id: deviceId }, select: { id: true } }))) return { ok: false, status: 404, error: 'not_found', message: 'That device does not exist.' };
  const want = [...new Set(userIds)];
  const users = await prisma.user.findMany({ where: { id: { in: want }, isActive: true, role: { in: ['ADMIN', 'PUBLISHER'] } }, select: { id: true, email: true } });
  if (users.length !== want.length) return { ok: false, status: 400, error: 'unknown_user', message: 'One of the people chosen is not an active staff user.' };
  const before = await prisma.whatsAppDeviceMember.findMany({ where: { deviceId }, select: { userId: true } });
  const had = new Set(before.map((b) => b.userId));
  await prisma.$transaction([
    prisma.whatsAppDeviceMember.deleteMany({ where: { deviceId, userId: { notIn: want } } }),
    prisma.whatsAppDeviceMember.createMany({ data: want.filter((u) => !had.has(u)).map((userId) => ({ deviceId, userId })), skipDuplicates: true }),
  ]);
  return {
    ok: true,
    members: users.map((u) => ({ id: u.id, email: u.email })),
    added: want.filter((u) => !had.has(u)).length,
    removed: [...had].filter((u) => !want.includes(u)).length,
  };
}

export async function setSenior(userId: string, senior: boolean): Promise<{ ok: true } | { ok: false; status: 404; error: string; message: string }> {
  const u = await prisma.user.findFirst({ where: { id: userId, isActive: true, role: { in: ['ADMIN', 'PUBLISHER'] } }, select: { id: true } });
  if (!u) return { ok: false, status: 404, error: 'not_found', message: 'That user does not exist.' };
  if (senior) await prisma.whatsAppSenior.upsert({ where: { userId }, create: { userId }, update: {} });
  else await prisma.whatsAppSenior.deleteMany({ where: { userId } });
  return { ok: true };
}

// --- The post text -----------------------------------------------------------------------------------------------------------------------

/**
 * `*<headline>*` + a blank line + the link tagged for this device (`taxscan-whatsapp / whatsapp / whatsapp-<slug> / <content>`). Same kinds as the
 * channel queue: an article, an academy course, a shop product, any other allowed page. Null when the URL is none of those, the headline is empty
 * once WhatsApp's formatting characters are removed, or the final link is off `ALLOWED_PUSH_HOSTS`.
 */
export function buildDevicePostText(c: { title: string; url: string }, slug: string): string | null {
  const url = c.url.trim();
  let content = articleContentOf({ url });
  if (content === null) {
    const store = storeLinkOf(url);
    const other = store ? null : pageLinkOf(url);
    if (!store && !other) return null;
    if (!isAllowedPushUrl(url)) return null;
    content = store ? storeUtmContent(store) : pageUtmContent(other!);
  }
  const headline = cleanHeadline(c.title);
  if (!headline) return null;
  let link: string;
  try {
    link = withWhatsAppDeviceUtm(url, slug, content);
  } catch {
    return null;
  }
  if (!isAllowedPushUrl(link)) return null;
  return `*${headline}*\n\n${link}`;
}

const personOf = (u: { id: string; email: string } | null | undefined): Person | null => (u ? { id: u.id, email: u.email } : null);

// --- Today's numbers + the red mark --------------------------------------------------------------------------------------------------------

export type DayStat = { articlesPosted: number; adsPosted: number; gap: number };

export const redMarkOf = (gap: number): { gap: number; message: string } | null => (gap > 0 ? { gap, message: `${gap} article${gap === 1 ? '' : 's'} posted without an ad` } : null);

/** "Copy next 2": always two (or the one that is left). */
export const NEXT_COUNT = 2;

export type MarkTimes = { articles: Date[]; ads: Date[] };

/**
 * Today's (IST) POSTED marks per device, split into ARTICLES and ADS. An ad is a mark on a promo push (a course, product or page push scheduled in
 * Compose, Follow-up 4); a repost a senior asked for counts as an article. Reads the marks and the pushes' URLs only.
 */
export async function markTimes(deviceIds: string[], now: Date): Promise<Map<string, MarkTimes>> {
  const out = new Map<string, MarkTimes>(deviceIds.map((id) => [id, { articles: [], ads: [] }]));
  if (deviceIds.length === 0) return out;
  const { start, end } = istDayBounds(istDay(now));
  const acted = { gte: start, lt: end };
  const [rows, reposts] = await Promise.all([
    prisma.whatsAppDevicePost.findMany({ where: { deviceId: { in: deviceIds }, status: 'POSTED', actedAt: acted }, select: { deviceId: true, campaignId: true, actedAt: true } }),
    prisma.whatsAppRepostTarget.findMany({ where: { deviceId: { in: deviceIds }, status: 'POSTED', actedAt: acted }, select: { deviceId: true, actedAt: true, request: { select: { campaignId: true } } } }),
  ]);
  const camps = rows.length ? await prisma.campaign.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.campaignId))] } }, select: { id: true, url: true } }) : [];
  const promo = new Set(camps.filter((c) => isPromoKind(pushKindOf(c.url))).map((c) => c.id));
  for (const r of rows) (promo.has(r.campaignId) ? out.get(r.deviceId)!.ads : out.get(r.deviceId)!.articles).push(r.actedAt);
  // a repost of an ARTICLE counts as an article; "Schedule again" of a promo (Follow-up 5) counts as an ad
  for (const r of reposts) if (r.actedAt) (r.request.campaignId ? out.get(r.deviceId)?.ads : out.get(r.deviceId)?.articles)?.push(r.actedAt);
  return out;
}

/** Articles marked since the last ad mark today; with no ad mark today, all of today's. */
export const articlesSinceLastAd = (t: MarkTimes): number => {
  const last = t.ads.reduce<number>((m, d) => Math.max(m, d.getTime()), 0);
  return t.articles.filter((d) => d.getTime() > last).length;
};

/**
 * Posted articles and ad posts today (IST) per device, and the red-mark gap. Articles and the ad are posted SEPARATELY, so an ad is "due" after `articlesPerAd`
 * articles and only MISSED when more articles go out while it is still due: the gap is the articles beyond `(ads + 1) × articlesPerAd` — one ad's worth of grace.
 */
export const statOf = (t: MarkTimes, articlesPerAd: number): DayStat => ({
  articlesPosted: t.articles.length,
  adsPosted: t.ads.length,
  gap: Math.max(0, t.articles.length - (t.ads.length + 1) * articlesPerAd),
});

export async function dayStats(devices: Array<{ id: string; articlesPerAd: number }>, now: Date): Promise<Map<string, DayStat>> {
  const times = await markTimes(devices.map((d) => d.id), now);
  return new Map(devices.map((d) => [d.id, statOf(times.get(d.id)!, d.articlesPerAd)]));
}

// --- The list for one device -------------------------------------------------------------------------------------------------------------

const listRefOf = (d: { id: string; slug: string }): ListRef => ({ kind: 'device', id: d.id, slug: d.slug });

/** The pushes this device lists: every push of 48 h minus the ones whose sender unticked THIS device on Compose ("Post to" → `whatsapp_device:<slug>`). */
async function visibleRows(portal: string, slug: string, now: Date, opts: QueueOpts) {
  const key = whatsappDeviceSkipKey(slug);
  return (await listPushRows(portal, now, opts)).filter((r) => !skippedOn(r, key));
}

/** The device's list, or null when the device does not exist or is switched off (a deactivated device disappears; its history stays). */
export async function getDeviceList(portal: string, deviceId: string, actor: Actor, now: Date, opts: QueueOpts = {}): Promise<DeviceList | null> {
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId } });
  if (!device || !device.active) return null;
  const ref = listRefOf(device);
  const day = istDay(now);
  const [pushRows, plan] = await Promise.all([
    visibleRows(portal, device.slug, now, opts),
    prisma.whatsAppDevicePlan.findUnique({ where: { deviceId_day: { deviceId, day } } }),
  ]);
  opts.deadline?.check();
  // Everything below needs only the pushes, and the reads do not depend on each other, so they go out together (brief 2026-12-10-whatsapp-lists-speed): this
  // device's marks, the promos' tracked links (every missing one made in ONE batch), the due repost requests, today's marks, the open "again" request (and its
  // picture), the last repeat posted and the pictures of the listed promos.
  const promoPushes = pushRows.filter((r) => isPromoKind(r.kind));
  const [marks, promoPosts, reposts, markTimesOfDevice, againPair, lastAgain, promoImages] = await Promise.all([
    pushRows.length
      ? prisma.whatsAppDevicePost.findMany({ where: { deviceId, articleKey: { in: pushRows.map((r) => r.key) } }, include: { actedBy: { select: { id: true, email: true } } } })
      : Promise.resolve([]),
    promoTexts(promoPushes.map((r) => ({ id: r.campaignId, title: r.headline, url: r.url })), ref, opts.deadline?.check),
    dueReposts(device, now),
    markTimes([deviceId], now),
    openAgainOf(ref, now, opts.deadline?.check).then(async (g) => ({ again: g, images: g ? await promoImageUrls([g.campaignId]) : new Map<string, string>() })),
    lastAgainPostedOf(ref, now, opts.deadline?.check),
    promoImageUrls(promoPushes.map((r) => r.campaignId)),
  ]);
  const markOf = new Map(marks.map((m) => [m.articleKey, m]));
  const rows: DeviceRow[] = [];
  for (const r of pushRows) {
    const ad = isPromoKind(r.kind);
    // an article's post is the device-tagged link; a promo's is its title + THIS device's tracked /go/ link (made the first time it is listed)
    const text = ad ? promoPosts.get(r.campaignId) : buildDevicePostText({ title: r.headline, url: r.url }, device.slug);
    if (!text) continue;
    const m = markOf.get(r.key);
    rows.push({
      key: r.key, campaignId: r.campaignId, pushedAt: r.pushedAt.toISOString(), pushedTime: istTime(r.pushedAt), headline: r.headline, category: r.category,
      ...(r.kind ? { kind: r.kind } : {}), status: m ? m.status : 'TODO', actedBy: personOf(m?.actedBy), actedAt: m ? m.actedAt.toISOString() : null, text, ad,
    });
  }
  const todoRows = rows.filter((r) => r.status === 'TODO' && !r.ad); // "Copy next 2" is articles only
  const openReposts = reposts.filter((r) => r.status === 'TODO');

  const items: Array<{ ref: BundleItemRef; text: string }> = [
    ...openReposts.map((r) => ({ ref: { type: 'repost', targetId: r.targetId } as BundleItemRef, text: r.text })),
    ...todoRows.map((r) => ({ ref: { type: 'article', key: r.key } as BundleItemRef, text: r.text })),
  ].slice(0, NEXT_COUNT);
  const next: NextArticles | null = items.length ? { items: items.map((i) => i.ref), text: items.map((i) => i.text).join('\n\n') } : null;

  const times = markTimesOfDevice.get(deviceId)!;
  const promos: PromoRowLite[] = rows
    .filter((r) => r.ad)
    .map((r) => ({ key: r.key, campaignId: r.campaignId, headline: r.headline, kind: r.kind as 'course' | 'product' | 'page', pushedAt: r.pushedAt, pushedTime: r.pushedTime, status: r.status, text: r.text, actedAt: r.actedAt }));
  const again = againPair.again;
  const adCard = buildPromoCard({
    promos, images: new Map([...promoImages, ...againPair.images]), articlesPerAd: device.articlesPerAd,
    articlesSinceAd: articlesSinceLastAd(times), again, lastAgain,
  });

  const stat = statOf(times, device.articlesPerAd);
  const n = (s: RowStatus) => rows.filter((r) => r.status === s).length;
  return {
    device: summary(device),
    day,
    plan: plan ? { note: plan.note, updatedAt: plan.updatedAt.toISOString() } : null,
    reposts,
    rows,
    counts: { todo: n('TODO'), posted: n('POSTED'), skipped: n('SKIPPED'), all: rows.length, repostsTodo: openReposts.length },
    next,
    adCard,
    today: stat,
    redMark: redMarkOf(stat.gap),
    senior: actor.senior,
  };
}

/** The reposts due on this device now: open ones always (they stay until marked), done ones for 48 hours after their time. Oldest ask first. */
async function dueReposts(device: { id: string; slug: string }, now: Date): Promise<DeviceRepostRow[]> {
  const since = new Date(now.getTime() - DEVICE_WINDOW_HOURS * HOUR_MS);
  const targets = await prisma.whatsAppRepostTarget.findMany({
    where: { deviceId: device.id, request: { postFrom: { lte: now }, cancelledAt: null, campaignId: null }, OR: [{ status: null }, { request: { postFrom: { gte: since } } }] },
    include: { request: { include: { requestedBy: { select: { id: true, email: true } } } }, actedBy: { select: { id: true, email: true } } },
    orderBy: [{ request: { postFrom: 'asc' } }, { id: 'asc' }],
  });
  return targets.flatMap((t) => {
    const text = buildDevicePostText({ title: t.request.headline, url: t.request.url }, device.slug);
    if (!text) return [];
    return [{
      targetId: t.id, requestId: t.requestId, headline: t.request.headline, note: t.request.note, askedBy: personOf(t.request.requestedBy),
      postFrom: t.request.postFrom.toISOString(), postFromTime: istTime(t.request.postFrom), status: (t.status ?? 'TODO') as RowStatus,
      actedBy: personOf(t.actedBy), actedAt: t.actedAt ? t.actedAt.toISOString() : null, text,
    }];
  });
}

// --- Marks -------------------------------------------------------------------------------------------------------------------------------

export type MarkOutcome = { ok: true; status: RowStatus } | { ok: false; reason: 'not_found' };

/** Posted / Skipped / undo (TODO deletes the mark) for ONE row of this device's current list. Another device's mark is never touched. */
export async function markDeviceRow(portal: string, deviceId: string, key: string, status: RowStatus, actor: Actor, now: Date, opts: QueueOpts = {}): Promise<MarkOutcome> {
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId }, select: { id: true, active: true, slug: true } });
  if (!device || !device.active) return { ok: false, reason: 'not_found' };
  const hit = (await visibleRows(portal, device.slug, now, opts)).find((r) => r.key === key);
  if (!hit) return { ok: false, reason: 'not_found' };
  await writeRowMark(deviceId, hit.key, hit.campaignId, status, actor.id, now);
  return { ok: true, status };
}

async function writeRowMark(deviceId: string, key: string, campaignId: string, status: RowStatus, userId: string | null, now: Date): Promise<void> {
  if (status === 'TODO') {
    await prisma.whatsAppDevicePost.deleteMany({ where: { deviceId, articleKey: key } });
    return;
  }
  await prisma.whatsAppDevicePost.upsert({
    where: { deviceId_articleKey: { deviceId, articleKey: key } },
    create: { deviceId, articleKey: key, campaignId, status, actedByUserId: userId, actedAt: now },
    update: { campaignId, status, actedByUserId: userId, actedAt: now },
  });
}

/** Posted / Skipped / undo for one repost target of THIS device. It must be due (the person sees it) and its request not cancelled. */
export async function markRepost(deviceId: string, targetId: string, status: RowStatus, actor: Actor, now: Date): Promise<MarkOutcome> {
  const t = await prisma.whatsAppRepostTarget.findFirst({ where: { id: targetId, deviceId, device: { active: true }, request: { postFrom: { lte: now }, cancelledAt: null } }, select: { id: true } });
  if (!t) return { ok: false, reason: 'not_found' };
  await prisma.whatsAppRepostTarget.update({
    where: { id: targetId },
    data: status === 'TODO' ? { status: null, actedByUserId: null, actedAt: null } : { status, actedByUserId: actor.id, actedAt: now },
  });
  return { ok: true, status };
}

export type NextOutcome = { ok: true } | { ok: false; reason: 'not_found' | 'bad_items' };

/**
 * "Mark both posted" (and its undo): the one or two items of the articles card (list rows and/or due repost targets) become Posted — or return to To do —
 * in ONE transaction, so both change or neither does. The items must be in this device's current list / due now. Another device's marks are never touched.
 * (Follow-up 2: this replaces the combined article + ad mark; the ad is marked on its own, `markAd`.)
 */
export async function markNext(portal: string, deviceId: string, items: BundleItemRef[], status: 'POSTED' | 'TODO', actor: Actor, now: Date, opts: QueueOpts = {}): Promise<NextOutcome> {
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId }, select: { id: true, active: true, slug: true } });
  if (!device || !device.active) return { ok: false, reason: 'not_found' };
  if (items.length < 1 || items.length > NEXT_COUNT) return { ok: false, reason: 'bad_items' };
  const articleKeys = items.flatMap((i) => (i.type === 'article' ? [i.key] : []));
  const targetIds = items.flatMap((i) => (i.type === 'repost' ? [i.targetId] : []));
  if (new Set(articleKeys).size !== articleKeys.length || new Set(targetIds).size !== targetIds.length) return { ok: false, reason: 'bad_items' };
  const rows = articleKeys.length ? await visibleRows(portal, device.slug, now, opts) : [];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  // articles only: a promo (an ad) is marked on its own, never as part of "Mark both posted"
  if (articleKeys.some((k) => !byKey.has(k) || isPromoKind(byKey.get(k)!.kind))) return { ok: false, reason: 'bad_items' };
  const valid = targetIds.length
    ? await prisma.whatsAppRepostTarget.count({ where: { id: { in: targetIds }, deviceId, request: { postFrom: { lte: now }, cancelledAt: null, campaignId: null } } })
    : 0;
  if (valid !== targetIds.length) return { ok: false, reason: 'bad_items' };
  await prisma.$transaction(async (tx) => {
    if (status === 'TODO') {
      await tx.whatsAppDevicePost.deleteMany({ where: { deviceId, articleKey: { in: articleKeys } } });
      if (targetIds.length) await tx.whatsAppRepostTarget.updateMany({ where: { id: { in: targetIds }, deviceId }, data: { status: null, actedByUserId: null, actedAt: null } });
      return;
    }
    for (const k of articleKeys) {
      const hit = byKey.get(k)!;
      await tx.whatsAppDevicePost.upsert({
        where: { deviceId_articleKey: { deviceId, articleKey: k } },
        create: { deviceId, articleKey: k, campaignId: hit.campaignId, status: 'POSTED', actedByUserId: actor.id, actedAt: now },
        update: { campaignId: hit.campaignId, status: 'POSTED', actedByUserId: actor.id, actedAt: now },
      });
    }
    if (targetIds.length) await tx.whatsAppRepostTarget.updateMany({ where: { id: { in: targetIds }, deviceId }, data: { status: 'POSTED', actedByUserId: actor.id, actedAt: now } });
  });
  return { ok: true };
}

// --- The senior's plan ---------------------------------------------------------------------------------------------------------------------

export const PLAN_NOTE_MAX = 300;

/** "today" or "tomorrow" (IST) is all a plan may be written for. */
export function planDayProblem(day: string, now: Date): string | null {
  const today = istDay(now);
  const tomorrow = istDay(new Date(now.getTime() + DAY_MS));
  return day === today || day === tomorrow ? null : 'A plan can be written for today or tomorrow.';
}

export async function setPlan(deviceId: string, day: string, note: string, copyToAll: boolean, userId: string | null): Promise<{ ok: true; devices: number } | { ok: false; reason: 'not_found' }> {
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId }, select: { id: true, active: true } });
  if (!device || !device.active) return { ok: false, reason: 'not_found' };
  const targets = copyToAll ? (await prisma.whatsAppDevice.findMany({ where: { active: true }, select: { id: true } })).map((d) => d.id) : [deviceId];
  const text = note.trim();
  for (const id of targets) {
    if (!text) await prisma.whatsAppDevicePlan.deleteMany({ where: { deviceId: id, day } });
    else {
      await prisma.whatsAppDevicePlan.upsert({
        where: { deviceId_day: { deviceId: id, day } },
        create: { deviceId: id, day, note: text, updatedByUserId: userId },
        update: { note: text, updatedByUserId: userId },
      });
    }
  }
  return { ok: true, devices: targets.length };
}

/** The seniors' strip: every active device with its note for `day`, today's numbers, the red mark and how many promo pushes (ads) are waiting on it. */
export async function getPlanOverview(portal: string, day: string, now: Date, opts: QueueOpts = {}): Promise<PlanOverview> {
  const devices = await prisma.whatsAppDevice.findMany({ where: { active: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const [plans, stats, pushRows] = await Promise.all([
    prisma.whatsAppDevicePlan.findMany({ where: { day, deviceId: { in: devices.map((d) => d.id) } } }),
    dayStats(devices, now),
    listPushRows(portal, now, opts),
  ]);
  const promoRows = pushRows.filter((r) => isPromoKind(r.kind));
  opts.deadline?.check();
  const [marked, againOpen] = await Promise.all([
    promoRows.length
      ? prisma.whatsAppDevicePost.findMany({ where: { deviceId: { in: devices.map((d) => d.id) }, articleKey: { in: promoRows.map((r) => r.key) } }, select: { deviceId: true, articleKey: true } })
      : Promise.resolve([]),
    openAgainCounts(devices.map((d) => d.id), now),
  ]);
  const done = new Set(marked.map((m) => `${m.deviceId}|${m.articleKey}`));
  const noteOf = new Map(plans.map((p) => [p.deviceId, p.note]));
  const out: PlanOverview['devices'] = [];
  for (const d of devices) {
    const st = stats.get(d.id)!;
    const ref = listRefOf(d);
    const adsWaiting =
      promoRows.filter((r) => !skippedOn(r, skipKeyOf(ref)) && !done.has(`${d.id}|${r.key}`) && promoDestination(r.url, ref) !== null).length + (againOpen.get(d.id) ?? 0);
    out.push({
      device: summary(d), note: noteOf.get(d.id) ?? null, today: st, redMark: redMarkOf(st.gap), adsWaiting,
      warning: adsWaiting === 0 ? `No ad waiting for ${d.name} — schedule one in Compose (Post to)` : null,
    });
  }
  return { day, devices: out };
}

/** The portal the lists read (the one RSS portal today). */
export const devicePortal = (): string => env.rss.portal;

/** The one boot line: the Devices screen is on or off. */
export function logWhatsAppDevices(): void {
  // eslint-disable-next-line no-console
  console.log(env.whatsapp.devicesEnabled ? '[whatsapp] devices on' : '[whatsapp] devices off');
}
