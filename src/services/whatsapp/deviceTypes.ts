/**
 * WhatsApp Devices (brief 2026-12-10-whatsapp-devices, Stage A): the shapes the API returns. This file IS the contract the admin SPA
 * (`admin/src/views/WhatsAppDevices.vue`) is written against; the services in devices.ts / promos.ts / promoAgain.ts / adReport.ts / reposts.ts return exactly these.
 *
 * ROUTES (mounted at `/api/whatsapp-devices`; behind WHATSAPP_DEVICES_ENABLED, off = 404 on every path BEFORE any auth).
 * (Follow-up 4, 10 Dec: ADS ARE SCHEDULED COMPOSE PUSHES. The Stage A Ads tab, its endpoints and the week calendar are gone; a promo push shows on the lists
 * it was ticked for in Compose "Post to" as an "Ad" row and on the AD CARD. Marks of a promo are the ordinary per-row marks: `POST /:id/mark`.)
 *
 * Every route needs a staff login (ADMIN / PUBLISHER) or the bearer; the checks below are on the server, never only hidden buttons.
 * "member" = assigned to that device, "senior" = ADMIN or ticked Senior. The bearer counts as ADMIN (no user is recorded).
 *
 *   GET   /me                      any staff        -> MeResult
 *   GET   /manage                  ADMIN            -> ManageResult
 *   POST  /                        ADMIN            {name, slug, articlesPerAd? (1-4, default 2)} -> {device: DeviceSummary}      (409 slug_taken | name_taken)
 *   PATCH /:id                     name/active: ADMIN; articlesPerAd: senior  {name?, active?, articlesPerAd?}  -> {device}   (a `slug` key is 400: it never changes)
 *   PUT   /:id/members             ADMIN            {userIds: string[]}                      -> {members: Person[]}
 *   PUT   /seniors/:userId         ADMIN            {senior: boolean}                        -> {ok: true}
 *   GET   /plan?day=YYYY-MM-DD     senior           (today or tomorrow IST; default today)   -> PlanOverview
 *   PUT   /:id/plan                senior           {day?, note (<=300, '' clears), copyToAll?: boolean} -> {ok: true}
 *   GET   /:id/list                member | ADMIN   -> DeviceList
 *   POST  /:id/mark                member | ADMIN   {key, status: 'POSTED'|'SKIPPED'|'TODO'} -> {ok: true, status}   (404 not_found: key not in the 48 h list; a PROMO row's key marks the ad)
 *   POST  /:id/repost-mark         member | ADMIN   {targetId, status}                       -> {ok: true, status}   (an article repost, or this device's part of a promo "Schedule again")
 *   POST  /:id/mark-next           member | ADMIN   {items: BundleItemRef[] (1-2), status: 'POSTED'|'TODO'} -> {ok: true}   (409 bad_items: the list changed)   (Follow-up 2: "Mark both posted" and its undo; both or neither)
 *   GET   /promos?from&to          senior           (IST days; default the last 7)          -> PromoPicker   (the Compose promo pushes of the range, for the Ad report)
 *   GET   /promos/:campaignId/report?from&to  senior  (same range rules; 400 bad_range)    -> AdReport      (posts + clicks of ONE promo push, by list and by day)
 *   GET   /promos/:campaignId/report.csv?from&to  senior  same range rules -> text/csv  `date,device,posts,clicks`
 *   GET   /reposts/quick-picks     senior           -> {picks: QuickPicks}
 *   GET   /reposts/search?q=       senior           -> {results: ArticleHit[]}   (q >= 3 characters)
 *   GET   /reposts                 senior           -> {requests: RepostRequestView[]}   (own; ADMIN sees all; last 14 days + anything open)
 *   POST  /reposts                 senior           RepostInput                              -> {request: RepostRequestView}
 *   POST  /reposts/:id/cancel      requester | ADMIN -> {ok: true, removed: number}
 *   GET   /promos/:campaignId/again-options   senior  -> AgainOptions
 *   POST  /promos/:campaignId/again           senior  {deviceIds: 'all' | string[], premium?: boolean, postFrom: ISO, note?} -> 201 {request: RepostRequestView}
 *                                                     ("Schedule again → WhatsApp lists only": no push, no social pages; 400 not_a_promo / no_lists / invalid_time / …)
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
  /** `*headline*` + blank line + the link tagged for THIS device. Built on the server. A promo's link is its tracked `/go/` link. */
  text: string;
  /** true = a PROMO (a course, product or page push scheduled in Compose): shown marked "Ad", never picked by "Copy next 2", offered on the ad card. */
  ad: boolean;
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

/**
 * "Copy next 2" (Follow-up 2: articles and the ad are posted SEPARATELY, like WhatsApp Premium Group): the TWO next ARTICLES — due reposts first, then the
 * newest To do — or one when only one is left; null when there is none. `text` = their posts (device-tagged) joined by one blank line. Never a promo.
 */
export type NextArticles = { items: BundleItemRef[]; text: string };

/**
 * The AD CARD of one list (a device, or the Premium Group), below the articles card (Follow-up 4). The ad is the NEWEST promo on this list that is not yet
 * marked on it. "Copy ad" / "Share ad" use `text` (the push's title + this list's tracked `/go/` link) and `promo.imageUrl` (the push's Compose picture,
 * shared on phones); "Mark ad posted" = the ordinary row mark `POST …/mark {key: promo.key, status: 'POSTED'}` (Premium: `POST /api/whatsapp/premium/:key`),
 * and its undo = the same call with 'TODO'.
 */
export type PromoCard = {
  /** The promo to post next, or null when none is waiting (see `message`). */
  promo: {
    key: string;
    campaignId: string;
    title: string;
    kind: 'course' | 'product' | 'page';
    pushedAt: string;
    pushedTime: string;
    imageUrl: string | null;
    /**
     * Set when this is a senior's "Schedule again" (WhatsApp lists only, Follow-up 5): shown FIRST, as "Again: <title> — asked by <name>". Its Mark ad posted =
     * a device: `POST /api/whatsapp-devices/:id/repost-mark {targetId, status}`; Premium: `POST /api/whatsapp/premium/reposts/:targetId {status}`.
     * The ordinary promo marks use `key` instead.
     */
    again: { targetId: string; askedBy: string | null; note: string | null } | null;
  } | null;
  /** What "Copy ad" copies (null without a promo). */
  text: string | null;
  /** When no promo is waiting but one WAS posted: the latest one again, for a re-copy. */
  lastPosted: { key: string; campaignId: string; title: string; kind: 'course' | 'product' | 'page'; pushedAt: string; pushedTime: string; imageUrl: string | null; text: string } | null;
  /** Articles posted on this list since its last ad (today, IST). */
  articlesSinceAd: number;
  /** true when a promo is waiting and `articlesSinceAd >= articlesPerAd` (devices: the device's setting; Premium: 2): show "Ad due now". */
  due: boolean;
  /** articlesPerAd − articlesSinceAd, never below 0: "Ad after N more article(s)". */
  afterMore: number;
  /** Plain words when `promo` is null: "No new ad from Compose — the last one is already posted." / "No ad from Compose in the last 48 hours. …". */
  message: string | null;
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
  /** The articles card: "Copy next 2" (null = nothing left to post). */
  next: NextArticles | null;
  /** The ad card (always present; `promo` null = nothing waiting). */
  adCard: PromoCard;
  /** Today (IST): articles posted, ad posts, and the gap (articles posted beyond the ad that is due; see `dayStats`). */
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
    /** How many promo pushes are waiting on this device (To do ads), and the sentence to show when there are none. */
    adsWaiting: number;
    warning: string | null;
  }>;
};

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
  /** Set for a promo "again" request (Follow-up 5): the Compose push repeated on the WhatsApp lists. null = an article repost. */
  promo: { campaignId: string; kind: 'course' | 'product' | 'page' | null } | null;
  /** `deviceId` null + `premium` true = the WhatsApp Premium Group's part (promo requests only). */
  targets: Array<{ deviceId: string | null; deviceName: string; premium: boolean; status: RowStatus; actedBy: Person | null; actedAt: string | null }>;
};

/** What the "Schedule again" dialog needs: can this push go to the WhatsApp lists only, and which lists. */
export type AgainOptions = {
  campaignId: string;
  title: string;
  /** false = an article (or anything that is not a course / product / page): only "Everywhere" applies. */
  promo: boolean;
  kind: 'course' | 'product' | 'page' | null;
  /** Every active device, then the WhatsApp Premium Group (when its list is on). All start ticked on the screen. */
  lists: Array<{ listKey: string; name: string; kind: 'device' | 'premium'; deviceId: string | null }>;
};

// --- Stage B (brief 2026-12-10-whatsapp-ads-stage-b, Follow-up 4): tracked ad links and the advertiser report -------------------------------------
//
// An ad is a scheduled Compose PROMO push. On every list that carries it, its link in the copied text is `https://push.taxscan.in/go/<code>` (one stable code
// per push + list); `GET /go/<code>` counts one click per (push, list, IST day) and redirects to the push's URL. Nothing about the reader is stored.
// The /go/ route is public and is NOT part of this API.

/** One promo push in the report's picker. Newest first. */
export type PromoPickerItem = { campaignId: string; title: string; kind: 'course' | 'product' | 'page'; pushedAt: string; pushedTime: string; pushedDay: string };
export type PromoPicker = { from: string; to: string; promos: PromoPickerItem[] };

export type AdReportListRow = {
  /** `device:<id>` or `premium`. */
  listKey: string;
  /** The device's name, or "WhatsApp Premium Group". */
  name: string;
  kind: 'device' | 'premium';
  posts: number;
  clicks: number;
  /** clicks ÷ posts (a number, 2 decimals); null when the list has no post in the range. */
  clicksPerPost: number | null;
};

export type AdReportDayRow = { day: string; posts: number; clicks: number };

/** One row of the day × list table (and of the CSV body): only days / lists with a post or a click. */
export type AdReportCell = { day: string; listKey: string; list: string; posts: number; clicks: number };

export type AdReport = {
  promo: { campaignId: string; title: string; kind: 'course' | 'product' | 'page'; url: string; pushedAt: string | null; pushedTime: string | null; imageUrl: string | null };
  /** The range used, inclusive, IST days (`to` is clamped to today). */
  from: string;
  to: string;
  /** Days in the range. */
  days: number;
  totals: { posts: number; clicks: number; clicksPerPost: number | null };
  /** Lists with a post or a click in the range; most clicks first, then most posts, then name. */
  lists: AdReportListRow[];
  /** EVERY IST day of the range, oldest first, zeros included (a day with nothing is a real 0). */
  byDay: AdReportDayRow[];
  /** Oldest day first, then list name. The same rows, in the same order, as the CSV body. */
  rows: AdReportCell[];
  generatedAt: string;
};
