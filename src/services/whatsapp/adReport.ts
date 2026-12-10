import { prisma } from '../../lib/prisma';
import { addDays } from '../subscriberSnapshot';
import { customSurfacesWindow } from '../surfacesReport';
import { isPromoKind } from './pushRows';
import { pushKindOf } from './pushText';
import { PREMIUM_LIST_KEY, deviceIdOfListKey, promoImageUrls } from './promos';
import { istDay, istDayBounds, istTime } from './queue';
import type { AdReport, AdReportCell, AdReportDayRow, AdReportListRow, PromoPicker } from './deviceTypes';

/**
 * The advertiser report (brief 2026-12-10-whatsapp-ads-stage-b; re-keyed by Follow-up 4). READ-ONLY, seniors only (the router checks). An ad is a scheduled
 * Compose PROMO push; the report is for ONE such push over a range of IST days:
 *  - POSTS = the marks "posted" on it (a device's `WhatsAppDevicePost`, the Premium list's `WhatsAppGroupPost`), by the IST day of `actedAt`;
 *  - CLICKS = `WhatsAppAdClick`, already a daily counter per push, list and IST day;
 * by list (each device + the Premium Group) and by day, totals, clicks per post, and the same rows as a CSV (`date,device,posts,clicks`, IST dates, a total
 * row). A click can exist for a day with no post (an old post is clicked later); it is counted on the day it happened.
 */

const dayDate = (key: string): Date => new Date(`${key}T00:00:00Z`);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
const perPost = (clicks: number, posts: number): number | null => (posts > 0 ? Number((clicks / posts).toFixed(2)) : null);

export const AD_REPORT_DEFAULT_DAYS = 7;

export class AdReportRangeError extends Error {}

/** `?from&to` → the IST range. Neither = the last 7 days (today included); one without the other is refused; `to` after today is clamped to today. Same rules as the other custom ranges (real date, from ≤ to, not in the future, ≤ 400 days). */
export function resolveAdReportRange(q: { from?: string; to?: string }, now: Date): { from: string; to: string } {
  const today = istDay(now);
  if ((q.from === undefined) !== (q.to === undefined)) throw new AdReportRangeError('Give both a From and a To date, or neither.');
  const from = q.from ?? addDays(today, -(AD_REPORT_DEFAULT_DAYS - 1));
  const to = q.to ?? today;
  try {
    const [current] = customSurfacesWindow(from, to > today && from <= today ? today : to, now);
    return { from: current.from, to: current.to };
  } catch (e) {
    throw new AdReportRangeError(e instanceof Error ? e.message : 'Invalid date range.');
  }
}

const PREMIUM_NAME = 'WhatsApp Premium Group';

/** The promo pushes of a range, for the report's picker: SENT Compose pushes (not articles) of those IST days, newest first. */
export async function listPromos(portal: string, range: { from: string; to: string }): Promise<PromoPicker> {
  const camps = await prisma.campaign.findMany({
    where: { portal, status: 'SENT', lastSentAt: { gte: istDayBounds(range.from).start, lt: istDayBounds(range.to).end }, url: { startsWith: 'http' } },
    select: { id: true, title: true, url: true, lastSentAt: true },
    orderBy: [{ lastSentAt: 'desc' }, { id: 'desc' }],
    take: 500,
  });
  const promos = camps.flatMap((c) => {
    const kind = pushKindOf(c.url);
    if (!c.lastSentAt || !isPromoKind(kind)) return [];
    return [{ campaignId: c.id, title: c.title, kind: kind as 'course' | 'product' | 'page', pushedAt: c.lastSentAt.toISOString(), pushedTime: istTime(c.lastSentAt), pushedDay: istDay(c.lastSentAt) }];
  });
  return { from: range.from, to: range.to, promos };
}

export async function getAdReport(campaignId: string, range: { from: string; to: string }, now: Date): Promise<AdReport | null> {
  const c = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true, title: true, url: true, lastSentAt: true } });
  const kind = c ? pushKindOf(c.url) : null;
  if (!c || !kind || !isPromoKind(kind)) return null;
  const { from, to } = range;
  const start = istDayBounds(from).start;
  const end = istDayBounds(to).end;

  const [devicePosts, premiumPosts, againDevice, againPremium, clicked, images] = await Promise.all([
    prisma.$queryRaw<{ day: string; deviceId: string; posts: bigint }[]>`
      SELECT ("actedAt" + interval '5 hours 30 minutes')::date::text AS day, "deviceId", COUNT(*)::bigint AS posts
        FROM "WhatsAppDevicePost"
       WHERE "campaignId" = ${campaignId} AND "status" = 'POSTED' AND "actedAt" >= (${start.toISOString()}::timestamptz AT TIME ZONE 'UTC') AND "actedAt" < (${end.toISOString()}::timestamptz AT TIME ZONE 'UTC')
       GROUP BY 1, 2`,
    prisma.$queryRaw<{ day: string; posts: bigint }[]>`
      SELECT ("actedAt" + interval '5 hours 30 minutes')::date::text AS day, COUNT(*)::bigint AS posts
        FROM "WhatsAppGroupPost"
       WHERE "campaignId" = ${campaignId} AND "status" = 'POSTED' AND "actedAt" >= (${start.toISOString()}::timestamptz AT TIME ZONE 'UTC') AND "actedAt" < (${end.toISOString()}::timestamptz AT TIME ZONE 'UTC')
       GROUP BY 1`,
    // "Schedule again" (WhatsApp lists only, Follow-up 5): the marks a list made on a repeat of this push count as posts too
    prisma.whatsAppRepostTarget.findMany({ where: { status: 'POSTED', actedAt: { gte: start, lt: end }, request: { campaignId } }, select: { deviceId: true, actedAt: true } }),
    prisma.whatsAppPremiumTarget.findMany({ where: { status: 'POSTED', actedAt: { gte: start, lt: end }, request: { campaignId } }, select: { actedAt: true } }),
    prisma.whatsAppAdClick.findMany({ where: { campaignId, day: { gte: dayDate(from), lte: dayDate(to) } }, select: { listKey: true, day: true, clicks: true } }),
    promoImageUrls([campaignId]),
  ]);

  // (day|list) → counts
  const cell = new Map<string, { day: string; listKey: string; posts: number; clicks: number }>();
  const touch = (day: string, listKey: string) => {
    const k = `${day}|${listKey}`;
    let x = cell.get(k);
    if (!x) cell.set(k, (x = { day, listKey, posts: 0, clicks: 0 }));
    return x;
  };
  for (const p of devicePosts) touch(p.day, `device:${p.deviceId}`).posts += Number(p.posts);
  for (const p of premiumPosts) touch(p.day, PREMIUM_LIST_KEY).posts += Number(p.posts);
  for (const t of againDevice) if (t.actedAt) touch(istDay(t.actedAt), `device:${t.deviceId}`).posts += 1;
  for (const t of againPremium) if (t.actedAt) touch(istDay(t.actedAt), PREMIUM_LIST_KEY).posts += 1;
  for (const k of clicked) touch(k.day.toISOString().slice(0, 10), k.listKey).clicks += k.clicks;

  const deviceIds = [...new Set([...cell.values()].map((x) => deviceIdOfListKey(x.listKey)).filter((x): x is string => !!x))];
  const devices = deviceIds.length ? await prisma.whatsAppDevice.findMany({ where: { id: { in: deviceIds } }, select: { id: true, name: true } }) : [];
  const nameOfDevice = new Map(devices.map((d) => [d.id, d.name]));
  const nameOf = (listKey: string): string => (listKey === PREMIUM_LIST_KEY ? PREMIUM_NAME : (nameOfDevice.get(deviceIdOfListKey(listKey) ?? '') ?? 'Removed device'));

  const rows: AdReportCell[] = [...cell.values()]
    .filter((x) => x.posts > 0 || x.clicks > 0)
    .map((x) => ({ day: x.day, listKey: x.listKey, list: nameOf(x.listKey), posts: x.posts, clicks: x.clicks }))
    .sort((a, b) => (a.day === b.day ? a.list.localeCompare(b.list) || (a.listKey < b.listKey ? -1 : 1) : a.day < b.day ? -1 : 1));

  const byList = new Map<string, AdReportListRow>();
  const byDayMap = new Map<string, AdReportDayRow>();
  for (let d = from; d <= to; d = addDays(d, 1)) byDayMap.set(d, { day: d, posts: 0, clicks: 0 });
  let posts = 0;
  let clicks = 0;
  for (const x of cell.values()) {
    posts += x.posts;
    clicks += x.clicks;
    const day = byDayMap.get(x.day);
    if (day) {
      day.posts += x.posts;
      day.clicks += x.clicks;
    }
    const row = byList.get(x.listKey) ?? { listKey: x.listKey, name: nameOf(x.listKey), kind: x.listKey === PREMIUM_LIST_KEY ? 'premium' as const : 'device' as const, posts: 0, clicks: 0, clicksPerPost: null };
    row.posts += x.posts;
    row.clicks += x.clicks;
    byList.set(x.listKey, row);
  }
  const lists = [...byList.values()]
    .map((r) => ({ ...r, clicksPerPost: perPost(r.clicks, r.posts) }))
    .filter((r) => r.posts > 0 || r.clicks > 0)
    .sort((a, b) => b.clicks - a.clicks || b.posts - a.posts || a.name.localeCompare(b.name));

  return {
    promo: {
      campaignId: c.id,
      title: c.title,
      kind: kind as 'course' | 'product' | 'page',
      url: c.url,
      pushedAt: c.lastSentAt ? c.lastSentAt.toISOString() : null,
      pushedTime: c.lastSentAt ? istTime(c.lastSentAt) : null,
      imageUrl: images.get(campaignId) ?? null,
    },
    from,
    to,
    days: daysBetween(from, to),
    totals: { posts, clicks, clicksPerPost: perPost(clicks, posts) },
    lists,
    byDay: [...byDayMap.values()],
    rows,
    generatedAt: now.toISOString(),
  };
}

// --- CSV ---------------------------------------------------------------------------------------------------------------------------------------

/** One CSV field: quoted when it holds a comma, quote or line break; a leading `= + - @` (or tab / CR) is neutralised so a spreadsheet never runs it as a formula. */
export function csvField(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** `date,device,posts,clicks` (the "device" column is the list: a device, or WhatsApp Premium Group): one line per day × list with a post or a click (oldest day first), then a Total line. IST dates. CRLF line ends (what spreadsheets expect). */
export function adReportCsv(r: Pick<AdReport, 'rows' | 'totals'>): string {
  const lines = ['date,device,posts,clicks'];
  for (const c of r.rows) lines.push([c.day, csvField(c.list), c.posts, c.clicks].join(','));
  lines.push(['Total', 'All devices', r.totals.posts, r.totals.clicks].join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** The file name of the CSV download: `ad-report-<push short id>-<from>-<to>.csv` (nothing from the push's title, which is free text). */
export const adReportFileName = (campaignId: string, from: string, to: string): string => `ad-report-${campaignId.slice(-8)}-${from}-${to}.csv`;

