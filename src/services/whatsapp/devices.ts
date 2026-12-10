import { Prisma } from '@prisma/client';
import { env } from '../../lib/env';
import { isAllowedPushUrl } from '../../lib/urlAllowlist';
import { prisma } from '../../lib/prisma';
import { pageLinkOf, pageUtmContent, storeLinkOf, storeUtmContent } from '../social/allPushes';
import { adBlockText, adBelongsToDevice, adForDevice, deviceAdView } from './deviceAds';
import { articleContentOf, cleanHeadline } from './postText';
import { getQueue, istDay, istDayBounds, istTime, type QueueOpts } from './queue';
import { withWhatsAppDeviceUtm } from './utm';
import type {
  Bundle, BundleItemRef, DeviceList, DeviceRepostRow, DeviceRow, DeviceSummary, ManageResult, MeResult, Person, PlanOverview, RowStatus,
} from './deviceTypes';

/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices, Stage A): one list per WhatsApp phone. Nothing posts to WhatsApp by itself; each device's
 * manager copies posts into that phone's groups and marks them. Reads Campaign + the device tables only (never Event).
 *
 *  - The list is every push of the last 48 hours: the WhatsApp Channel queue's rows and rules (`getQueue`: the all-pushes rule, courses / products /
 *    pages, a push unticked for WhatsApp on Compose is absent), newest first, each with a ready post tagged for THIS device.
 *  - Marks are per device: ABD posting an article never ticks it for Blue.
 *  - Who may do what is decided here and in the routes, never only by hiding buttons: ADMIN (and the bearer) everything; a member opens and marks
 *    their own devices only; a senior (ADMIN or ticked) also runs ads, plan notes and repost requests.
 */

export const DEVICE_WINDOW_HOURS = 48;
export const AD_UNDO_MINUTES = 10;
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
    const d = await prisma.whatsAppDevice.create({ data: { name, slug: input.slug, articlesPerAd: input.articlesPerAd ?? 1 } });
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

// --- The 48-hour list --------------------------------------------------------------------------------------------------------------------

type PushRow = { key: string; campaignId: string; pushedAt: Date; headline: string; category: string | null; kind?: DeviceRow['kind']; url: string };

/**
 * Every push of the last 48 hours, newest first: the channel queue's rows for the IST days the window touches (`getQueue`, so the same rules),
 * minus the pushes whose sender unticked WhatsApp on Compose (those never list on a device), plus each row's URL (the queue row carries the
 * channel's own post text, which is tagged for the channel, not for a device).
 */
export async function listPushRows(portal: string, now: Date, opts: QueueOpts = {}): Promise<PushRow[]> {
  const since = new Date(now.getTime() - DEVICE_WINDOW_HOURS * HOUR_MS);
  const days: string[] = [];
  for (let t = istDayBounds(istDay(since)).start.getTime(); t <= now.getTime(); t += DAY_MS) days.push(istDay(new Date(t)));
  const seen = new Map<string, { key: string; campaignId: string; pushedAt: Date; headline: string; category: string | null; kind?: DeviceRow['kind'] }>();
  for (const day of days) {
    const q = await getQueue(portal, day, opts);
    for (const r of q.rows) {
      if (r.skipReason) continue;
      const at = new Date(r.pushedAt);
      if (at < since || at > now || seen.has(r.articleKey)) continue;
      seen.set(r.articleKey, { key: r.articleKey, campaignId: r.campaignId, pushedAt: at, headline: r.headline, category: r.category, ...(r.kind ? { kind: r.kind } : {}) });
    }
  }
  if (seen.size === 0) return [];
  const camps = await prisma.campaign.findMany({ where: { id: { in: [...seen.values()].map((r) => r.campaignId) } }, select: { id: true, url: true } });
  const urlOf = new Map(camps.map((c) => [c.id, c.url]));
  return [...seen.values()]
    .flatMap((r) => (urlOf.has(r.campaignId) ? [{ ...r, url: urlOf.get(r.campaignId)! }] : []))
    .sort((a, b) => b.pushedAt.getTime() - a.pushedAt.getTime() || (a.campaignId < b.campaignId ? 1 : -1));
}

const personOf = (u: { id: string; email: string } | null | undefined): Person | null => (u ? { id: u.id, email: u.email } : null);

// --- Today's numbers + the red mark --------------------------------------------------------------------------------------------------------

export type DayStat = { articlesPosted: number; adsPosted: number; gap: number };

export const redMarkOf = (gap: number): { gap: number; message: string } | null => (gap > 0 ? { gap, message: `${gap} article${gap === 1 ? '' : 's'} posted without an ad` } : null);

/** Posted articles (rows + reposts) and ad posts today (IST) per device, and the gap: articles beyond `ads × articlesPerAd`. */
export async function dayStats(devices: Array<{ id: string; articlesPerAd: number }>, now: Date): Promise<Map<string, DayStat>> {
  const out = new Map<string, DayStat>();
  if (devices.length === 0) return out;
  const ids = devices.map((d) => d.id);
  const { start, end } = istDayBounds(istDay(now));
  const [rows, reposts, ads] = await Promise.all([
    prisma.whatsAppDevicePost.groupBy({ by: ['deviceId'], where: { deviceId: { in: ids }, status: 'POSTED', actedAt: { gte: start, lt: end } }, _count: { _all: true } }),
    prisma.whatsAppRepostTarget.groupBy({ by: ['deviceId'], where: { deviceId: { in: ids }, status: 'POSTED', actedAt: { gte: start, lt: end } }, _count: { _all: true } }),
    prisma.whatsAppAdPost.groupBy({ by: ['deviceId'], where: { deviceId: { in: ids }, postedAt: { gte: start, lt: end } }, _count: { _all: true } }),
  ]);
  const r = new Map(rows.map((x) => [x.deviceId, x._count._all]));
  const p = new Map(reposts.map((x) => [x.deviceId, x._count._all]));
  const a = new Map(ads.map((x) => [x.deviceId, x._count._all]));
  for (const d of devices) {
    const articlesPosted = (r.get(d.id) ?? 0) + (p.get(d.id) ?? 0);
    const adsPosted = a.get(d.id) ?? 0;
    out.set(d.id, { articlesPosted, adsPosted, gap: Math.max(0, articlesPosted - adsPosted * d.articlesPerAd) });
  }
  return out;
}

// --- The list for one device -------------------------------------------------------------------------------------------------------------

/** The device's list, or null when the device does not exist or is switched off (a deactivated device disappears; its history stays). */
export async function getDeviceList(portal: string, deviceId: string, actor: Actor, now: Date, opts: QueueOpts = {}): Promise<DeviceList | null> {
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId } });
  if (!device || !device.active) return null;
  const day = istDay(now);
  const [pushRows, plan] = await Promise.all([
    listPushRows(portal, now, opts),
    prisma.whatsAppDevicePlan.findUnique({ where: { deviceId_day: { deviceId, day } } }),
  ]);
  const marks = pushRows.length
    ? await prisma.whatsAppDevicePost.findMany({ where: { deviceId, articleKey: { in: pushRows.map((r) => r.key) } }, include: { actedBy: { select: { id: true, email: true } } } })
    : [];
  const markOf = new Map(marks.map((m) => [m.articleKey, m]));
  const rows: DeviceRow[] = [];
  for (const r of pushRows) {
    const text = buildDevicePostText({ title: r.headline, url: r.url }, device.slug);
    if (!text) continue;
    const m = markOf.get(r.key);
    rows.push({
      key: r.key, campaignId: r.campaignId, pushedAt: r.pushedAt.toISOString(), pushedTime: istTime(r.pushedAt), headline: r.headline, category: r.category,
      ...(r.kind ? { kind: r.kind } : {}), status: m ? m.status : 'TODO', actedBy: personOf(m?.actedBy), actedAt: m ? m.actedAt.toISOString() : null, text,
    });
  }
  const reposts = await dueReposts(device, now);
  const todoRows = rows.filter((r) => r.status === 'TODO');
  const openReposts = reposts.filter((r) => r.status === 'TODO');

  const handOut = Math.max(1, Math.min(2, device.articlesPerAd));
  const items: Array<{ ref: BundleItemRef; text: string }> = [
    ...openReposts.map((r) => ({ ref: { type: 'repost', targetId: r.targetId } as BundleItemRef, text: r.text })),
    ...todoRows.map((r) => ({ ref: { type: 'article', key: r.key } as BundleItemRef, text: r.text })),
  ].slice(0, handOut);
  const { ad } = await adForDevice(deviceId, now);
  const bundle: Bundle | null = items.length
    ? {
        items: items.map((i) => i.ref),
        text: [...items.map((i) => i.text), ...(ad ? [adBlockText(ad, device.slug)] : [])].join('\n\n'),
        ad: ad ? await deviceAdView(ad) : null,
        warning: ad ? null : `No ad scheduled for ${device.name} now — tell a senior`,
      }
    : null;

  const stat = (await dayStats([device], now)).get(deviceId)!;
  const n = (s: RowStatus) => rows.filter((r) => r.status === s).length;
  return {
    device: summary(device),
    day,
    plan: plan ? { note: plan.note, updatedAt: plan.updatedAt.toISOString() } : null,
    reposts,
    rows,
    counts: { todo: n('TODO'), posted: n('POSTED'), skipped: n('SKIPPED'), all: rows.length, repostsTodo: openReposts.length },
    bundle,
    today: stat,
    redMark: redMarkOf(stat.gap),
    senior: actor.senior,
  };
}

/** The reposts due on this device now: open ones always (they stay until marked), done ones for 48 hours after their time. Oldest ask first. */
async function dueReposts(device: { id: string; slug: string }, now: Date): Promise<DeviceRepostRow[]> {
  const since = new Date(now.getTime() - DEVICE_WINDOW_HOURS * HOUR_MS);
  const targets = await prisma.whatsAppRepostTarget.findMany({
    where: { deviceId: device.id, request: { postFrom: { lte: now }, cancelledAt: null }, OR: [{ status: null }, { request: { postFrom: { gte: since } } }] },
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
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId }, select: { id: true, active: true } });
  if (!device || !device.active) return { ok: false, reason: 'not_found' };
  const hit = (await listPushRows(portal, now, opts)).find((r) => r.key === key);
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

export type BundleOutcome =
  | { ok: true; adPostId: string | null }
  | { ok: false; reason: 'not_found' | 'bad_ad' | 'bad_items' };

/**
 * "Mark bundle posted": the article(s) (list rows and/or due repost targets) become Posted, and the ad it carried is recorded as ONE ad post, in one
 * transaction (nothing is half-marked). The items must be in this device's current list; the ad must belong to this device (an ad that stopped being
 * live between the copy and the tap is still recorded: it WAS posted).
 */
export async function markBundle(portal: string, deviceId: string, items: BundleItemRef[], adId: string | null, actor: Actor, now: Date, opts: QueueOpts = {}): Promise<BundleOutcome> {
  const device = await prisma.whatsAppDevice.findUnique({ where: { id: deviceId }, select: { id: true, active: true } });
  if (!device || !device.active) return { ok: false, reason: 'not_found' };
  if (items.length < 1 || items.length > 2) return { ok: false, reason: 'bad_items' };
  if (adId && !(await adBelongsToDevice(adId, deviceId))) return { ok: false, reason: 'bad_ad' };
  const articleKeys = items.flatMap((i) => (i.type === 'article' ? [i.key] : []));
  const targetIds = items.flatMap((i) => (i.type === 'repost' ? [i.targetId] : []));
  const rows = articleKeys.length ? await listPushRows(portal, now, opts) : [];
  const byKey = new Map(rows.map((r) => [r.key, r]));
  if (articleKeys.some((k) => !byKey.has(k))) return { ok: false, reason: 'bad_items' };
  const valid = targetIds.length
    ? await prisma.whatsAppRepostTarget.count({ where: { id: { in: targetIds }, deviceId, request: { postFrom: { lte: now }, cancelledAt: null } } })
    : 0;
  if (valid !== targetIds.length) return { ok: false, reason: 'bad_items' };
  let adPostId: string | null = null;
  await prisma.$transaction(async (tx) => {
    for (const k of articleKeys) {
      const hit = byKey.get(k)!;
      await tx.whatsAppDevicePost.upsert({
        where: { deviceId_articleKey: { deviceId, articleKey: k } },
        create: { deviceId, articleKey: k, campaignId: hit.campaignId, status: 'POSTED', actedByUserId: actor.id, actedAt: now },
        update: { campaignId: hit.campaignId, status: 'POSTED', actedByUserId: actor.id, actedAt: now },
      });
    }
    if (targetIds.length) await tx.whatsAppRepostTarget.updateMany({ where: { id: { in: targetIds } }, data: { status: 'POSTED', actedByUserId: actor.id, actedAt: now } });
    if (adId) adPostId = (await tx.whatsAppAdPost.create({ data: { adId, deviceId, actedByUserId: actor.id, postedAt: now }, select: { id: true } })).id;
  });
  return { ok: true, adPostId };
}

/** Undo of a bundle: the ad post goes only within 10 minutes (`too_late` otherwise, nothing changes); the items return to To do. */
export async function undoBundle(deviceId: string, items: BundleItemRef[], adPostId: string | null, now: Date): Promise<{ ok: true } | { ok: false; reason: 'too_late' | 'not_found' }> {
  if (adPostId) {
    const post = await prisma.whatsAppAdPost.findFirst({ where: { id: adPostId, deviceId }, select: { id: true, postedAt: true } });
    if (!post) return { ok: false, reason: 'not_found' };
    if (now.getTime() - post.postedAt.getTime() > AD_UNDO_MINUTES * 60 * 1000) return { ok: false, reason: 'too_late' };
  }
  const articleKeys = items.flatMap((i) => (i.type === 'article' ? [i.key] : []));
  const targetIds = items.flatMap((i) => (i.type === 'repost' ? [i.targetId] : []));
  await prisma.$transaction([
    ...(adPostId ? [prisma.whatsAppAdPost.deleteMany({ where: { id: adPostId, deviceId } })] : []),
    prisma.whatsAppDevicePost.deleteMany({ where: { deviceId, articleKey: { in: articleKeys } } }),
    prisma.whatsAppRepostTarget.updateMany({ where: { id: { in: targetIds }, deviceId }, data: { status: null, actedByUserId: null, actedAt: null } }),
  ]);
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

/** The seniors' strip: every active device with its note for `day`, today's numbers, the red mark and whether an ad is live on it now. */
export async function getPlanOverview(day: string, now: Date): Promise<PlanOverview> {
  const devices = await prisma.whatsAppDevice.findMany({ where: { active: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
  const [plans, stats] = await Promise.all([
    prisma.whatsAppDevicePlan.findMany({ where: { day, deviceId: { in: devices.map((d) => d.id) } } }),
    dayStats(devices, now),
  ]);
  const noteOf = new Map(plans.map((p) => [p.deviceId, p.note]));
  const out: PlanOverview['devices'] = [];
  for (const d of devices) {
    const st = stats.get(d.id)!;
    const { liveCount } = await adForDevice(d.id, now);
    out.push({
      device: summary(d), note: noteOf.get(d.id) ?? null, today: st, redMark: redMarkOf(st.gap), liveAds: liveCount,
      warning: liveCount === 0 ? `No ad scheduled for ${d.name} now — tell a senior` : null,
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
