import { prisma } from '../lib/prisma';
import { env } from '../lib/env';
import { readsPath, readsForPaths } from './reads';
import { safeErrorLog } from '../lib/httpErrors';
import { articleKey } from './reports';
import { isPublicArticleCampaign } from './social/publicCampaign';
import { isAllPushesCampaign, newRuleFrom, pushKey } from './social/allPushes';
import { PAGE_TAXSCAN, pageAllPushesFrom, portalPages } from './linkedin/pages';
import { PAGE_TAXSCAN as FB_PAGE_TAXSCAN, PORTAL_TO_PAGE as FB_PORTAL_TO_PAGE, postUrlOf as fbPostUrlOf } from './facebook/pages';
import { istDay } from './whatsapp/queue';
import { socialImageUrl } from './social/picture';
import { PAGE_PAUSED } from './social/pause';
import { COMPOSE_SKIP, WHATSAPP_SKIP_KEY, facebookSkipKey, isComposeSkipped, linkedinSkipKey, telegramSkipKey } from './social/pages';
import { PAGE_TAXSCAN as TG_PAGE_TAXSCAN, PORTAL_TO_PAGE as TG_PORTAL_TO_PAGE, messageUrlOf as tgMessageUrlOf, telegramConfig } from './telegram/pages';
import { scheduleInterval } from '../lib/lifecycle';

const IST_OFFSET_MIN = 5 * 60 + 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function istDateString(d: Date): string {
  const ist = new Date(d.getTime() + IST_OFFSET_MIN * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function startOfDayIST(d: Date): Date {
  const ist = new Date(d.getTime() + IST_OFFSET_MIN * 60 * 1000);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - IST_OFFSET_MIN * 60 * 1000);
}

export type GrowthPoint = { date: string; newSubscribers: number };
export type CampaignCreator = {
  id: string;
  email: string;
  role: 'ADMIN' | 'PUBLISHER';
} | null;
/**
 * Where an article went besides the push (brief 2026-11-02-social-menu-channels-nudge). `null` = not applicable: the channel's
 * switch is off, or the row isn't eligible (not SENT, not a public taxscan article, test-segment-only, other portal; for
 * LinkedIn also pushed before LINKEDIN_POST_FROM).
 */
export type CampaignChannels = {
  whatsapp: 'TODO' | 'POSTED' | 'SKIPPED' | null;
  /** The TAXSCAN LinkedIn page's status, always: the Academy page (brief 2026-11-04-linkedin-academy-page) has no mark of its own. */
  linkedin: 'PENDING' | 'POSTED' | 'FAILED' | 'SKIPPED' | null;
  /** Only present while FACEBOOK_POSTING_ENABLED (the payload is unchanged when it is off). Same meaning as `linkedin`. */
  facebook?: 'PENDING' | 'POSTED' | 'FAILED' | 'SKIPPED' | null;
  /** Only present while the Telegram channel is ACTIVE (brief 2026-11-09-telegram-channel). Same meaning as `facebook`. */
  telegram?: 'PENDING' | 'POSTED' | 'FAILED' | 'SKIPPED' | null;
};
/** The words behind a mark's tooltip; only present where there is something to say. */
export type CampaignChannelDetails = {
  /** `skipReason: 'compose_skip'` (brief 2026-11-09-compose-skip-pages): the sender unticked this channel on Compose; the mark is SKIPPED. */
  whatsapp?: { by: string | null; at: string; skipReason?: typeof COMPOSE_SKIP | typeof PAGE_PAUSED };
  linkedin?: { error: string | null; at: string | null; postUrl: string | null; skipReason?: typeof COMPOSE_SKIP | typeof PAGE_PAUSED };
  facebook?: { error: string | null; at: string | null; postUrl: string | null; skipReason?: typeof COMPOSE_SKIP | typeof PAGE_PAUSED };
  telegram?: { error: string | null; at: string | null; postUrl: string | null; skipReason?: typeof COMPOSE_SKIP | typeof PAGE_PAUSED };
};

export type CampaignStat = {
  /** Only from listCampaigns (the campaign details): the stored link, without our UTMs. */
  url?: string;
  /** 'dead_link' on a scheduled push that was not sent because its page was gone. */
  notSentReason?: string;
  id: string;
  title: string;
  status: string;
  sent: number;
  clicked: number;
  failed: number;
  ctr: number | null;
  deliveryRate: number | null;
  createdAt: string;
  /** When the push actually fired (earliest SENT event); null until sent. */
  sentAt: string | null;
  scheduledAt: string | null;
  createdByUserId: string | null;
  createdBy: CampaignCreator;
  /**
   * Article pageviews from ArticleReadStat (GA, all traffic) summed over the
   * synced days, joined by taxscan.in URL path. null = no data (non-taxscan
   * URL, or the article predates read tracking) — distinct from a real 0.
   * Only set by listCampaigns (the /campaigns page); absent on the dashboard.
   */
  reads?: number | null;
  /**
   * The subset of reads from a push: GA's push-attributed sessions, or the CMS's `push_views`.
   * null = unknown / no data (the CMS records no source before 2026-10-15), never a silent 0.
   */
  pushReads?: number | null;
  /** Only with READS_SOURCE=cms: which source(s) the numbers came from (absent otherwise: the payload is unchanged). */
  readsFrom?: ('ga' | 'cms')[];
  /** Only from listCampaigns, and only when WhatsApp or LinkedIn is switched on. */
  channels?: CampaignChannels;
  channelDetails?: CampaignChannelDetails;
  /** The IST day (YYYY-MM-DD) of this push, for the link from a channel mark to that channel's screen. */
  channelDay?: string | null;
};

export type SubscriberSource =
  | 'soft-prompt'
  | 'recapture'
  | 'pushsubscriptionchange'
  | 'import';

export type Metrics = {
  activeSubscribers: number;
  growth: GrowthPoint[];
  funnel: { promptShown: number; promptAccepted: number; subscribed: number };
  unsubscribeRate: number | null;
  optInRate: number | null;
  deliveryRate: number | null;
  totals: { sent: number; clicked: number; expired: number; failed: number };
  subscribersBySource: Record<SubscriberSource, number>;
  campaigns: CampaignStat[];
};

const KNOWN_SOURCES: SubscriberSource[] = [
  'soft-prompt',
  'recapture',
  'pushsubscriptionchange',
  'import',
];

// Shared select for the campaign-row shape both buildMetrics (dashboard
// "Recent campaigns") and listCampaigns (the /campaigns page) return.
const campaignSelect = {
  id: true,
  title: true,
  url: true,
  status: true,
  // why a push was not sent ('dead_link'), for the campaign details
  notSentReason: true,
  createdAt: true,
  scheduledAt: true,
  createdByUserId: true,
  createdBy: { select: { id: true, email: true, role: true } },
  // the social channels' eligibility (listCampaigns' Channels column)
  portal: true,
  target: true,
  lastSentAt: true,
  // the Compose picture (brief 2026-11-08-social-picture): `pictureUrl` on the row, for downloading it
  socialImageId: true,
  // the social pages the sender unticked on Compose (brief 2026-11-09-compose-skip-pages): the Channels marks read SKIPPED from it
  socialSkip: true,
} as const;

// ---- Per-campaign stats: rolled-up + live ----
//
// The retention sweeper (src/sweepers/eventRetention.ts) folds old Event rows
// into Campaign.rolled* and deletes them. So a campaign's sent/clicked/failed
// is ALWAYS `rolled + a live count of whatever rows remain`, and sentAt is the
// earlier of the rolled first-sent and the live minimum. Recent campaigns have
// rolled = 0 and are entirely live; old ones are entirely rolled; the maths is
// the same either way. This is the single place that rule is implemented —
// both the Dashboard and the Campaigns list call it.
export type CampaignCounts = { sent: number; clicked: number; failed: number; sentAt: Date | null };

export async function campaignStats(ids: string[]): Promise<Map<string, CampaignCounts>> {
  const out = new Map<string, CampaignCounts>();
  if (ids.length === 0) return out;

  const [rolled, live] = await Promise.all([
    prisma.campaign.findMany({
      where: { id: { in: ids } },
      select: { id: true, rolledSent: true, rolledClicked: true, rolledFailed: true, rolledFirstSentAt: true },
    }),
    prisma.event.groupBy({
      by: ['campaignId', 'type'],
      where: { campaignId: { in: ids }, type: { in: ['SENT', 'CLICKED', 'FAILED'] } },
      _count: { _all: true },
      _min: { createdAt: true },
    }),
  ]);

  for (const c of rolled) {
    out.set(c.id, { sent: c.rolledSent, clicked: c.rolledClicked, failed: c.rolledFailed, sentAt: c.rolledFirstSentAt });
  }
  for (const row of live) {
    if (!row.campaignId) continue;
    const c = out.get(row.campaignId) ?? { sent: 0, clicked: 0, failed: 0, sentAt: null };
    if (row.type === 'SENT') {
      c.sent += row._count._all;
      const liveMin = row._min.createdAt;
      if (liveMin && (!c.sentAt || liveMin < c.sentAt)) c.sentAt = liveMin;
    } else if (row.type === 'CLICKED') c.clicked += row._count._all;
    else if (row.type === 'FAILED') c.failed += row._count._all;
    out.set(row.campaignId, c);
  }
  return out;
}

// ---- Lifetime aggregates, refreshed in the background ----
//
// Two of the dashboard's numbers need EVERY row of Event: the lifetime
// sent/clicked/failed/prompt counts (a groupBy on type) and subscribers-by-
// source (a JSONB scan over SUBSCRIBED). Event is 6.4M rows and grows ~75k a
// day, Postgres has a 128 MB buffer cache, and the nightly jobs evict the
// index — so the first Dashboard load each morning read 58 MB from disk and
// took 6-7 s, while the same scan warm took 370 ms (measured 2026-09-22).
//
// These totals change slowly and are read as round numbers, so they are
// computed here on a timer and served from memory. The request path never
// waits for them once the first refresh has landed — the same invariant the
// GA and Search Console syncs follow: crons do the expensive work, requests
// read the result. Everything that must be live (active subscribers, growth,
// recent campaigns) stays on the request path; all of it is indexed and cheap.
//
// Single-instance (in-memory), like the metrics cache below. Under NODE_ENV=test
// the warmer is never started, so tests always compute inline and see fresh
// counts.
export type HeavyAggregates = {
  byType: Map<string, number>;
  bySource: Map<string, number>;
  computedAt: Date;
};

let heavyCache: HeavyAggregates | null = null;
let heavyInFlight: Promise<HeavyAggregates> | null = null;
let heavyTimer: NodeJS.Timeout | null = null;

async function computeHeavyAggregates(): Promise<HeavyAggregates> {
  const [eventTypeCounts, rollups, subscribedBySource] = await Promise.all([
    prisma.event.groupBy({ by: ['type'], _count: { _all: true } }),
    // Rows the retention sweeper has already deleted. Lifetime = these + live.
    prisma.eventRollup.findMany({ select: { type: true, count: true } }),
    // One grouped scan replaces five separate JSONB event.count queries.
    // Static SQL, no user input — not an injection surface. COUNT(*) comes
    // back as bigint, so coerce with Number() below.
    prisma.$queryRaw<Array<{ source: string | null; count: bigint }>>`
      SELECT meta->>'source' AS source, COUNT(*)::bigint AS count
      FROM "Event"
      WHERE type = 'SUBSCRIBED'
      GROUP BY meta->>'source'
    `,
  ]);
  const byType = new Map<string, number>();
  for (const row of eventTypeCounts) byType.set(row.type, row._count._all);
  for (const r of rollups) byType.set(r.type, (byType.get(r.type) ?? 0) + r.count);
  const bySource = new Map<string, number>();
  for (const row of subscribedBySource) bySource.set(row.source ?? '', Number(row.count));
  return { byType, bySource, computedAt: new Date() };
}

/** Recomputes and stores; concurrent callers share the one in-flight run. */
async function refreshHeavyAggregates(): Promise<HeavyAggregates> {
  if (heavyInFlight) return heavyInFlight;
  heavyInFlight = computeHeavyAggregates()
    .then((h) => {
      heavyCache = h;
      return h;
    })
    .finally(() => {
      heavyInFlight = null;
    });
  return heavyInFlight;
}

/**
 * The cached aggregates when the warmer has produced them; otherwise the
 * in-flight refresh if one is running; otherwise an inline computation. Only
 * the warmer writes the cache, so a process that never starts it (tests, a
 * one-off script) behaves exactly as before: fresh numbers, every call.
 */
async function getHeavyAggregates(): Promise<HeavyAggregates> {
  if (heavyCache) return heavyCache;
  if (heavyInFlight) return heavyInFlight;
  return computeHeavyAggregates();
}

function heavyRefreshMs(): number {
  const raw = process.env.METRICS_HEAVY_REFRESH_MS;
  if (raw !== undefined && raw !== '') return Number(raw);
  return 5 * 60 * 1000;
}

/**
 * Starts the background refresh: one pass immediately (so the first Dashboard
 * load after a deploy is fast, not merely the second) and then every
 * METRICS_HEAVY_REFRESH_MS (default 5 min; 0 disables and every request
 * computes inline, i.e. the pre-2026-09-22 behaviour).
 */
export function startMetricsWarmer(): void {
  const every = heavyRefreshMs();
  if (every <= 0) {
    // eslint-disable-next-line no-console
    console.log('[metrics] warmer disabled (METRICS_HEAVY_REFRESH_MS=0) — totals computed per request');
    return;
  }
  if (heavyTimer) return;
  const run = () =>
    refreshHeavyAggregates().catch((e) => {
      // Keep serving the last good numbers; a failed refresh must never take
      // the Dashboard down, and the next tick retries.
      // eslint-disable-next-line no-console
      console.error('[metrics] lifetime aggregate refresh failed (serving previous values)', safeErrorLog(e, { stack: true }));
    });
  void run();
  heavyTimer = scheduleInterval(run, every);
  heavyTimer.unref();
  // eslint-disable-next-line no-console
  console.log(`[metrics] warmer scheduled every ${Math.round(every / 1000)}s`);
}

/** Test hook — drops cached aggregates and stops the timer. */
export function __resetHeavyAggregates(): void {
  heavyCache = null;
  heavyInFlight = null;
  if (heavyTimer) {
    clearInterval(heavyTimer);
    heavyTimer = null;
  }
}

export async function buildMetrics(now: Date = new Date()): Promise<Metrics> {
  const today = startOfDayIST(now);
  const windowStart = new Date(today.getTime() - 29 * MS_PER_DAY);
  // "Recent campaigns" on the dashboard is sorted by PUSH time, but a query
  // ordered by CAPTURE time (createdAt) misses campaigns pushed recently yet
  // captured earlier — which is routine here: the pacer sends oldest-published
  // first, and morning backfill + manual Push-now replay older drafts, while
  // captures (~30-50/day) outpace sends (<=20/day). So alongside the newest
  // captures we also pull the most-recently-pushed campaigns and union them in
  // below. Bound the SENT scan to the last 7 days — older isn't "recent".
  const pushedSince = new Date(today.getTime() - 7 * MS_PER_DAY);

  // Wave 1: the LIVE queries, in parallel. Every one of these is bounded and
  // indexed (a status groupBy on ~10k subscribers, a 30-day window, the newest
  // 20 captures, SENT events from the last 7 days). The two whole-of-Event
  // aggregates that used to sit in this list are served from the background
  // warmer above — see the note there for the 6-second morning load that
  // moved them out.
  const [
    subscriberStatusCounts,
    recentSubs,
    heavy,
    recentlyCaptured,
    recentlyPushedGroups,
  ] = await Promise.all([
      prisma.subscriber.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.subscriber.findMany({
        where: { createdAt: { gte: windowStart } },
        select: { createdAt: true },
      }),
      getHeavyAggregates(),
      prisma.campaign.findMany({
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: campaignSelect,
      }),
      // The most-recently-pushed campaigns, newest first. Unioned with the
      // newest captures below so push-ordered "Recent campaigns" never drops a
      // recently-sent-but-older-captured item. Reads Campaign.lastSentAt (10
      // indexed rows) — it used to group every SENT Event of the past week
      // (~460k rows, ~72 MB), which was the slow first Dashboard load.
      prisma.campaign.findMany({
        where: { lastSentAt: { gte: pushedSince } },
        orderBy: { lastSentAt: 'desc' },
        take: 10,
        select: { id: true },
      }),
    ]);

  // Union: newest captures (keeps not-yet-sent drafts visible) + the
  // most-recently-pushed campaigns that fell outside that capture window.
  const capturedIds = new Set(recentlyCaptured.map((c) => c.id));
  const missingPushedIds = recentlyPushedGroups
    .map((g) => g.id)
    .filter((id) => !capturedIds.has(id));
  const extraPushed = missingPushedIds.length
    ? await prisma.campaign.findMany({
        where: { id: { in: missingPushedIds } },
        select: campaignSelect,
      })
    : [];
  const recentCampaigns = [...recentlyCaptured, ...extraPushed];

  const statusCount = new Map<string, number>();
  for (const row of subscriberStatusCounts) statusCount.set(row.status, row._count._all);
  const activeSubscribers = statusCount.get('ACTIVE') ?? 0;
  const expiredSubscribers = statusCount.get('EXPIRED') ?? 0;

  // Per-source SUBSCRIBED counts. Funnel `subscribed` is scoped to the
  // soft-prompt path so it lines up with PROMPT_SHOWN / PROMPT_ACCEPTED;
  // recapture / pushsubscriptionchange SUBSCRIBED events never see the prompt.
  const sourceCount = heavy.bySource;
  const softPromptSubscribed = sourceCount.get('soft-prompt') ?? 0;

  // 30-day growth bucketed by IST date.
  const buckets = new Map<string, number>();
  for (let i = 29; i >= 0; i--) {
    const d = new Date(today.getTime() - i * MS_PER_DAY);
    buckets.set(istDateString(d), 0);
  }
  for (const s of recentSubs) {
    const key = istDateString(s.createdAt);
    if (buckets.has(key)) buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
  const growth: GrowthPoint[] = Array.from(buckets, ([date, newSubscribers]) => ({
    date,
    newSubscribers,
  }));

  const byType = heavy.byType;
  const promptShown = byType.get('PROMPT_SHOWN') ?? 0;
  const promptAccepted = byType.get('PROMPT_ACCEPTED') ?? 0;
  const totalSubscribed = byType.get('SUBSCRIBED') ?? 0;
  const unsubscribed = byType.get('UNSUBSCRIBED') ?? 0;
  const sentEventCount = byType.get('SENT') ?? 0;
  const clickedEventCount = byType.get('CLICKED') ?? 0;
  const failedEventCount = byType.get('FAILED') ?? 0;
  // Unsubscribe rate uses the total subscribed denominator (any user, any source,
  // can unsubscribe — the rate is a measure of churn against the whole base).
  const unsubscribeRate = totalSubscribed > 0 ? unsubscribed / totalSubscribed : null;

  // Per-campaign sent/clicked/failed — rolled-up + live, see campaignStats().
  const stats = await campaignStats(recentCampaigns.map((c) => c.id));

  const campaigns: CampaignStat[] = recentCampaigns.map((c) => {
    const { sent, clicked, failed, sentAt } = stats.get(c.id) ?? { sent: 0, clicked: 0, failed: 0, sentAt: null };
    return {
      id: c.id,
      title: c.title,
      status: c.status,
      sent,
      clicked,
      failed,
      ctr: sent > 0 ? clicked / sent : null,
      deliveryRate: sent + failed > 0 ? sent / (sent + failed) : null,
      createdAt: c.createdAt.toISOString(),
      sentAt: sentAt?.toISOString() ?? null,
      scheduledAt: c.scheduledAt ? c.scheduledAt.toISOString() : null,
      createdByUserId: c.createdByUserId,
      createdBy: c.createdBy
        ? { id: c.createdBy.id, email: c.createdBy.email, role: c.createdBy.role }
        : null,
    };
  });

  const optInRate = promptShown > 0 ? promptAccepted / promptShown : null;
  const deliveryRate =
    sentEventCount + failedEventCount > 0
      ? sentEventCount / (sentEventCount + failedEventCount)
      : null;

  const subscribersBySource = Object.fromEntries(
    KNOWN_SOURCES.map((s) => [s, sourceCount.get(s) ?? 0]),
  ) as Record<SubscriberSource, number>;

  return {
    activeSubscribers,
    growth,
    funnel: { promptShown, promptAccepted, subscribed: softPromptSubscribed },
    unsubscribeRate,
    optInRate,
    deliveryRate,
    totals: {
      sent: sentEventCount,
      clicked: clickedEventCount,
      expired: expiredSubscribers,
      failed: failedEventCount,
    },
    subscribersBySource,
    campaigns,
  };
}

// ---- Short-TTL cache for /api/metrics ----
//
// The dashboard polls /api/metrics on open and on every "refresh" click; the
// data does not need to be fresh to the second. A small in-process cache makes
// repeat loads instant and shields Postgres from redundant aggregation —
// important post-go-live, when the Event table (a row per SENT/CLICKED/FAILED)
// grows fast. Single-instance only (in-memory); revisit if we scale out.
//
// TTL is read per-call from METRICS_CACHE_TTL_MS (default 20s; 0 disables).
// It defaults to 0 under NODE_ENV=test so suites that assert on /api/metrics
// always see freshly-computed values.
let metricsCache: { at: number; data: Metrics } | null = null;

function defaultMetricsTtlMs(): number {
  const raw = process.env.METRICS_CACHE_TTL_MS;
  if (raw !== undefined && raw !== '') return Number(raw);
  return process.env.NODE_ENV === 'test' ? 0 : 20_000;
}

/** Test hook — clears the in-process metrics cache. */
export function __resetMetricsCache(): void {
  metricsCache = null;
}

/**
 * Cached wrapper around buildMetrics. Returns the cached payload when it is
 * younger than the TTL, otherwise recomputes and refreshes the cache. The
 * route handler uses this; call buildMetrics directly for an uncached read.
 */
export async function getMetrics(
  now: Date = new Date(),
  opts: { ttlMs?: number; builder?: (now: Date) => Promise<Metrics> } = {},
): Promise<Metrics> {
  const ttlMs = opts.ttlMs ?? defaultMetricsTtlMs();
  const build = opts.builder ?? buildMetrics;
  if (ttlMs <= 0) return build(now);

  const t = now.getTime();
  if (metricsCache && t - metricsCache.at < ttlMs) {
    return metricsCache.data;
  }
  const data = await build(now);
  metricsCache = { at: t, data };
  return data;
}

// readsPath / readsByPath live in ./reads (the one reads implementation); re-exported so existing importers are unchanged.
export { readsPath, readsByPath } from './reads';

export async function listCampaigns(
  limit = 50,
  opts: { createdByUserId?: string } = {},
): Promise<CampaignStat[]> {
  const userFilter = opts.createdByUserId ? { createdByUserId: opts.createdByUserId } : {};
  const captured = await prisma.campaign.findMany({
    where: opts.createdByUserId ? userFilter : undefined,
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: campaignSelect,
  });

  // Same capture-vs-push fix as the dashboard: a campaign pushed recently but
  // captured outside the newest-`limit` window (a long-deferred draft, or a
  // manual Push-now of an older item) would otherwise be absent from this
  // push-sortable list. Union in the most-recently-pushed campaigns (last 14
  // days). The extra fetch carries the same "mine" filter, so the scoped view
  // stays scoped. (Single-user views are usually fully covered by the window
  // already; this matters most for the unfiltered, pacer-dominated list.)
  const capturedIds = new Set(captured.map((c) => c.id));
  const pushedSince = new Date(Date.now() - 14 * MS_PER_DAY);
  // Campaign.lastSentAt, not a groupBy over two weeks of SENT Events (~900k
  // rows) — see the schema note.
  const recentlyPushed = await prisma.campaign.findMany({
    where: { lastSentAt: { gte: pushedSince } },
    orderBy: { lastSentAt: 'desc' },
    take: 50,
    select: { id: true },
  });
  const missingPushedIds = recentlyPushed
    .map((g) => g.id)
    .filter((id) => !capturedIds.has(id));
  const extra = missingPushedIds.length
    ? await prisma.campaign.findMany({
        where: { id: { in: missingPushedIds }, ...userFilter },
        select: campaignSelect,
      })
    : [];
  const campaigns = [...captured, ...extra];
  if (campaigns.length === 0) return [];

  const ids = campaigns.map((c) => c.id);
  const pathByCampaign = new Map<string, string | null>(
    campaigns.map((c) => [c.id, readsPath(c.url)]),
  );
  const uniquePaths = [
    ...new Set([...pathByCampaign.values()].filter((p): p is string => p !== null)),
  ];
  // Per-campaign sent/clicked/failed — rolled-up + live, see campaignStats().
  // Reads: the one reads module (GA only by default; the CMS from READS_CMS_FROM with READS_SOURCE=cms).
  const cmsMode = env.cmsViews.source === 'cms';
  const [stats, reads] = await Promise.all([campaignStats(ids), readsForPaths(uniquePaths, { portal: env.rss.portal })]);
  const channels = await channelsFor(campaigns);
  const pictures = await pictureUrlsFor(campaigns);
  return campaigns.map((c) => {
    const { sent, clicked, failed, sentAt } = stats.get(c.id) ?? { sent: 0, clicked: 0, failed: 0, sentAt: null };
    const path = pathByCampaign.get(c.id);
    const r = path ? reads.get(path) : undefined;
    return {
      id: c.id,
      title: c.title,
      url: c.url,
      status: c.status,
      ...(c.notSentReason ? { notSentReason: c.notSentReason } : {}),
      sent,
      clicked,
      failed,
      ctr: sent > 0 ? clicked / sent : null,
      deliveryRate: sent + failed > 0 ? sent / (sent + failed) : null,
      createdAt: c.createdAt.toISOString(),
      sentAt: sentAt?.toISOString() ?? null,
      scheduledAt: c.scheduledAt ? c.scheduledAt.toISOString() : null,
      createdByUserId: c.createdByUserId,
      createdBy: c.createdBy
        ? { id: c.createdBy.id, email: c.createdBy.email, role: c.createdBy.role }
        : null,
      reads: r ? r.views : null,
      pushReads: r ? r.pushViews : null,
      ...(cmsMode && r ? { readsFrom: [...(r.usedGa ? (['ga'] as const) : []), ...(r.usedCms ? (['cms'] as const) : [])] } : {}),
      ...(channels ? channels.get(c.id) ?? {} : {}),
      ...(pictures.has(c.id) ? { pictureUrl: pictures.get(c.id) } : {}),
    };
  });
}

/**
 * Campaign id → the public URL of its Compose picture (SOCIAL_PICTURE_ENABLED on, picture still stored). One query; empty when off.
 * Read by the Campaigns screen's "Download picture" link (brief 2026-11-08-social-picture).
 */
async function pictureUrlsFor(campaigns: { id: string; socialImageId: string | null }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!env.social.pictureEnabled) return out;
  const ids = [...new Set(campaigns.map((c) => c.socialImageId).filter((x): x is string => !!x))];
  if (ids.length === 0) return out;
  const rows = await prisma.socialImage.findMany({ where: { id: { in: ids } }, select: { id: true, mime: true } });
  const url = new Map(rows.map((r) => [r.id, socialImageUrl(r)]));
  for (const c of campaigns) {
    const u = c.socialImageId ? url.get(c.socialImageId) : undefined;
    if (u) out.set(c.id, u);
  }
  return out;
}

/**
 * The Channels column: per campaign, where its article went on WhatsApp and LinkedIn. ONE batched query per channel for
 * the whole page (`articleKey IN (…)`), never one per row, and nothing from Event. A re-push shares its article's marks.
 * Returns null when neither channel is switched on (the payload is then unchanged).
 *
 * EVERY PUSH POSTS (brief 2026-11-04-academy-store-posts): a push at or after a channel's all-pushes time is its own post there (an
 * article, a course or a product; a repeat is another post), so its mark is the status of ITS OWN row (`push:<id>:<ms>`), read through
 * the same two batched queries (those keys join the lists). A push before the time, and every push while the time is unset, keeps
 * today's article mark; with the variables unset nothing here differs from before. WhatsApp never changes (article keys only).
 */
async function channelsFor(
  campaigns: { id: string; url: string; status: string; portal: string; target: unknown; lastSentAt: Date | null; socialSkip?: string[] | null }[],
): Promise<Map<string, { channels: CampaignChannels; channelDetails: CampaignChannelDetails; channelDay: string | null }> | null> {
  const waOn = env.whatsapp.queueEnabled;
  const liOn = env.linkedin.enabled;
  const fbOn = env.facebook.enabled;
  const tg = telegramConfig(); // null while the channel is off or any of its four variables is missing or invalid
  if (!waOn && !liOn && !fbOn && !tg) return null;
  const eligible = campaigns.filter((c) => c.status === 'SENT' && isPublicArticleCampaign(c));
  const keyOf = new Map(eligible.map((c) => [c.id, articleKey(c)]));
  const keys = [...new Set(keyOf.values())]; // ARTICLE keys: WhatsApp reads only these
  // Follow-up 1: an ARTICLE push with no article-key row may have been handled by the new rule (its own `push:` row) while the all-pushes
  // time was on, and the time removed or moved later since: its mark is that row's status, never "waiting". Its own push key joins the
  // same batched reads below (no extra query).
  const ownKeyOf = new Map<string, string>();
  for (const c of eligible) if (c.lastSentAt) ownKeyOf.set(c.id, pushKey({ id: c.id, lastSentAt: c.lastSentAt }));
  const pushesOfArticle = new Map<string, string[]>(); // article key → the ids of its pushes in this list
  for (const c of eligible) {
    const k = keyOf.get(c.id)!;
    const l = pushesOfArticle.get(k);
    if (l) l.push(c.id);
    else pushesOfArticle.set(k, [c.id]);
  }
  /**
   * The `push:` row an article push shows when it has no article-key row: its own push's, else the latest row of the article's other
   * pushes in this list (the worker skips an article any of whose pushes has a `push:` row, so a repeat or the oldest push must not
   * read "waiting" for ever). With no row at all: undefined.
   */
  const viaPushRow = <T extends { createdAt: Date }>(by: Map<string, T>, c: { id: string }, articleKeyOfPush: string | undefined): T | undefined => {
    const own = ownKeyOf.get(c.id);
    const ownRow = own ? by.get(own) : undefined;
    if (ownRow || !articleKeyOfPush) return ownRow;
    let best: T | undefined;
    for (const id of pushesOfArticle.get(articleKeyOfPush) ?? []) {
      const other = ownKeyOf.get(id);
      const r = other ? by.get(other) : undefined;
      if (r && (!best || r.createdAt > best.createdAt)) best = r;
    }
    return best;
  };
  const liPushesFrom = liOn ? newRuleFrom(pageAllPushesFrom(PAGE_TAXSCAN), env.linkedin.postFrom) : null; // never earlier than the page's own go-live
  const fbPushesFrom = fbOn ? newRuleFrom(env.facebook.allPushesFrom, env.facebook.postFrom) : null;
  const pushKeyOf = new Map<string, string>(); // campaign id → its `push:` key (only while an all-pushes time is set)
  const earliestPushes = [liPushesFrom, fbPushesFrom].filter((t): t is Date => !!t).map((t) => t.getTime());
  if (earliestPushes.length) {
    const since = Math.min(...earliestPushes);
    for (const c of campaigns) if (c.status === 'SENT' && c.lastSentAt && c.lastSentAt.getTime() >= since && isAllPushesCampaign(c)) pushKeyOf.set(c.id, pushKey({ id: c.id, lastSentAt: c.lastSentAt }));
  }
  const socialKeys = [...new Set([...keys, ...pushKeyOf.values(), ...ownKeyOf.values()])];
  const waPortal = env.rss.portal;
  // WhatsApp's all-pushes rule (brief 2026-11-05-whatsapp-every-push): a push at or after WHATSAPP_ALL_PUSHES_FROM is its own row, so its mark
  // is the status of ITS key. Today's rule (and every push while the time is unset) keeps the article mark: with it unset nothing here differs.
  const waPushesFrom = waOn ? env.whatsapp.allPushesFrom : null;
  const waPushKeyOf = new Map<string, string>(); // campaign id → its `push:` key (only while the time is set)
  if (waPushesFrom) {
    for (const c of campaigns) if (c.status === 'SENT' && c.lastSentAt && c.lastSentAt >= waPushesFrom && isAllPushesCampaign(c)) waPushKeyOf.set(c.id, pushKey({ id: c.id, lastSentAt: c.lastSentAt }));
  }
  // Today's rule reads the article keys. With the time set it also reads the pushes' own `push:` keys: its own rows, and, for a push the time
  // handed back to today's rule (moved later), a mark made under the new rule (the same care as LinkedIn and Facebook). With the time UNSET
  // the query is exactly today's: article keys only (an existing test pins it).
  const waKeys = waPushesFrom ? [...new Set([...keys, ...waPushKeyOf.values(), ...ownKeyOf.values()])] : keys;
  // Telegram posts EVERY push from its go-live, always under the push's own key: ONE more batched query, none when the channel is off.
  const tgKeyOf = new Map<string, string>(); // campaign id → its `push:` key
  if (tg) for (const c of campaigns) if (c.status === 'SENT' && c.lastSentAt && c.lastSentAt >= tg.postFrom && TG_PORTAL_TO_PAGE[c.portal] === TG_PAGE_TAXSCAN && isAllPushesCampaign(c)) tgKeyOf.set(c.id, pushKey({ id: c.id, lastSentAt: c.lastSentAt }));
  const [wa, li, fb, tgPosts] = await Promise.all([
    waOn && waKeys.length ? prisma.whatsAppPost.findMany({ where: { portal: waPortal, articleKey: { in: waKeys } }, include: { actedBy: { select: { email: true } } } }) : [],
    liOn && socialKeys.length ? prisma.linkedInPost.findMany({ where: { page: PAGE_TAXSCAN, articleKey: { in: socialKeys } } }) : [],
    fbOn && socialKeys.length ? prisma.facebookPost.findMany({ where: { page: FB_PAGE_TAXSCAN, articleKey: { in: socialKeys } } }) : [],
    tg && tgKeyOf.size ? prisma.telegramPost.findMany({ where: { page: TG_PAGE_TAXSCAN, pushKey: { in: [...tgKeyOf.values()] } } }) : [],
  ]);
  const waBy = new Map(wa.map((p) => [p.articleKey, p]));
  const liBy = new Map(li.map((p) => [p.articleKey, p]));
  const fbBy = new Map(fb.map((p) => [p.articleKey, p]));
  const tgBy = new Map(tgPosts.map((p) => [p.pushKey, p]));
  // The LinkedIn mark means the TAXSCAN page, whether or not the Academy page is also posting (it has its own rows and its own screen).
  const liPortals = portalPages();
  const from = env.linkedin.postFrom;
  const fbFrom = env.facebook.postFrom;
  const out = new Map<string, { channels: CampaignChannels; channelDetails: CampaignChannelDetails; channelDay: string | null }>();
  for (const c of campaigns) {
    const key = keyOf.get(c.id);
    const pKey = pushKeyOf.get(c.id);
    const channels: CampaignChannels = { whatsapp: null, linkedin: null };
    const details: CampaignChannelDetails = {};
    const waPKey = waPushKeyOf.get(c.id);
    if (waOn && c.portal === waPortal && waPKey) {
      // THE NEW RULE: this push is its own WhatsApp row (an article, a course or a product; a repeat is another row).
      const p = waBy.get(waPKey);
      channels.whatsapp = p ? p.status : 'TODO';
      if (p) details.whatsapp = { by: p.actedBy?.email ?? null, at: p.actedAt.toISOString() };
    } else if (key && waOn && c.portal === waPortal) {
      const p = waBy.get(key) ?? (waPushesFrom ? viaPushRow(waBy, c, key) : undefined);
      channels.whatsapp = p ? p.status : 'TODO';
      if (p) details.whatsapp = { by: p.actedBy?.email ?? null, at: p.actedAt.toISOString() };
    }
    // The key a channel's row for THIS push is stored under, and the go-live that counts for it: under the new rule the push's own key
    // and the channel's all-pushes time; under today's rule the article's key and the page's go-live.
    const liNew = !!pKey && !!liPushesFrom && !!c.lastSentAt && c.lastSentAt >= liPushesFrom;
    const liKey = liNew ? pKey : key;
    const liSince = liNew ? liPushesFrom : from;
    if (liOn && liKey && liPortals[c.portal]?.includes(PAGE_TAXSCAN) && c.lastSentAt && from && liSince && c.lastSentAt >= liSince) {
      const p = liBy.get(liKey) ?? (liNew ? undefined : viaPushRow(liBy, c, key)); // today's rule, no article-key row: a `push:` row the new rule left
      channels.linkedin = p ? p.status : 'PENDING';
      if (p) details.linkedin = { error: p.error ?? null, at: (p.postedAt ?? p.updatedAt).toISOString(), postUrl: p.status === 'POSTED' && p.linkedinPostId ? `https://www.linkedin.com/feed/update/${encodeURIComponent(p.linkedinPostId)}/` : null, ...(p.status === 'SKIPPED' && p.error === PAGE_PAUSED ? { skipReason: PAGE_PAUSED } : {}) };
    }
    if (fbOn) {
      channels.facebook = null;
      const fbNew = !!pKey && !!fbPushesFrom && !!c.lastSentAt && c.lastSentAt >= fbPushesFrom;
      const fbKey = fbNew ? pKey : key;
      const fbSince = fbNew ? fbPushesFrom : fbFrom;
      if (fbKey && FB_PORTAL_TO_PAGE[c.portal] === FB_PAGE_TAXSCAN && c.lastSentAt && fbFrom && fbSince && c.lastSentAt >= fbSince) {
        const p = fbBy.get(fbKey) ?? (fbNew ? undefined : viaPushRow(fbBy, c, key));
        channels.facebook = p ? p.status : 'PENDING';
        if (p) details.facebook = { error: p.error ?? null, at: (p.postedAt ?? p.updatedAt).toISOString(), postUrl: p.status === 'POSTED' && p.facebookPostId ? fbPostUrlOf(p.facebookPostId) : null, ...(p.status === 'SKIPPED' && p.error === PAGE_PAUSED ? { skipReason: PAGE_PAUSED } : {}) };
      }
    }
    if (tg) {
      channels.telegram = null;
      const tgKey = tgKeyOf.get(c.id);
      if (tgKey) {
        const p = tgBy.get(tgKey);
        channels.telegram = p ? p.status : 'PENDING';
        if (p) details.telegram = { error: p.error ?? null, at: (p.postedAt ?? p.updatedAt).toISOString(), postUrl: p.status === 'POSTED' && p.messageId !== null ? tgMessageUrlOf(tg.channel, p.messageId) : null, ...(p.status === 'SKIPPED' && p.error === PAGE_PAUSED ? { skipReason: PAGE_PAUSED } : {}) };
      }
    }
    // COMPOSE SKIPS (brief 2026-11-09-compose-skip-pages): a channel the sender unticked for THIS push reads SKIPPED, whatever rows exist (the
    // worker may not have written its row yet, and under today's rule the article's row may belong to another push). Only where the channel
    // applies to the push at all (a mark that is null stays null).
    if (c.socialSkip?.length && c.lastSentAt) {
      const at = c.lastSentAt.toISOString();
      if (channels.whatsapp !== null && isComposeSkipped(c, WHATSAPP_SKIP_KEY)) {
        channels.whatsapp = 'SKIPPED';
        details.whatsapp = { by: null, at, skipReason: COMPOSE_SKIP };
      }
      if (channels.linkedin !== null && isComposeSkipped(c, linkedinSkipKey(PAGE_TAXSCAN))) {
        channels.linkedin = 'SKIPPED';
        details.linkedin = { error: null, at, postUrl: null, skipReason: COMPOSE_SKIP };
      }
      if (channels.facebook != null && isComposeSkipped(c, facebookSkipKey(FB_PAGE_TAXSCAN))) {
        channels.facebook = 'SKIPPED';
        details.facebook = { error: null, at, postUrl: null, skipReason: COMPOSE_SKIP };
      }
      if (channels.telegram != null && isComposeSkipped(c, telegramSkipKey(TG_PAGE_TAXSCAN))) {
        channels.telegram = 'SKIPPED';
        details.telegram = { error: null, at, postUrl: null, skipReason: COMPOSE_SKIP };
      }
    }
    out.set(c.id, { channels, channelDetails: details, channelDay: c.lastSentAt ? istDay(c.lastSentAt) : null });
  }
  return out;
}
