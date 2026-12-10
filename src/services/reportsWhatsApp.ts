/**
 * Reports → WhatsApp (brief 2026-12-10-whatsapp-reads-by-device): article views that came in through a WhatsApp link, by the link's
 * utm_campaign — the devices (`whatsapp-abd`, `whatsapp-blue`…), the channel, the premium group, anything else — by day, week or month,
 * and the most-read articles per tag. The contract is `reportsWhatsAppTypes.ts`.
 *
 * WHERE THE NUMBERS COME FROM. The CMS's door V (v1.2) sends, per article per IST day, a `whatsapp_views` map: views in visits whose
 * LANDING utm_source was `taxscan-whatsapp`, keyed by the landing utm_campaign. The cms-views sync stores it as
 * `CmsArticleView.whatsappViews`. This file only READS Postgres (the request path never calls the CMS), like the GA and CMS reads.
 *
 * NULL IS NOT ZERO. `whatsappViews = NULL` means "not counted" (days before 2026-10-15, a day the CMS has not recomputed yet, an old
 * CMS without the field). Such a row adds nothing to any total or to the "all views" denominator, and a bucket with no counted day has
 * `null` cells. `{}` is a counted day with no WhatsApp views: it counts as a day and contributes 0.
 *
 * ONE QUERY FAMILY (all aggregates in SQL, `jsonb_each_text` on the map): per-day counted rows + all views, per-day per-key sums, and
 * the top 10 articles per key. Previous-span totals reuse the same two per-day queries over a wider window.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { istDateKey } from './reports';
import { addDays } from './subscriberSnapshot';
import { customSurfacesWindow } from './surfacesReport';
import { externalIdOfPath } from './reads';
import { titleFromPath } from './readsReport';
import type { WaBucket, WaGroup, WaKeyKind, WaKeyRow, WaNotReady, WaReport, WaTopArticle } from './reportsWhatsAppTypes';

export type { WaReport, WaNotReady } from './reportsWhatsAppTypes';

export const WA_CHANNEL_KEY = 'whatsapp-channel';
export const WA_PREMIUM_KEY = 'whatsapp-premium';
export const WA_OTHER_KEY = 'other';
export const WA_DEFAULT_DAYS = 30;
export const WA_TOP_N = 10;
export const WA_SOURCE_MESSAGE = 'WhatsApp reads come from the CMS feed.';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const TAXSCAN_PAGE_HOST = 'https://www.taxscan.in';

/* ------------------------------------------------------------------ */
/* Request → range + group                                             */
/* ------------------------------------------------------------------ */

export type WaRequest = { from?: string; to?: string; group?: string };
export type WaResolved = { from: string; to: string; group: WaGroup; previous: { from: string; to: string } };
export class WaRequestError extends Error {
  constructor(
    readonly code: 'bad_range' | 'bad_group',
    message: string,
  ) {
    super(message);
  }
}

const isGroup = (g: unknown): g is WaGroup => g === 'day' || g === 'week' || g === 'month';
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * Validates the query exactly like the other custom ranges (`customSurfacesWindow`: format, real calendar day, from ≤ to, not in the
 * future, ≤ 400 days) and returns the span to compare with. Both ends absent = the last 30 IST days. A `to` after today is clamped to
 * today (the future has no data and would only stretch the previous span). Throws `WaRequestError`.
 */
export function resolveWaRequest(q: WaRequest, now: Date = new Date()): WaResolved {
  const today = istDateKey(now);
  if (q.group !== undefined && !isGroup(q.group)) throw new WaRequestError('bad_group', 'group must be day, week or month.');
  const group: WaGroup = isGroup(q.group) ? q.group : 'day';
  if ((q.from === undefined) !== (q.to === undefined)) throw new WaRequestError('bad_range', 'Give both a From and a To date, or neither.');
  let from = q.from ?? addDays(today, -(WA_DEFAULT_DAYS - 1));
  let to = q.to ?? today;
  try {
    const [current, previous] = customSurfacesWindow(from, to > today && from <= today ? today : to, now);
    from = current.from;
    to = current.to;
    return { from, to, group, previous: { from: previous.from, to: previous.to } };
  } catch (e) {
    throw new WaRequestError('bad_range', e instanceof Error ? e.message : 'Invalid date range.');
  }
}

/* ------------------------------------------------------------------ */
/* Buckets                                                             */
/* ------------------------------------------------------------------ */

function mondayOf(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // Sunday = 0
  return addDays(day, -((dow + 6) % 7));
}
function monthEndOf(monthStart: string): string {
  const [y, m] = monthStart.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function fmtDay(day: string, withYear: boolean): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}${withYear ? ` ${y}` : ''}`;
}

/** The bucket a day falls in, unclipped: its key and natural first/last day. */
export function bucketOf(day: string, group: WaGroup): { key: string; start: string; end: string } {
  if (group === 'day') return { key: day, start: day, end: day };
  if (group === 'week') {
    const start = mondayOf(day);
    return { key: start, start, end: addDays(start, 6) };
  }
  const start = `${day.slice(0, 7)}-01`;
  return { key: day.slice(0, 7), start, end: monthEndOf(start) };
}

/** The buckets of [from, to], oldest first, clipped to the range; `counted` = how many of the bucket's days are in `countedDays`. */
export function makeBuckets(from: string, to: string, group: WaGroup, countedDays: ReadonlySet<string>, today: string): WaBucket[] {
  const year = today.slice(0, 4);
  const out: WaBucket[] = [];
  for (let day = from; day <= to; ) {
    const b = bucketOf(day, group);
    const start = b.start < from ? from : b.start;
    const end = b.end > to ? to : b.end;
    let counted = 0;
    for (let d = start; d <= end; d = addDays(d, 1)) if (countedDays.has(d)) counted += 1;
    const days = daysBetween(start, end);
    const sameYear = start.slice(0, 4) === end.slice(0, 4);
    let label: string;
    let title: string;
    if (group === 'day') {
      label = fmtDay(start, start.slice(0, 4) !== year);
      title = fmtDay(start, true);
    } else if (group === 'week') {
      label = fmtDay(b.start, b.start.slice(0, 4) !== year);
      title = `${fmtDay(start, !sameYear)} – ${fmtDay(end, true)}`;
    } else {
      const [y, m] = b.key.split('-').map(Number);
      label = `${MONTHS[m - 1]} ${y}`;
      title = `${MONTHS_LONG[m - 1]} ${y}`;
    }
    out.push({ key: b.key, label, title, start, end, days, counted, partial: end >= today || counted < days });
    day = addDays(end, 1);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Key labels                                                          */
/* ------------------------------------------------------------------ */

export type DeviceNames = ReadonlyMap<string, string>;

/** A CMS key → how it is shown. `whatsapp-<slug>` is a device when one with that slug exists (its name), else the raw slug. */
export function describeKey(key: string, devices: DeviceNames): { label: string; kind: WaKeyKind } {
  if (key === WA_OTHER_KEY) return { label: 'Other / mistyped tags', kind: 'other' };
  if (key === WA_CHANNEL_KEY) return { label: 'WhatsApp Channel', kind: 'channel' };
  if (key === WA_PREMIUM_KEY) return { label: 'WhatsApp Premium Group', kind: 'premium' };
  const slug = key.replace(/^whatsapp-/, '');
  const name = devices.get(slug);
  return name ? { label: name, kind: 'device' } : { label: slug, kind: 'tag' };
}

/* ------------------------------------------------------------------ */
/* The build                                                           */
/* ------------------------------------------------------------------ */

const rate = (n: number, d: number): number => Number((n / d).toFixed(4));

type DayRow = { day: string; views: bigint };
type DayKeyRow = { day: string; key: string; views: bigint };
type TopRow = { key: string; articleId: string; canonicalPath: string; externalId: string | null; views: bigint };

/** Headlines for the top rows: our own Campaign title by the article's path (or its old numeric id), else the slug read as words. */
async function headlinesFor(rows: TopRow[]): Promise<Map<string, string>> {
  const out = new Map<string, string>(); // articleId → Campaign title
  if (rows.length === 0) return out;
  const paths = [...new Set(rows.map((r) => r.canonicalPath))];
  const ids = [...new Set(rows.map((r) => r.externalId).filter((x): x is string => !!x && /^\d{1,18}$/.test(x)))];
  const idRe = ids.length > 0 ? `-(${ids.join('|')})$` : null;
  const camps = await prisma.$queryRaw<{ path: string; title: string }[]>`
    SELECT p AS path, title FROM (
      SELECT regexp_replace(regexp_replace(regexp_replace(url, '^https?://(www\\.)?taxscan\\.in', '', 'i'), '[?#].*$', ''), '/+$', '') AS p, title, "createdAt"
        FROM "Campaign"
       WHERE url ~* '^https?://(www\\.)?taxscan\\.in/' AND title <> ''
    ) c
     WHERE p = ANY(${paths}::text[]) ${idRe ? Prisma.sql`OR p ~ ${idRe}` : Prisma.empty}
     ORDER BY "createdAt" DESC`;
  const byPath = new Map<string, string>();
  const byId = new Map<string, string>();
  for (const c of camps) {
    const title = c.title.trim();
    if (!title) continue;
    if (!byPath.has(c.path)) byPath.set(c.path, title); // newest first: keep the latest title
    const id = externalIdOfPath(c.path);
    if (id && !byId.has(id)) byId.set(id, title);
  }
  for (const r of rows) {
    const t = byPath.get(r.canonicalPath) ?? (r.externalId ? byId.get(r.externalId) : undefined);
    if (t) out.set(r.articleId, t);
  }
  return out;
}

export async function buildWhatsAppReport(opts: { portal: string; request?: WaRequest; now?: Date }): Promise<WaReport | WaNotReady> {
  const now = opts.now ?? new Date();
  const today = istDateKey(now);
  const r = resolveWaRequest(opts.request ?? {}, now);
  const portal = opts.portal;
  const wideFrom = r.previous.from;

  const edge = await prisma.$queryRaw<{ first: string | null; last: string | null }[]>`
    SELECT MIN(date)::text AS first, MAX(date)::text AS last FROM "CmsArticleView" WHERE portal = ${portal} AND "whatsappViews" IS NOT NULL`;
  const countedFrom = edge[0]?.first ?? null;
  if (!countedFrom) {
    return { ready: false, reason: 'no_data', message: 'The CMS has not sent any WhatsApp counts yet — check back after the next sync.' };
  }

  // Counted days with all their article views (the "all views" denominator), and the per-day per-key sums, over previous + current.
  const dayRows = await prisma.$queryRaw<DayRow[]>`
    SELECT date::text AS day, SUM(views)::bigint AS views FROM "CmsArticleView"
     WHERE portal = ${portal} AND "whatsappViews" IS NOT NULL AND date >= ${wideFrom}::date AND date <= ${r.to}::date
     GROUP BY date`;
  const keyRows = await prisma.$queryRaw<DayKeyRow[]>`
    SELECT v.date::text AS day, kv.key AS key, SUM(kv.value::bigint)::bigint AS views
      FROM "CmsArticleView" v, jsonb_each_text(v."whatsappViews") AS kv
     WHERE v.portal = ${portal} AND v."whatsappViews" IS NOT NULL AND v.date >= ${wideFrom}::date AND v.date <= ${r.to}::date
     GROUP BY v.date, kv.key`;
  const topRows = await prisma.$queryRaw<TopRow[]>`
    WITH per AS (
      SELECT kv.key AS key, v."articleId" AS "articleId",
             (array_agg(v."canonicalPath" ORDER BY v.date DESC))[1] AS "canonicalPath",
             (array_agg(v."externalId" ORDER BY v.date DESC))[1] AS "externalId",
             SUM(kv.value::bigint)::bigint AS views
        FROM "CmsArticleView" v, jsonb_each_text(v."whatsappViews") AS kv
       WHERE v.portal = ${portal} AND v."whatsappViews" IS NOT NULL AND v.date >= ${r.from}::date AND v.date <= ${r.to}::date
       GROUP BY kv.key, v."articleId"
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY key ORDER BY views DESC, "articleId") AS rn FROM per WHERE views > 0
    )
    SELECT key, "articleId", "canonicalPath", "externalId", views FROM ranked WHERE rn <= ${WA_TOP_N} ORDER BY key, rn`;
  const devices = await prisma.whatsAppDevice.findMany({ select: { slug: true, name: true } });
  const deviceNames: DeviceNames = new Map(devices.map((d) => [d.slug, d.name]));

  const countedDays = new Set(dayRows.map((d) => d.day));
  const inCurrent = (day: string) => day >= r.from && day <= r.to;
  const inPrevious = (day: string) => day >= r.previous.from && day <= r.previous.to;
  const buckets = makeBuckets(r.from, r.to, r.group, countedDays, today);
  const bucketIndex = new Map<string, number>();
  buckets.forEach((b, i) => {
    for (let d = b.start; d <= b.end; d = addDays(d, 1)) bucketIndex.set(d, i);
  });

  let allViews = 0;
  let countedCurrent = 0;
  let countedPrevious = 0;
  for (const d of dayRows) {
    if (inCurrent(d.day)) {
      allViews += Number(d.views);
      countedCurrent += 1;
    } else if (inPrevious(d.day)) countedPrevious += 1;
  }

  type Acc = { total: number; previous: number; cells: number[] };
  const acc = new Map<string, Acc>();
  for (const k of keyRows) {
    const a = acc.get(k.key) ?? { total: 0, previous: 0, cells: buckets.map(() => 0) };
    const v = Number(k.views);
    if (inCurrent(k.day)) {
      a.total += v;
      const bi = bucketIndex.get(k.day);
      if (bi !== undefined) a.cells[bi] += v;
    } else if (inPrevious(k.day)) a.previous += v;
    acc.set(k.key, a);
  }

  const headlines = await headlinesFor(topRows);
  const topByKey = new Map<string, WaTopArticle[]>();
  for (const t of topRows) {
    const list = topByKey.get(t.key) ?? [];
    const fromCampaign = headlines.has(t.articleId);
    list.push({
      path: t.canonicalPath,
      url: `${TAXSCAN_PAGE_HOST}${t.canonicalPath}`,
      headline: headlines.get(t.articleId) ?? titleFromPath(t.canonicalPath),
      fromCampaign,
      views: Number(t.views),
    });
    topByKey.set(t.key, list);
  }

  const previousKnown = countedPrevious > 0;
  const whatsapp = [...acc.values()].reduce((s, a) => s + a.total, 0);
  const previousTotal = previousKnown ? [...acc.values()].reduce((s, a) => s + a.previous, 0) : null;

  const keys: WaKeyRow[] = [...acc.entries()]
    .filter(([, a]) => a.total > 0)
    .map(([key, a]) => {
      const d = describeKey(key, deviceNames);
      const previous = previousKnown ? a.previous : null;
      return {
        key,
        label: d.label,
        kind: d.kind,
        total: a.total,
        previous,
        change: previous === null ? null : a.total - previous,
        shareOfAll: allViews > 0 ? rate(a.total, allViews) : null,
        shareOfWhatsApp: whatsapp > 0 ? rate(a.total, whatsapp) : null,
        cells: a.cells.map((v, i) => (buckets[i].counted === 0 ? null : v)),
        top: topByKey.get(key) ?? [],
      };
    })
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

  const change = previousTotal === null ? null : whatsapp - previousTotal;
  return {
    ready: true,
    source: 'cms',
    group: r.group,
    from: r.from,
    to: r.to,
    buckets,
    keys,
    totals: {
      whatsapp,
      allViews: countedCurrent > 0 ? allViews : null,
      shareOfAll: countedCurrent > 0 && allViews > 0 ? rate(whatsapp, allViews) : null,
      previous: previousTotal,
      change,
      changePct: previousTotal !== null && previousTotal > 0 && change !== null ? rate(change, previousTotal) : null,
    },
    compare: { from: r.previous.from, to: r.previous.to, days: daysBetween(r.previous.from, r.previous.to), counted: countedPrevious },
    days: daysBetween(r.from, r.to),
    counted: countedCurrent,
    countedFrom,
    countedThrough: edge[0]?.last ?? null,
    generatedAt: now.toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* Cache + the route's entry point                                     */
/* ------------------------------------------------------------------ */

// Same 60 s cache as /api/reports (REPORTS_CACHE_TTL_MS overrides, 0 disables, and it is 0 under NODE_ENV=test so suites see fresh data).
let cache: Record<string, { at: number; data: WaReport | WaNotReady }> = {};
function defaultTtlMs(): number {
  const raw = process.env.REPORTS_CACHE_TTL_MS;
  if (raw !== undefined && raw !== '') return Number(raw);
  return process.env.NODE_ENV === 'test' ? 0 : 60_000;
}
/** Test hook — clears the in-process cache. */
export function __resetWhatsAppCache(): void {
  cache = {};
}

/**
 * The route's function. `READS_SOURCE` other than `cms` answers `{ready:false, reason:'source'}` (the tab shows the plain line);
 * a bad range/group throws `WaRequestError` (the route answers 400). Never calls the CMS.
 */
export async function getWhatsAppReport(
  opts: { portal: string; request?: WaRequest },
  cfg: { ttlMs?: number; now?: Date; source?: string } = {},
): Promise<WaReport | WaNotReady> {
  const now = cfg.now ?? new Date();
  const r = resolveWaRequest(opts.request ?? {}, now); // validates first, so a bad range is a 400 under any source
  if ((cfg.source ?? env.cmsViews.source) !== 'cms') return { ready: false, reason: 'source', message: WA_SOURCE_MESSAGE };
  const ttlMs = cfg.ttlMs ?? defaultTtlMs();
  if (ttlMs <= 0) return buildWhatsAppReport({ portal: opts.portal, request: { from: r.from, to: r.to, group: r.group }, now });

  const t = now.getTime();
  const key = `${opts.portal}:${istDateKey(now)}:${r.from}..${r.to}:${r.group}`;
  const hit = cache[key];
  if (hit && t - hit.at < ttlMs) return hit.data;
  const data = await buildWhatsAppReport({ portal: opts.portal, request: { from: r.from, to: r.to, group: r.group }, now });
  for (const k of Object.keys(cache)) if (t - cache[k].at >= ttlMs) delete cache[k]; // custom ranges mint a key each — drop dead ones
  cache[key] = { at: t, data };
  return data;
}
