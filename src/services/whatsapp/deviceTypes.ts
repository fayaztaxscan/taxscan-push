/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices, Stage A): the shapes the API returns. This file IS the contract the admin SPA
 * (`admin/src/views/WhatsAppDevices.vue`) is written against; the services in devices.ts / deviceAds.ts / reposts.ts return exactly these.
 *
 * ROUTES (mounted at `/api/whatsapp-devices`; behind WHATSAPP_DEVICES_ENABLED, off = 404 on every path BEFORE any auth).
 * Every route needs a staff login (ADMIN / PUBLISHER) or the bearer; the checks below are on the server, never only hidden buttons.
 * "member" = assigned to that device, "senior" = ADMIN or ticked Senior. The bearer counts as ADMIN (no user is recorded).
 *
 *   GET   /me                      any staff        -> MeResult
 *   GET   /manage                  ADMIN            -> ManageResult
 *   POST  /                        ADMIN            {name, slug, articlesPerAd?}            -> {device: DeviceSummary}      (409 slug_taken | name_taken)
 *   PATCH /:id                     name/active: ADMIN; articlesPerAd: senior  {name?, active?, articlesPerAd?}  -> {device}   (a `slug` key is 400: it never changes)
 *   PUT   /:id/members             ADMIN            {userIds: string[]}                      -> {members: Person[]}
 *   PUT   /seniors/:userId         ADMIN            {senior: boolean}                        -> {ok: true}
 *   GET   /plan?day=YYYY-MM-DD     senior           (today or tomorrow IST; default today)   -> PlanOverview
 *   PUT   /:id/plan                senior           {day?, note (<=300, '' clears), copyToAll?: boolean} -> {ok: true}
 *   GET   /:id/list                member | ADMIN   -> DeviceList
 *   POST  /:id/mark                member | ADMIN   {key, status: 'POSTED'|'SKIPPED'|'TODO'} -> {ok: true, status}   (404 not_found: key not in the 48 h list)
 *   POST  /:id/repost-mark         member | ADMIN   {targetId, status}                       -> {ok: true, status}
 *   POST  /:id/bundle              member | ADMIN   {items: BundleItemRef[] (1-2), adId?: string|null} -> {ok: true, adPostId: string|null}
 *   POST  /:id/bundle/undo         member | ADMIN   {items: BundleItemRef[], adPostId?: string|null}   -> {ok: true} (409 too_late after 10 minutes)
 *   GET   /ads                     senior           -> AdsResult
 *   POST  /ads                     senior           AdInput                                  -> {ad: AdView}
 *   PATCH /ads/:id                 senior           Partial<AdInput>                         -> {ad: AdView}
 *   POST  /ads/:id/status          senior           {status: 'DRAFT'|'SCHEDULED'|'PAUSED'|'ENDED'} -> {ad: AdView}
 *   GET   /reposts/quick-picks     senior           -> {picks: QuickPicks}
 *   GET   /reposts/search?q=       senior           -> {results: ArticleHit[]}   (q >= 3 characters)
 *   GET   /reposts                 senior           -> {requests: RepostRequestView[]}   (own; ADMIN sees all; last 14 days + anything open)
 *   POST  /reposts                 senior           RepostInput                              -> {request: RepostRequestView}
 *   POST  /reposts/:id/cancel      requester | ADMIN -> {ok: true, removed: number}
 *
 * Errors are `{error: '<code>', message?: '<plain words>'}`; 400 invalid_request, 403 forbidden, 404 not_found, 409 <specific>.
 * All times shown to people are IST; instants are ISO strings (UTC) with a separate `...Time` "HH:MM" IST where the screen needs one.
 */

export type RowStatus = 'TODO' | 'POSTED' | 'SKIPPED';
export type Person = { id: string; email: string };

export type DeviceSummary = { id: string; name: string; slug: string; active: boolean; articlesPerAd: number };

export type MeResult = {
  isAdmin: boolean;
  /** ADMIN or ticked Senior: sees the Ads + Plan tabs and may ask for reposts. */
  senior: boolean;
  /** The devices this user can open: ADMIN = every ACTIVE device; others = the active devices they are assigned to. */
  devices: DeviceSummary[];
};

export type ManageResult = {
  devices: Array<DeviceSummary & { members: Person[] }>;
  /** Every active ADMIN / PUBLISHER, for the assign + Senior ticks. */
  users: Array<Person & { role: 'ADMIN' | 'PUBLISHER'; senior: boolean }>;
};

/** One pushed item of the last 48 hours (an article, or a course / product / page push), newest first. */
export type DeviceRow = {
  /** The row key: send it back to /mark. */
  key: string;
  campaignId: string;
  pushedAt: string;
  pushedTime: string;
  headline: string;
  category: string | null;
  kind?: 'article' | 'course' | 'product' | 'page';
  status: RowStatus;
  actedBy: Person | null;
  actedAt: string | null;
  /** `*headline*` + blank line + the link tagged for THIS device. Built on the server. */
  text: string;
};

/** A senior's "post this again", due now, on this device. */
export type DeviceRepostRow = {
  targetId: string;
  requestId: string;
  headline: string;
  note: string | null;
  askedBy: Person | null;
  postFrom: string;
  postFromTime: string;
  status: RowStatus;
  actedBy: Person | null;
  actedAt: string | null;
  text: string;
};

export type BundleItemRef = { type: 'article'; key: string } | { type: 'repost'; targetId: string };

export type DeviceAdView = { id: string; title: string; advertiser: string; imageUrl: string | null };

/** What "Copy article + ad" hands out next: the due reposts first, then the newest To do; one or two items (per the device's articlesPerAd). */
export type Bundle = {
  items: BundleItemRef[];
  /** The ready text: the item posts, a blank line, the ad text, the ad link. Without an ad: just the item posts. */
  text: string;
  /** The ad chosen by the rotation, or null when none is live on this device now. */
  ad: DeviceAdView | null;
  /** The sentence to show when `ad` is null: "No ad scheduled for ABD now — tell a senior". */
  warning: string | null;
};

export type DeviceList = {
  device: DeviceSummary;
  /** IST day, "YYYY-MM-DD". */
  day: string;
  /** Today's plan note from a senior, or null. */
  plan: { note: string; updatedAt: string } | null;
  reposts: DeviceRepostRow[];
  rows: DeviceRow[];
  counts: { todo: number; posted: number; skipped: number; all: number; repostsTodo: number };
  bundle: Bundle | null;
  /** Today (IST): articles posted, ad posts, and the gap (articles beyond what the ads allow). */
  today: { articlesPosted: number; adsPosted: number; gap: number };
  /** Set when gap > 0: "3 articles posted without an ad". */
  redMark: { gap: number; message: string } | null;
  senior: boolean;
};

export type PlanOverview = {
  day: string;
  devices: Array<{
    device: DeviceSummary;
    note: string | null;
    today: { articlesPosted: number; adsPosted: number; gap: number };
    redMark: { gap: number; message: string } | null;
    /** How many ads are live on the device right now, and the sentence to show when there are none. */
    liveAds: number;
    warning: string | null;
  }>;
};

export type AdWindow = { from: string; to: string };
export type AdDisplayStatus = 'DRAFT' | 'SCHEDULED' | 'LIVE' | 'PAUSED' | 'ENDED';

export type AdInput = {
  title: string;
  advertiser: string;
  text: string;
  /** https only, no user:pass@, <= 2,000 characters. Any host. Empty/null = no link. */
  url?: string | null;
  /** A SocialImage id (from POST /api/social-picture). */
  imageId?: string | null;
  /** ISO instants (the screen builds them from IST date-times, `…+05:30`). start < end. */
  startsAt: string;
  endsAt: string;
  /** Per device, per IST day. null = no cap. */
  dailyCap?: number | null;
  /** Times of day in IST, from < to, e.g. 17:00–21:00. Empty = all day. */
  windows?: AdWindow[];
  /** true = every active device (also ones added later). */
  allDevices?: boolean;
  deviceIds?: string[];
};

export type AdView = {
  id: string;
  title: string;
  advertiser: string;
  text: string;
  url: string | null;
  imageId: string | null;
  imageUrl: string | null;
  startsAt: string;
  endsAt: string;
  dailyCap: number | null;
  windows: AdWindow[];
  allDevices: boolean;
  deviceIds: string[];
  /** What is stored (DRAFT / SCHEDULED / PAUSED / ENDED). */
  status: 'DRAFT' | 'SCHEDULED' | 'PAUSED' | 'ENDED';
  /** What it is right now: SCHEDULED + inside its dates = LIVE; past its end = ENDED. */
  displayStatus: AdDisplayStatus;
  /** Ad posts so far, all devices; and today (IST). */
  postsTotal: number;
  postsToday: number;
};

export type AdsResult = { ads: AdView[]; devices: DeviceSummary[]; pictureEnabled: boolean };

export type QuickPicks = {
  /** Today 18:00 IST, or null once it has passed. */
  evening: { at: string; label: string } | null;
  tomorrowMorning: { at: string; label: string };
  mondayMorning: { at: string; label: string };
};

export type ArticleHit = { articleKey: string; campaignId: string; headline: string; url: string; capturedAt: string };

export type RepostInput = {
  /** Either an article found by search ... */
  campaignId?: string;
  /** ... or a pasted taxscan.in article link (headline = the latest captured title, else `headline` is required). */
  url?: string;
  headline?: string;
  /** Device ids, or 'all' = every active device. */
  deviceIds: string[] | 'all';
  note?: string;
  /** ISO instant WITH an offset (the screen sends `…+05:30`). Not in the past; at most 14 days ahead. */
  postFrom: string;
};

export type RepostRequestView = {
  id: string;
  headline: string;
  url: string;
  note: string | null;
  postFrom: string;
  postFromTime: string;
  requestedBy: Person | null;
  cancelled: boolean;
  createdAt: string;
  targets: Array<{ deviceId: string; deviceName: string; status: RowStatus; actedBy: Person | null; actedAt: string | null }>;
};
