/**
 * Reports → WhatsApp: the API contract (brief 2026-12-10-whatsapp-reads-by-device).
 *
 * Kept IMPORT-FREE on purpose: the admin SPA pulls these types in with `import type`, and its build type-checks every file it reaches.
 * The numbers come from `CmsArticleView.whatsappViews` (the CMS's door V v1.2 `whatsapp_views`), mirrored into Postgres by the
 * cms-views sync. The request path reads Postgres only; it never calls the CMS.
 *
 *   GET /api/reports/whatsapp?from=YYYY-MM-DD&to=YYYY-MM-DD&group=day|week|month     (any signed-in user, or the bearer)
 *     - `from`/`to` optional together: both absent = the last 30 IST days (today included). Both present = a custom range of up to
 *       400 days, validated like the Surfaces / Audience tabs (400 `bad_range` + a plain message). One without the other = 400.
 *     - `group` optional, default `day`; anything else = 400 `bad_group`.
 *     - 200 `WaNotReady` while READS_SOURCE is not `cms` (the tab shows `message` as a plain line) or when no day has ever been counted.
 *     - 200 `WaReport` otherwise. Cached 60 s server-side.
 *
 * NULL IS NOT ZERO. A day is "counted" only when the CMS sent a (possibly empty) `whatsapp_views` map for it. Days before 2026-10-15
 * (and a not-yet-recomputed old day) are not counted: they add nothing to any total and a bucket with no counted day has `null` cells.
 */

export type WaGroup = 'day' | 'week' | 'month';

/** What a key is, for the colour/legend rules: the two fixed groups, a device we know, any other `whatsapp-<x>` tag, or the CMS's "other". */
export type WaKeyKind = 'channel' | 'premium' | 'device' | 'tag' | 'other';

export type WaBucket = {
  /** `2026-12-03` (day), the Monday `2026-11-30` (week), `2026-11` (month). */
  key: string;
  /** Short heading: `3 Dec`, `30 Nov`, `Nov 2026` (the year is added when it is not the current IST year). */
  label: string;
  /** Long form for a tooltip: `3 Dec 2026`, `30 Nov – 6 Dec 2026`, `November 2026`. */
  title: string;
  /** First and last IST day of the bucket INSIDE the requested range (a week or month at the edge is clipped). */
  start: string;
  end: string;
  /** Days of the bucket inside the range / how many of them are counted. `counted === 0` ⇒ every cell of the bucket is null. */
  days: number;
  counted: number;
  /** The bucket is not over (it reaches today) or not every day of it is counted. */
  partial: boolean;
};

export type WaTopArticle = {
  /** The article's address path on taxscan.in (`/gst/some-title`). */
  path: string;
  /** Full address, for a link. */
  url: string;
  /** Our own Campaign title when we pushed the article (`fromCampaign` true); else the readable slug from the path. */
  headline: string;
  fromCampaign: boolean;
  views: number;
};

export type WaKeyRow = {
  /** The CMS key: `whatsapp-blue`, `whatsapp-channel`, `whatsapp-premium` or `other`. */
  key: string;
  /** `WhatsApp Channel`, `WhatsApp Premium Group`, the device's `name` (`Blue`), the raw slug (`xyz`), `Other / mistyped tags`. */
  label: string;
  kind: WaKeyKind;
  /** Views over the counted days of the range. */
  total: number;
  /** The same over the equally long span before it; null = that span has no counted day. */
  previous: number | null;
  /** total − previous (null when previous is). */
  change: number | null;
  /** total ÷ every article view on the counted days (0..1); null when there are none. */
  shareOfAll: number | null;
  /** total ÷ all WhatsApp views in the range (0..1); null when there are none. */
  shareOfWhatsApp: number | null;
  /** One value per `buckets` entry; null = the bucket has no counted day (never 0). */
  cells: (number | null)[];
  /** The 10 most-read articles for this key over the range, most first. */
  top: WaTopArticle[];
};

export type WaReport = {
  ready: true;
  source: 'cms';
  group: WaGroup;
  /** The requested range, inclusive (IST days). */
  from: string;
  to: string;
  /** Oldest bucket first. */
  buckets: WaBucket[];
  /** Largest total first (ties by label). Only keys that have views in the range. */
  keys: WaKeyRow[];
  totals: {
    /** All WhatsApp views in the range. */
    whatsapp: number;
    /** Every article view on the counted days (the denominator of `shareOfAll`); null when no day is counted. */
    allViews: number | null;
    shareOfAll: number | null;
    previous: number | null;
    change: number | null;
    /** change ÷ previous, a fraction (0.25 = +25 %); null when previous is null or 0. */
    changePct: number | null;
  };
  /** The span compared with. The client must read this, not infer it. `counted` of `days` days have a figure. */
  compare: { from: string; to: string; days: number; counted: number };
  /** Days of the requested range / how many of them are counted. */
  days: number;
  counted: number;
  /** The first day (anywhere in our data) with a counted figure, and the last. */
  countedFrom: string | null;
  countedThrough: string | null;
  generatedAt: string;
};

export type WaNotReady = {
  ready: false;
  /** `source` = READS_SOURCE is not `cms`; `no_data` = the CMS has not sent a counted day yet. */
  reason: 'source' | 'no_data';
  message: string;
};
