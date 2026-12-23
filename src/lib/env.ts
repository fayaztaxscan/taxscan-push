import dotenv from 'dotenv';
import { canonicalIp } from './clientIp';
import { parseShutdownGraceMs } from './shutdown';

dotenv.config();

const parsedPort = Number(process.env.PORT);

const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

/**
 * Reads RSS feeds from prefixed env vars: `RSS_FEED_<TOPIC_UPPER>=<url>`.
 * The topic slug is the suffix lowercased with underscores → hyphens, e.g.
 * `RSS_FEED_INCOME_TAX` → topic `income-tax`. If no prefixed vars are set,
 * falls back to the four taxscan.in section feeds. `RSS_FEED_URL` (legacy
 * single-feed var) is ignored with a one-line deprecation warning.
 */
function parseRssFeeds(): { topic: string; url: string }[] {
  if (process.env.RSS_FEED_URL) {
    // eslint-disable-next-line no-console
    console.warn(
      '[env] RSS_FEED_URL is deprecated and ignored. Use RSS_FEED_<TOPIC>=<url> per section.',
    );
  }
  const out: { topic: string; url: string }[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    const match = /^RSS_FEED_([A-Z][A-Z0-9_]*)$/.exec(key);
    if (!match) continue;
    if (match[1] === 'URL') continue; // legacy var, handled above
    if (!value) continue;
    const topic = match[1].toLowerCase().replace(/_/g, '-');
    out.push({ topic, url: value.trim() });
  }
  if (out.length > 0) return out;
  return [
    { topic: 'corporate', url: 'https://www.taxscan.in/corporate-laws/feed' },
    { topic: 'gst', url: 'https://www.taxscan.in/cst-vat-gst/feed' },
    { topic: 'income-tax', url: 'https://www.taxscan.in/income-tax/feed' },
    { topic: 'customs', url: 'https://www.taxscan.in/excise-customs/feed' },
  ];
}

const parsedCap = Number(process.env.FREQ_CAP_PER_DAY);
const parsedConcurrency = Number(process.env.SEND_CONCURRENCY);

const allowedPushHosts = (
  process.env.ALLOWED_PUSH_HOSTS ??
  'taxscan.in,www.taxscan.in,academy.taxscan.in,shop.taxscan.in,shopscan.in,www.shopscan.in'
)
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

function intEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Like intEnv but allows 0 (used where 0 is a meaningful "disabled" value, e.g.
// the per-subscriber cooldown). Empty/invalid falls back; negatives fall back.
function nonNegIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Comma-separated list → trimmed, non-empty entries (Mailercloud list/segment/tag ids). */
function listEnv(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Positive integer from `src[name]`, else `fallback` (intEnv for an explicit source). */
function intFrom(src: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const n = Number(src[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Non-negative integer from `src[name]` (0 allowed: "none"), else `fallback`. */
function nonNegIntFrom(src: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = src[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Positive finite number from `src[name]` (decimals allowed), else `fallback`. */
function posNumFrom(src: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = src[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Automatic daily email digest (docs/EMAIL_DIGEST_DESIGN.md §5). Every flag
 * defaults OFF except DIGEST_APPROVAL_REQUIRED, which defaults ON (an editor
 * approves each send unless it is switched off deliberately). Times are IST
 * HH:MM strings, validated by the digest scheduler at boot — a send time
 * inside quiet hours or at/after the cut-off stops the scheduler, it does not
 * crash the app. Takes the source as a parameter so the defaults are testable.
 */
export function parseDigestEnv(src: NodeJS.ProcessEnv) {
  return {
    enabled: src.DIGEST_ENABLED === 'true',
    // Off = the run stops at CREATED ("preview only"); nothing reaches an audience.
    sendLive: src.DIGEST_SEND_LIVE === 'true',
    approvalRequired: src.DIGEST_APPROVAL_REQUIRED !== 'false',
    // The Free version is built, frozen and drafted every morning but goes out ONLY when a person presses
    // "Send Free" on the Digests screen before the cut-off (owner, 2026-11-05). Off = both versions follow the routine.
    freeManual: src.DIGEST_FREE_MANUAL === 'true',
    webhooksEnabled: src.DIGEST_WEBHOOKS_ENABLED === 'true',
    // "Send to other lists" (brief 2026-12-23-digest-other-lists): off = no button, no card, routes 404, the tick does nothing new.
    listSends: src.DIGEST_LIST_SENDS_ENABLED === 'true',
    // The newsletter list (already served by Send Free): its people on an allowed list are tagged and left out of list sends.
    newsletterListId: (src.DIGEST_NEWSLETTER_LIST_ID ?? '').trim(),
    sendAt: (src.DIGEST_SEND_AT ?? '07:30').trim(),
    buildLeadMinutes: intFrom(src, 'DIGEST_BUILD_LEAD_MINUTES', 60),
    cutoff: (src.DIGEST_CUTOFF ?? '17:00').trim(),
    maxItems: intFrom(src, 'DIGEST_MAX_ITEMS', 15),
    minItems: intFrom(src, 'DIGEST_MIN_ITEMS', 5),
    rollforwardItems: intFrom(src, 'DIGEST_ROLLFORWARD_ITEMS', 3),
    sanityMaxCandidates: intFrom(src, 'DIGEST_SANITY_MAX_CANDIDATES', 150),
    maxHtmlKb: intFrom(src, 'DIGEST_MAX_HTML_KB', 90),
    htmlWarnKb: intFrom(src, 'DIGEST_HTML_WARN_KB', 80),
    // Task 9: the per-email weight of distinct ad images; above it the build logs a warning.
    maxImageKb: intFrom(src, 'DIGEST_MAX_IMAGE_KB', 600),
    // Task 9: where ad images are served from (public /email-assets route). https only; no trailing slash.
    assetBaseUrl: (src.DIGEST_ASSET_BASE_URL ?? 'https://push.taxscan.in').trim().replace(/\/+$/, ''),
    htmlRetentionDays: intFrom(src, 'DIGEST_HTML_RETENTION_DAYS', 30),
    emailEventRetentionDays: intFrom(src, 'EMAIL_EVENT_RETENTION_DAYS', 90),
    // Task 13 (design §8): a previous send's spam-complaint rate (complaints / delivered, in %)
    // ABOVE this holds the next day's run for an editor's approval even when approval is off.
    // An unknown rate (no webhook proof) never holds; it is shown on the banner instead.
    complaintHoldPct: posNumFrom(src, 'DIGEST_COMPLAINT_HOLD_PCT', 0.3),
    // Required at build time (later task); the build fails closed when empty.
    postalAddress: (src.DIGEST_POSTAL_ADDRESS ?? '').trim(),
    // Internal addresses allowed for test sends, besides active app users. Never logged.
    testRecipients: listEnv(src.DIGEST_TEST_RECIPIENTS).map((e) => e.toLowerCase()),
    audiences: {
      // Fail closed (later task): the Free campaign is never created without a premium exclude.
      free: {
        listIds: listEnv(src.DIGEST_FREE_LIST_IDS),
        // Brief 2026-11-07-free-digest-segment: set → Free targets exactly these Mailercloud segments (the segment's own
        // rules carry the exclusions). Unset (default) = the list + exclude path above, unchanged.
        segmentIds: listEnv(src.DIGEST_FREE_SEGMENT_IDS),
        excludeListIds: listEnv(src.DIGEST_FREE_EXCLUDE_LIST_IDS),
        excludeTagIds: listEnv(src.DIGEST_FREE_EXCLUDE_TAG_IDS),
      },
      premium: {
        listIds: listEnv(src.DIGEST_PREMIUM_LIST_IDS),
        segmentIds: listEnv(src.DIGEST_PREMIUM_SEGMENT_IDS),
        tagIds: listEnv(src.DIGEST_PREMIUM_TAG_IDS),
      },
    },
    // Railway secrets. Never logged, never put into an error message.
    mailercloud: {
      apiKey: src.MAILERCLOUD_API_KEY ?? '',
      webhookToken: (src.MAILERCLOUD_WEBHOOK_TOKEN ?? '').trim(),
      // Rotation only: the old token, still accepted until Mailercloud's webhook URL is updated.
      // Default empty (= only the current token is accepted). Never logged.
      webhookTokenPrevious: (src.MAILERCLOUD_WEBHOOK_TOKEN_PREVIOUS ?? '').trim(),
      senderName: src.MAILERCLOUD_SENDER_NAME ?? '',
      senderEmail: src.MAILERCLOUD_SENDER_EMAIL ?? '',
      replyEmail: src.MAILERCLOUD_REPLY_EMAIL ?? '',
      // Task 13, optional: the id of our webhook in Mailercloud. Set → health.ts reads its status
      // once a day (GET /v1/webhooks/detail/{id}); unset → only the liveness check watches it.
      webhookId: (src.MAILERCLOUD_WEBHOOK_ID ?? '').trim(),
    },
  };
}

export type DigestEnv = ReturnType<typeof parseDigestEnv>;

/** A shared secret shorter than this is treated as UNSET (design §10.1; the CMS issues 64 hex chars). */
export const AUDIENCE_SECRET_MIN_LENGTH = 32;

/**
 * A secret from `src[name]`: trimmed; shorter than AUDIENCE_SECRET_MIN_LENGTH → '' and a
 * problem naming the variable (never its value or length).
 */
function secretFrom(src: NodeJS.ProcessEnv, name: string, problems: string[]): string {
  const v = (src[name] ?? '').trim();
  if (v === '') return '';
  if (v.length < AUDIENCE_SECRET_MIN_LENGTH) {
    problems.push(`${name} is shorter than ${AUDIENCE_SECRET_MIN_LENGTH} characters (treated as unset)`);
    return '';
  }
  return v;
}

/**
 * The CMS list base URL: https only, no credentials / query / fragment, host on the allow-list.
 * Anything else → '' and a problem (the URL is not secret, but it is still not echoed).
 */
function cmsBaseUrlFrom(src: NodeJS.ProcessEnv, allowedHosts: string[], problems: string[]): string {
  const raw = (src.CMS_FEED_BASE_URL ?? 'https://api.taxscan.in').trim();
  if (raw === '') return '';
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    problems.push('CMS_FEED_BASE_URL is not a valid URL');
    return '';
  }
  if (u.protocol !== 'https:') {
    problems.push('CMS_FEED_BASE_URL must be https');
    return '';
  }
  if (u.username || u.password || u.search || u.hash) {
    problems.push('CMS_FEED_BASE_URL must not carry credentials, a query or a fragment');
    return '';
  }
  // `new URL` drops the scheme's default port, so `u.port` is set only for a NON-default one.
  // A signed request to an odd port is refused unless explicitly allowed (fail closed).
  if (u.port !== '' && src.CMS_FEED_ALLOW_CUSTOM_PORT !== 'true') {
    problems.push('CMS_FEED_BASE_URL has a non-default port (set CMS_FEED_ALLOW_CUSTOM_PORT=true to allow it)');
    return '';
  }
  if (!allowedHosts.includes(u.hostname.toLowerCase())) {
    problems.push('CMS_FEED_BASE_URL host is not in CMS_FEED_ALLOWED_HOSTS');
    return '';
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/**
 * Valid IP literals from CMS_FEED_ALLOWED_IPS in CANONICAL form (`canonicalIp`: IPv6 compressed +
 * lower-case, IPv4-mapped → IPv4); invalid entries (ranges, zone ids, names) are dropped + reported.
 */
function cmsAllowedIpsFrom(src: NodeJS.ProcessEnv, problems: string[]): string[] {
  const out: string[] = [];
  let bad = 0;
  for (const entry of listEnv(src.CMS_FEED_ALLOWED_IPS)) {
    const ip = canonicalIp(entry);
    if (ip === null) bad += 1;
    else if (!out.includes(ip)) out.push(ip);
  }
  if (bad > 0) problems.push(`CMS_FEED_ALLOWED_IPS has ${bad} invalid entr${bad === 1 ? 'y' : 'ies'} (ignored; plain IPs only, no ranges)`);
  return out;
}

/** Percent (0 < p ≤ 100) from `src[name]`, else `fallback`. */
function pctFrom(src: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const n = posNumFrom(src, name, fallback);
  return n <= 100 ? n : fallback;
}

/**
 * CMS audience sync (docs/CMS_AUDIENCE_SYNC_DESIGN.md §5, §8, §10.1; CMS push-feed contract v1.2).
 * Every behaviour flag defaults OFF. `problems` lists config faults by variable NAME only — never
 * a value — and the boot line prints them; a fault never crashes the app.
 *
 * Fail-closed rules pinned here:
 *  - a secret under 32 characters counts as unset;
 *  - CMS_FEED_BASE_URL must be https, on CMS_FEED_ALLOWED_HOSTS (default api.taxscan.in, the
 *    contract's door L host), on the default port unless CMS_FEED_ALLOW_CUSTOM_PORT=true;
 *  - CMS_FEED_ALLOWED_IPS entries are compared in canonical form (`canonicalIp`);
 *  - an EMPTY CMS_FEED_ALLOWED_IPS rejects every webhook (it never means "allow all");
 *  - the webhook (door W) and list (door L) secrets must differ: one secret per door.
 */
export function parseAudienceEnv(src: NodeJS.ProcessEnv) {
  const problems: string[] = [];
  const allowedHosts = listEnv(src.CMS_FEED_ALLOWED_HOSTS ?? 'api.taxscan.in').map((h) => h.toLowerCase());
  const inboundSecret = secretFrom(src, 'CMS_FEED_INBOUND_SECRET', problems);
  const inboundSecretPrevious = secretFrom(src, 'CMS_FEED_INBOUND_SECRET_PREVIOUS', problems);
  const pullSecret = secretFrom(src, 'CMS_FEED_PULL_SECRET', problems);
  if (pullSecret && (pullSecret === inboundSecret || pullSecret === inboundSecretPrevious)) {
    problems.push('CMS_FEED_PULL_SECRET must differ from the webhook secrets (one secret per door)');
  }
  const consentRaw = (src.AUDIENCE_CONSENT_RULE ?? 'exclude_false').trim();
  if (consentRaw !== 'exclude_false') problems.push('AUDIENCE_CONSENT_RULE must be exclude_false (the only rule built)');
  const digestFromCms = src.DIGEST_AUDIENCE_FROM_CMS === 'true';
  // Design §7.1: two constants for one fact is how PR #50 happened — set one, not both.
  if (digestFromCms && (listEnv(src.DIGEST_PREMIUM_TAG_IDS).length > 0 || listEnv(src.DIGEST_FREE_EXCLUDE_TAG_IDS).length > 0)) {
    problems.push('DIGEST_AUDIENCE_FROM_CMS derives the tag ids: unset DIGEST_PREMIUM_TAG_IDS / DIGEST_FREE_EXCLUDE_TAG_IDS (set one, not both)');
  }
  const allowedIps = cmsAllowedIpsFrom(src, problems);
  const baseUrl = cmsBaseUrlFrom(src, allowedHosts, problems);
  return {
    // Webhook route + pulls write Postgres only. Off: the route answers 401 (contract v1.2) and boot logs `[audience] disabled …`.
    enabled: src.AUDIENCE_SYNC_ENABLED === 'true',
    // Off: the Mailercloud writer runs dry (counts only).
    writeMailercloud: src.AUDIENCE_SYNC_WRITE_MAILERCLOUD === 'true',
    // Derived digest targets + the send guard.
    digestFromCms,
    // The §6.3 lift path: re-subscribe through Mailercloud's POST /v1/contacts/resubscribe (comment only; behaviour unchanged).
    resubscribeWrites: src.AUDIENCE_RESUBSCRIBE_WRITES === 'true',
    // AUDIENCE_ERASE_IN_MAILERCLOUD was REMOVED (owner, 24 Oct; contract v1.3): the CMS deletes the
    // Mailercloud contact itself on an erasure and we never call a Mailercloud delete. The variable
    // is ignored if set (a boot warning says so).
    erasePathRemovedButSet: src.AUDIENCE_ERASE_IN_MAILERCLOUD !== undefined && src.AUDIENCE_ERASE_IN_MAILERCLOUD.trim() !== '',
    // Settings (not behaviour switches): owner Q1 / Q2 defaults.
    formerToFree: src.AUDIENCE_FORMER_TO_FREE !== 'false',
    // Brief 2026-11-08-free-cms-readers: a plain `free` CMS account becomes a FREE member (stored address,
    // the Free-reader tag), admitted into Mailercloud at most `freeAdmitPerDay` new members per IST day.
    // Off (default) = the rule is unchanged: a `free` account stays NONE. 0 a day = none admitted.
    freeReaders: src.AUDIENCE_FREE_READERS === 'true',
    freeAdmitPerDay: nonNegIntFrom(src, 'AUDIENCE_FREE_ADMIT_PER_DAY', 0),
    // Wait between CMS list pages (both pulls; owner 8 Nov, at the CMS's request). 0 = no pause.
    pullPagePauseMs: nonNegIntFrom(src, 'AUDIENCE_PULL_PAGE_PAUSE_MS', 2000),
    consentRule: 'exclude_false' as const,
    thresholds: {
      maxStaleHours: intFrom(src, 'AUDIENCE_MAX_STALE_HOURS', 26),
      premiumDeviationPct: pctFrom(src, 'AUDIENCE_PREMIUM_DEVIATION_PCT', 2),
      maxChangePct: pctFrom(src, 'AUDIENCE_MAX_CHANGE_PCT', 5),
      maxErasuresPerDay: intFrom(src, 'AUDIENCE_MAX_ERASURES_PER_DAY', 20),
      writeRps: intFrom(src, 'AUDIENCE_WRITE_RPS', 5),
    },
    cms: {
      // Door W (CMS → us). Two active during a rotation: current, then the previous one.
      inboundSecret,
      inboundSecretPrevious,
      // Door L (us → CMS). We sign with one secret; the CMS accepts two during its rotation.
      pullSecret,
      baseUrl,
      allowedHosts,
      // Empty = REJECT every webhook (fail closed), never allow-all.
      allowedIps,
    },
    mailercloud: {
      // A separate key from MAILERCLOUD_API_KEY, used only by the contact client (design §8.2).
      syncApiKey: secretFrom(src, 'MAILERCLOUD_SYNC_API_KEY', problems),
      listId: (src.AUDIENCE_MC_LIST_ID ?? '').trim(),
      tagPremium: (src.AUDIENCE_MC_TAG_PREMIUM ?? '').trim(),
      tagFormer: (src.AUDIENCE_MC_TAG_FORMER ?? '').trim(),
      tagNoMarketing: (src.AUDIENCE_MC_TAG_NO_MARKETING ?? '').trim(),
      // `TS Free reader (auto)`: FREE members only. Unset with AUDIENCE_FREE_READERS on = a boot warning and
      // no FREE writes (Premium / Former writes go on).
      tagFree: (src.AUDIENCE_MC_TAG_FREE ?? '').trim(),
      // `TS Newsletter (auto)`: set by the digest's "Send to other lists" only (never by the audience writer).
      tagNewsletter: (src.AUDIENCE_MC_TAG_NEWSLETTER ?? '').trim(),
      // Optional (M-5 fallback): a Mailercloud segment "tag = TS Premium (auto)" whose active_count the
      // nightly drift check compares with our applied Premium count. Unset → the tag's own count, if any.
      premiumSegmentId: (src.AUDIENCE_MC_PREMIUM_SEGMENT_ID ?? '').trim(),
    },
    problems,
  };
}

export type AudienceEnv = ReturnType<typeof parseAudienceEnv>;

/** Where READS_CMS_FROM starts when unset: the first FULL day on the new CMS (28 Sep is partial). */
export const READS_CMS_FROM_DEFAULT = '2026-09-29';

/**
 * Reads from the CMS (Feed 2, brief 2026-10-29-cms-reads). All default to today's behaviour:
 *  - CMS_VIEWS_ENABLED   the sync cron (+ the backfill script) may run;
 *  - READS_SOURCE        `ga` (today) | `cms`: which source every reader uses;
 *  - READS_CMS_FROM      the first date read from the CMS (GA before it), `YYYY-MM-DD`;
 *  - CMS_FEED_VIEWS_SECRET  door V's own HMAC secret (≥ 32 chars, never the pull / webhook secret).
 * The views path rides the existing CMS_FEED_BASE_URL host rules. Problems name variables, never values.
 */
export function parseReadsEnv(src: NodeJS.ProcessEnv) {
  const problems: string[] = [];
  const secret = secretFrom(src, 'CMS_FEED_VIEWS_SECRET', problems);
  const others = [src.CMS_FEED_PULL_SECRET, src.CMS_FEED_INBOUND_SECRET, src.CMS_FEED_INBOUND_SECRET_PREVIOUS].map((v) => (v ?? '').trim()).filter(Boolean);
  if (secret && others.includes(secret)) problems.push('CMS_FEED_VIEWS_SECRET must differ from the other door secrets (one secret per door)');
  const sourceRaw = (src.READS_SOURCE ?? 'ga').trim().toLowerCase();
  if (sourceRaw !== 'ga' && sourceRaw !== 'cms') problems.push('READS_SOURCE must be ga or cms (using ga)');
  let from = (src.READS_CMS_FROM ?? '').trim();
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(from) && new Date(`${from}T00:00:00Z`).toISOString().slice(0, 10) === from;
  if (from !== '' && !valid) problems.push(`READS_CMS_FROM must be YYYY-MM-DD (using ${READS_CMS_FROM_DEFAULT})`);
  if (!valid) from = READS_CMS_FROM_DEFAULT;
  return {
    enabled: src.CMS_VIEWS_ENABLED === 'true',
    secret,
    cron: (src.CMS_VIEWS_CRON ?? '17 */2 * * *').trim(),
    source: (sourceRaw === 'cms' ? 'cms' : 'ga') as 'ga' | 'cms',
    /** First date (IST day key) read from the CMS; dates before it come from GA. */
    cmsFrom: from,
    problems,
  };
}
export type ReadsEnv = ReturnType<typeof parseReadsEnv>;

/**
 * Door N — the signed daily list for the CMS's "your digest isn't reaching you" notice (brief 2026-11-09-digest-notice-list):
 *  - DIGEST_NOTICES_ENABLED          off (default): the door answers 404, as if it did not exist;
 *  - CMS_FEED_NOTICES_SECRET         the CMS signs its GET with it (≥ 32 chars, never another door's secret);
 *  - CMS_FEED_NOTICES_SECRET_PREVIOUS  accepted too during a rotation.
 * The IP fence is the audience one (`CMS_FEED_ALLOWED_IPS`). Problems name variables, never values; a fault never crashes the app.
 */
export function parseNoticesEnv(src: NodeJS.ProcessEnv) {
  const problems: string[] = [];
  const secret = secretFrom(src, 'CMS_FEED_NOTICES_SECRET', problems);
  const secretPrevious = secretFrom(src, 'CMS_FEED_NOTICES_SECRET_PREVIOUS', problems);
  const others = [src.CMS_FEED_PULL_SECRET, src.CMS_FEED_INBOUND_SECRET, src.CMS_FEED_INBOUND_SECRET_PREVIOUS, src.CMS_FEED_VIEWS_SECRET]
    .map((v) => (v ?? '').trim())
    .filter(Boolean);
  if ((secret && others.includes(secret)) || (secretPrevious && others.includes(secretPrevious))) {
    problems.push('CMS_FEED_NOTICES_SECRET must differ from the other door secrets (one secret per door)');
  }
  return { enabled: src.DIGEST_NOTICES_ENABLED === 'true', secret, secretPrevious, problems };
}
export type NoticesEnv = ReturnType<typeof parseNoticesEnv>;

/**
 * The webhook IP fence (design §5.1 step 2). Both sides in canonical form (`canonicalIp`), so
 * `::ffff:1.2.3.4` matches `1.2.3.4` and `2001:DB8::0:1` matches `2001:db8::1`. An EMPTY
 * allow-list, no IP, or an IP that does not parse is a rejection (fail closed).
 */
export function isCmsIpAllowed(ip: string | undefined | null, allowedIps: readonly string[]): boolean {
  if (allowedIps.length === 0) return false;
  const candidate = canonicalIp(ip);
  if (candidate === null) return false;
  return allowedIps.some((entry) => canonicalIp(entry) === candidate);
}

/**
 * The audience secrets, by variable name. `logSecrets()` masks their RAW values too, including a
 * value too short to be accepted (it counts as unset, but it is still somebody's secret).
 */
export const AUDIENCE_SECRET_NAMES = [
  'CMS_FEED_INBOUND_SECRET',
  'CMS_FEED_INBOUND_SECRET_PREVIOUS',
  'CMS_FEED_PULL_SECRET',
  'CMS_FEED_VIEWS_SECRET',
  'CMS_FEED_NOTICES_SECRET',
  'CMS_FEED_NOTICES_SECRET_PREVIOUS',
  'MAILERCLOUD_SYNC_API_KEY',
] as const;

/**
 * A LinkedIn page that posts with ANOTHER page's member token (one token with `w_organization_social` serves both pages).
 * `tokenFrom` names the page whose token it uses; `postFrom` is this page's OWN go-live time.
 */
export type SharedLinkedInPage = { orgUrn: string; postFrom: Date; tokenFrom: string };

const LINKEDIN_ORG_URN = /^urn:li:organization:\d+$/;
/** An ISO calendar date, with or without a time (`2026`, `04/11/2026` and `Nov 4` are NOT ISO; Date.parse alone would take them). */
const ISO_DATE_START = /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/;

/** A strict ISO date or time (see ISO_DATE_START), or null. The one check behind LINKEDIN_ACADEMY_POST_FROM and the all-pushes times. */
export function parseIsoTime(raw: string | undefined): Date | null {
  const s = (raw ?? '').trim();
  if (!ISO_DATE_START.test(s)) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}

/**
 * The "every push posts" switches (brief 2026-11-04-academy-store-posts): one per page, each OFF unless it holds a strict ISO time,
 * validated exactly like LINKEDIN_ACADEMY_POST_FROM. From that time on, the page posts EVERY push (taxscan.in articles, academy
 * courses, shop products), one post per push, repeats included; a push before it follows today's rule (one post per article) for
 * good, so switching on never floods the page with the past. `off` says why a page is still on today's rule, in fixed words naming
 * the variable, never its value; it is what the worker's one boot line per page prints. Pure (takes the source as a parameter).
 */
export const ALL_PUSHES_FROM_VARS = {
  linkedinTaxscan: 'LINKEDIN_TAXSCAN_ALL_PUSHES_FROM',
  linkedinAcademy: 'LINKEDIN_ACADEMY_ALL_PUSHES_FROM',
  facebook: 'FACEBOOK_ALL_PUSHES_FROM',
} as const;

/**
 * The WhatsApp queue's own "every push gets a row" switch (brief 2026-11-05-whatsapp-every-push), parsed with the same
 * `parseAllPushesFrom`. Deliberately NOT in `ALL_PUSHES_FROM_VARS`: that list is the LinkedIn / Facebook pages' (their tests pin it).
 */
export const WHATSAPP_ALL_PUSHES_FROM_VAR = 'WHATSAPP_ALL_PUSHES_FROM';

/**
 * The "any link" switch (brief 2026-11-07-social-every-link): ONE strict ISO time for all four channels (LinkedIn Taxscan, LinkedIn
 * Academy, Facebook, WhatsApp). From it on, a push to ANY other allowed page (a shop collection, the pricing page, the home page) is
 * posted like an article, course or product; a push before it is never posted for this reason, however old or new. Unset or invalid =
 * off: those pushes make no row anywhere. Parsed with the same `parseAllPushesFrom`. Never move it earlier.
 */
export const SOCIAL_ANY_LINK_FROM_VAR = 'SOCIAL_ANY_LINK_FROM';

export function parseAllPushesFrom(src: NodeJS.ProcessEnv, name: string): { at: Date | null; off: string | null } {
  const raw = (src[name] ?? '').trim();
  if (!raw) return { at: null, off: `${name} is not set` };
  const at = parseIsoTime(raw);
  return at ? { at, off: null } : { at: null, off: `${name} is not a valid ISO time` };
}

/**
 * The Telegram channel (brief 2026-11-09-telegram-channel). It is ACTIVE only when ALL FOUR are valid:
 *   TELEGRAM_POSTING_ENABLED  `true`
 *   TELEGRAM_BOT_TOKEN        the bot's token (`<digits>:<secret>`); it sits in the Bot API URL path, so it is redacted everywhere
 *   TELEGRAM_CHANNEL          `@channelname` or a numeric `-100…` id
 *   TELEGRAM_POST_FROM        a strict ISO time; it is also the every-push time (nothing pushed before it is ever posted)
 * Anything else (the flag off, any variable missing or invalid) leaves it OFF: no rows, no failures, no refusal to start. Pure (takes the
 * source as a parameter) so tests can feed it any input. `off` says why in fixed words that NAME the variables and never print a value; it
 * is what the one boot line shows.
 */
export const TELEGRAM_TOKEN_SHAPE = /^\d{5,20}:[A-Za-z0-9_-]{20,}$/;
export const TELEGRAM_CHANNEL_SHAPE = /^(?:@[A-Za-z][A-Za-z0-9_]{3,31}|-100\d{5,15})$/;
export type TelegramConfig = { token: string; channel: string; postFrom: Date };
export function parseTelegramEnv(src: NodeJS.ProcessEnv): { enabled: boolean; config: TelegramConfig | null; off: string | null } {
  const enabled = (src.TELEGRAM_POSTING_ENABLED ?? '').trim() === 'true';
  if (!enabled) return { enabled: false, config: null, off: 'TELEGRAM_POSTING_ENABLED is not true' };
  const token = (src.TELEGRAM_BOT_TOKEN ?? '').trim();
  const channel = (src.TELEGRAM_CHANNEL ?? '').trim();
  const rawFrom = (src.TELEGRAM_POST_FROM ?? '').trim();
  const postFrom = parseIsoTime(rawFrom);
  const problems: string[] = [];
  if (!token) problems.push('TELEGRAM_BOT_TOKEN is not set');
  else if (!TELEGRAM_TOKEN_SHAPE.test(token)) problems.push('TELEGRAM_BOT_TOKEN is not a valid bot token');
  if (!channel) problems.push('TELEGRAM_CHANNEL is not set');
  else if (!TELEGRAM_CHANNEL_SHAPE.test(channel)) problems.push('TELEGRAM_CHANNEL is not a valid @name or -100… id');
  if (!rawFrom) problems.push('TELEGRAM_POST_FROM is not set');
  else if (!postFrom) problems.push('TELEGRAM_POST_FROM is not a valid ISO time');
  if (problems.length > 0 || !postFrom) return { enabled: true, config: null, off: problems.join('; ') };
  return { enabled: true, config: { token, channel, postFrom }, off: null };
}

/**
 * The daily subscriber snapshot (brief 2026-12-03-subscriber-daily-snapshot). It writes one SubscriberDailySnapshot row per IST day
 * and needs BOTH of:
 *   SUBSCRIBER_SNAPSHOT_ENABLED  `true`
 *   SUBSCRIBER_SNAPSHOT_FROM     a real calendar date, `YYYY-MM-DD`: no day before it is ever written (the switch-on day is the first one)
 * Anything else leaves it OFF, with no rows and no refusal to start. Pure, so tests can feed it any input. `off` names the variable and
 * never prints a value; it is what the one boot line shows.
 */
export type SubscriberSnapshotConfig = { enabled: boolean; from: string | null; off: string | null };
export function parseSubscriberSnapshotEnv(src: NodeJS.ProcessEnv): SubscriberSnapshotConfig {
  if ((src.SUBSCRIBER_SNAPSHOT_ENABLED ?? '').trim() !== 'true') {
    return { enabled: false, from: null, off: 'SUBSCRIBER_SNAPSHOT_ENABLED is not true' };
  }
  const from = (src.SUBSCRIBER_SNAPSHOT_FROM ?? '').trim();
  const t = Date.parse(`${from}T00:00:00.000Z`);
  // Round-trips, so 2026-02-30 (which Date would roll into March) and 2026-13-45 (NaN) are both refused.
  const real = /^\d{4}-\d{2}-\d{2}$/.test(from) && !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === from;
  if (!from) return { enabled: false, from: null, off: 'SUBSCRIBER_SNAPSHOT_FROM is not set' };
  if (!real) return { enabled: false, from: null, off: 'SUBSCRIBER_SNAPSHOT_FROM is not a valid YYYY-MM-DD date' };
  return { enabled: true, from, off: null };
}

/**
 * The Taxscan Academy LinkedIn page (brief 2026-11-04-linkedin-academy-page). It posts the SAME articles as the Taxscan page, with
 * the Taxscan page's token. It is ACTIVE only when BOTH variables are valid:
 *   LINKEDIN_ACADEMY_ORG_URN    `urn:li:organization:<digits>`
 *   LINKEDIN_ACADEMY_POST_FROM  an ISO date or time; nothing pushed before it is ever posted to Academy (its own go-live)
 * Anything else (neither set, only one set, either one invalid) leaves it OFF: no rows, no failures, no refusal to start.
 * Pure (takes the source as a parameter) so tests can feed it any input. `off` says why in fixed words naming the variables,
 * never their values; it is the one boot line the worker prints.
 */
export function parseLinkedInAcademyEnv(src: NodeJS.ProcessEnv): { page: SharedLinkedInPage | null; off: string | null } {
  return parseSharedLinkedInPage(src, 'ACADEMY');
}

/**
 * The Shopscan LinkedIn page (brief 2026-11-09-linkedin-shopscan-page): built exactly like Academy, with its own variables
 * LINKEDIN_SHOPSCAN_ORG_URN and LINKEDIN_SHOPSCAN_POST_FROM, the Taxscan page's token and its own go-live. From that go-live it posts
 * EVERY push (there is no LINKEDIN_SHOPSCAN_ALL_PUSHES_FROM: see `pageAllPushesFrom`).
 */
export function parseLinkedInShopscanEnv(src: NodeJS.ProcessEnv): { page: SharedLinkedInPage | null; off: string | null } {
  return parseSharedLinkedInPage(src, 'SHOPSCAN');
}

/**
 * ONE parser for a page that posts with the Taxscan page's token (Academy, Shopscan): `prefix` is the page's name in its variables
 * (`ACADEMY` → LINKEDIN_ACADEMY_ORG_URN / LINKEDIN_ACADEMY_POST_FROM). Active only when BOTH are valid; anything else is OFF with a
 * reason in fixed words that name the variables, never their values. The words are Academy's since 2026-11-04 and must not change.
 */
export function parseSharedLinkedInPage(src: NodeJS.ProcessEnv, prefix: string): { page: SharedLinkedInPage | null; off: string | null } {
  const urnVar = `LINKEDIN_${prefix}_ORG_URN`;
  const fromVar = `LINKEDIN_${prefix}_POST_FROM`;
  const urn = (src[urnVar] ?? '').trim();
  const from = (src[fromVar] ?? '').trim();
  if (!urn && !from) return { page: null, off: `not configured (it needs both ${urnVar} and ${fromVar})` };
  const t = ISO_DATE_START.test(from) ? Date.parse(from) : Number.NaN;
  const bad: string[] = [];
  if (!LINKEDIN_ORG_URN.test(urn)) bad.push(`${urnVar} is missing or not urn:li:organization:<digits>`);
  if (Number.isNaN(t)) bad.push(`${fromVar} is missing or not a valid ISO time`);
  if (bad.length) return { page: null, off: bad.join('; ') };
  return { page: { orgUrn: urn, postFrom: new Date(t), tokenFrom: 'taxscan' }, off: null };
}

/** A Facebook page id (it goes into a URL path, so digits only) and a Page access token (printable, no whitespace; real ones are 100+ characters). */
export const FACEBOOK_PAGE_ID_SHAPE = /^\d{5,25}$/;
export const FACEBOOK_TOKEN_SHAPE = /^[\x21-\x7e]{20,}$/;

/** A Facebook page that posts EVERY push of the Taxscan portal besides the Taxscan page itself (Shopscan, Academy): its own id, token and go-live. */
export type SharedFacebookPage = { pageId: string; accessToken: string; postFrom: Date };

/** The Shopscan Facebook page (brief 2026-11-12-facebook-shopscan-page, facebook.com/shopscan.in): see `parseSharedFacebookPage`. */
export function parseFacebookShopscanEnv(src: NodeJS.ProcessEnv): { page: SharedFacebookPage | null; off: string | null } {
  return parseSharedFacebookPage(src, 'SHOPSCAN');
}

/** The Taxscan Academy Facebook page (brief 2026-11-27-facebook-academy-page, facebook.com/taxscanacademy): built exactly like Shopscan. */
export function parseFacebookAcademyEnv(src: NodeJS.ProcessEnv): { page: SharedFacebookPage | null; off: string | null } {
  return parseSharedFacebookPage(src, 'ACADEMY');
}

/**
 * ONE parser for a shared Facebook page (Shopscan, Academy): `prefix` is the page's name in its variables. Such a page posts every push
 * the Taxscan page posts, with the same text, hashtags and Compose picture, but with ITS OWN page id and Page access token. It is ACTIVE
 * only when ALL THREE variables are valid (here for `ACADEMY`):
 *   FACEBOOK_ACADEMY_PAGE_ID     digits (the same rule as the Taxscan page's)
 *   FACEBOOK_ACADEMY_PAGE_TOKEN  a Page access token (the same rule; Railway only, never in a file)
 *   FACEBOOK_ACADEMY_POST_FROM   an ISO date or time: its own go-live. From it on the page posts EVERY push; nothing pushed before it is
 *                                ever posted there, whatever FACEBOOK_POST_FROM says (there is no ..._ALL_PUSHES_FROM of its own)
 * Anything else (none set, only some set, any one invalid) leaves it OFF: no rows, no failures, and NO refusal to start (the Taxscan
 * page's own rule is untouched). FACEBOOK_POSTING_ENABLED still governs everything; the worker adds that. Pure (takes the source as a
 * parameter). `off` says why in fixed words naming the variables, never their values; it is the one boot line the worker prints.
 */
export function parseSharedFacebookPage(src: NodeJS.ProcessEnv, prefix: 'SHOPSCAN' | 'ACADEMY'): { page: SharedFacebookPage | null; off: string | null } {
  const idVar = `FACEBOOK_${prefix}_PAGE_ID`;
  const tokenVar = `FACEBOOK_${prefix}_PAGE_TOKEN`;
  const fromVar = `FACEBOOK_${prefix}_POST_FROM`;
  const pageId = (src[idVar] ?? '').trim();
  const accessToken = (src[tokenVar] ?? '').trim();
  const from = (src[fromVar] ?? '').trim();
  if (!pageId && !accessToken && !from) return { page: null, off: `not configured (it needs ${idVar}, ${tokenVar} and ${fromVar})` };
  const t = ISO_DATE_START.test(from) ? Date.parse(from) : Number.NaN;
  const bad: string[] = [];
  if (!FACEBOOK_PAGE_ID_SHAPE.test(pageId)) bad.push(`${idVar} is missing or not digits`);
  if (!FACEBOOK_TOKEN_SHAPE.test(accessToken)) bad.push(`${tokenVar} is missing or not a valid page token`);
  if (Number.isNaN(t)) bad.push(`${fromVar} is missing or not a valid ISO time`);
  if (bad.length) return { page: null, off: bad.join('; ') };
  return { page: { pageId, accessToken, postFrom: new Date(t) }, off: null };
}

/**
 * ONE PAGE, ONE ID (brief 2026-11-27-duplicate-page-guard). A channel's shared pages are read in `order`; a page that is otherwise valid but
 * carries the Taxscan page's id, or the id of an earlier shared page that is on, is left OUT: it would post every push twice. A page that is
 * off holds no id, so it never blocks a later one. Ids are compared as the parsers read them (trimmed, otherwise exactly). `pages` is the
 * channel's `sharedPages`; `off` says why each other page is off (the parser's words, or the clash), naming variables and pages, never an id.
 * The env and the workers' boot lines both read this one result. Pure.
 */
function sharedPagesByUniqueId<P>(o: {
  order: readonly string[];
  taxscanId: string;
  parse: (name: string) => { page: P | null; off: string | null };
  idOf: (page: P) => string;
  idVarOf: (name: string) => string;
}): { pages: Record<string, P>; off: Record<string, string> } {
  const pages: Record<string, P> = {};
  const off: Record<string, string> = {};
  const holder = new Map<string, string>(); // id → the page that posts to it
  if (o.taxscanId) holder.set(o.taxscanId, 'taxscan');
  for (const name of o.order) {
    const r = o.parse(name);
    if (!r.page) {
      off[name] = r.off ?? 'not configured';
      continue;
    }
    const other = holder.get(o.idOf(r.page));
    if (other) {
      off[name] = `${o.idVarOf(name)} is the same page as ${other} (it would post every push twice)`;
      continue;
    }
    holder.set(o.idOf(r.page), name);
    pages[name] = r.page;
  }
  return { pages, off };
}

/** The shared pages of each channel, in the order a tick handles them after Taxscan (also the order in which an id is first claimed). */
export const FACEBOOK_SHARED_ORDER = ['shopscan', 'academy'] as const;
export const LINKEDIN_SHARED_ORDER = ['academy', 'shopscan'] as const;

/** Facebook's shared pages that are on, and why each other one is off. */
export function facebookSharedPages(src: NodeJS.ProcessEnv): { pages: Record<string, SharedFacebookPage>; off: Record<string, string> } {
  return sharedPagesByUniqueId<SharedFacebookPage>({
    order: FACEBOOK_SHARED_ORDER,
    taxscanId: (src.FACEBOOK_TAXSCAN_PAGE_ID ?? '').trim(),
    parse: (name) => parseSharedFacebookPage(src, name.toUpperCase() as 'SHOPSCAN' | 'ACADEMY'),
    idOf: (page) => page.pageId,
    idVarOf: (name) => `FACEBOOK_${name.toUpperCase()}_PAGE_ID`,
  });
}

/** LinkedIn's shared pages that are on, and why each other one is off. */
export function linkedinSharedPages(src: NodeJS.ProcessEnv): { pages: Record<string, SharedLinkedInPage>; off: Record<string, string> } {
  return sharedPagesByUniqueId<SharedLinkedInPage>({
    order: LINKEDIN_SHARED_ORDER,
    taxscanId: (src.LINKEDIN_TAXSCAN_ORG_URN ?? '').trim(),
    parse: (name) => parseSharedLinkedInPage(src, name.toUpperCase()),
    idOf: (page) => page.orgUrn,
    idVarOf: (name) => `LINKEDIN_${name.toUpperCase()}_ORG_URN`,
  });
}

/**
 * The daily LinkedIn quota guard (briefs 2026-11-09-linkedin-shopscan-page + Follow-up 1). All pages post with ONE member token on
 * the Development tier: 100 `posts` CREATE calls per member per 24 h. Counting today's (IST day) create attempts across ALL pages, a
 * page below holds ITSELF once the count reaches its threshold, so the Taxscan page (never held) keeps room: Academy first, then
 * Shopscan. Invalid or unset → the default (an invalid one also says so in the boot note). Pure (takes the source as a parameter).
 */
export const LINKEDIN_HEADROOM_VARS = {
  academy: 'LINKEDIN_ACADEMY_DAILY_HEADROOM',
  shopscan: 'LINKEDIN_SHOPSCAN_DAILY_HEADROOM',
} as const;
export const LINKEDIN_HEADROOM_DEFAULTS: Readonly<Record<keyof typeof LINKEDIN_HEADROOM_VARS, number>> = { academy: 75, shopscan: 85 };
export const LINKEDIN_DAILY_LIMIT = 100;

export function parseLinkedInHeadroom(src: NodeJS.ProcessEnv, page: keyof typeof LINKEDIN_HEADROOM_VARS): { value: number; note: string | null } {
  const name = LINKEDIN_HEADROOM_VARS[page];
  const dflt = LINKEDIN_HEADROOM_DEFAULTS[page];
  const raw = (src[name] ?? '').trim();
  if (!raw) return { value: dflt, note: null };
  const n = Number(raw);
  if (/^\d+$/.test(raw) && n >= 1 && n <= LINKEDIN_DAILY_LIMIT) return { value: n, note: null };
  return { value: dflt, note: `${name} is not a whole number from 1 to ${LINKEDIN_DAILY_LIMIT} (using ${dflt})` };
}

// ─── "Sign in with Taxscan CMS" (brief 2026-12-03-cms-sso; contract CMS OIDC v1) ─────────────────────────────────────────────

export type SsoMode = 'off' | 'both' | 'sso_only';

export type SsoEnv = {
  /** The EFFECTIVE mode: `off` whenever the request is invalid or a variable is missing (never half-on). */
  mode: SsoMode;
  /** What SSO_MODE asked for, trimmed and lower-cased ('' = unset). Only the boot line reads it. */
  requested: string;
  /** Why the effective mode is `off` although something else was asked for. Names variables, never values. */
  off: string | null;
  /** The CMS issuer, compared as an EXACT string (`iss` in every token and in the callback). */
  issuer: string;
  clientId: string;
  /** Railway only. Never logged, never in a URL, never in the browser. */
  clientSecret: string;
  /** Must equal the registered redirect URI character for character. Never built from `Host` / `X-Forwarded-*`. */
  redirectUri: string;
  /** Must equal the registered post-logout URI character for character. */
  postLogoutUri: string;
};

const SSO_DEFAULT_REDIRECT_URI = 'https://push.taxscan.in/api/auth/sso/callback';
const SSO_DEFAULT_POST_LOGOUT_URI = 'https://push.taxscan.in/admin/login';

/** https always; plain http only on a loopback host outside production (the tests' fake provider, a developer's machine). */
export function ssoUrlOk(raw: string, production: boolean): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (u.protocol === 'https:') return true;
  return !production && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
}

/**
 * The switch and its settings (brief 2026-12-03-cms-sso §1). `SSO_MODE` = off (default) | both | sso_only. Any mode other than off
 * with a missing or malformed value stays OFF, and `off` names the variable (never its value): the one boot line prints it, and
 * nothing is ever half-configured. Pure (takes the source as a parameter).
 */
export function parseSsoConfig(src: NodeJS.ProcessEnv): SsoEnv {
  const production = (src.NODE_ENV ?? '') === 'production';
  const requested = (src.SSO_MODE ?? '').trim().toLowerCase();
  const issuer = (src.SSO_ISSUER ?? '').trim();
  const clientId = (src.SSO_CLIENT_ID ?? '').trim();
  const clientSecret = (src.SSO_CLIENT_SECRET ?? '').trim();
  const redirectUri = (src.SSO_REDIRECT_URI ?? '').trim() || SSO_DEFAULT_REDIRECT_URI;
  const postLogoutUri = (src.SSO_POST_LOGOUT_URI ?? '').trim() || SSO_DEFAULT_POST_LOGOUT_URI;
  const base = { requested, issuer, clientId, clientSecret, redirectUri, postLogoutUri };
  if (requested === '' || requested === 'off') return { ...base, mode: 'off', off: null };
  if (requested !== 'both' && requested !== 'sso_only') return { ...base, mode: 'off', off: 'SSO_MODE must be off, both or sso_only' };
  const missing: string[] = [];
  if (!issuer) missing.push('SSO_ISSUER');
  if (!clientId) missing.push('SSO_CLIENT_ID');
  if (!clientSecret) missing.push('SSO_CLIENT_SECRET');
  if (missing.length) return { ...base, mode: 'off', off: `${missing.join(', ')} not set` };
  const bad: string[] = [];
  if (!ssoUrlOk(issuer, production)) bad.push('SSO_ISSUER');
  if (!ssoUrlOk(redirectUri, production)) bad.push('SSO_REDIRECT_URI');
  if (!ssoUrlOk(postLogoutUri, production)) bad.push('SSO_POST_LOGOUT_URI');
  if (bad.length) return { ...base, mode: 'off', off: `${bad.join(', ')} is not a valid https URL` };
  return { ...base, mode: requested, off: null };
}

/** The one boot line: `[sso] off` / `[sso] off (…why…)` / `[sso] both (issuer …, client …)`. Never the secret. */
export function ssoBootLine(sso: Pick<SsoEnv, 'mode' | 'requested' | 'off' | 'issuer' | 'clientId'>): string {
  if (sso.mode === 'off') return sso.off ? `[sso] off (SSO_MODE=${sso.requested} was asked for, but ${sso.off})` : '[sso] off';
  return `[sso] ${sso.mode} (issuer ${sso.issuer}, client ${sso.clientId})`;
}

export const env = {
  port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000,
  // How long a SIGTERM waits for requests and job runs before cutting them (src/lib/shutdown.ts). Default 25 000; railway waits 30 s.
  shutdownGraceMs: parseShutdownGraceMs(process.env.SHUTDOWN_GRACE_MS),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  allowedOrigins,
  adminToken: process.env.ADMIN_TOKEN ?? '',
  sessionCookieSecret: process.env.SESSION_COOKIE_SECRET ?? '',
  vapid: {
    publicKey: process.env.VAPID_PUBLIC_KEY ?? '',
    privateKey: process.env.VAPID_PRIVATE_KEY ?? '',
    subject: process.env.VAPID_SUBJECT ?? '',
  },
  send: {
    freqCapPerDay: Number.isFinite(parsedCap) && parsedCap > 0 ? parsedCap : 4,
    concurrency: Number.isFinite(parsedConcurrency) && parsedConcurrency > 0 ? parsedConcurrency : 10,
    quietStart: process.env.QUIET_HOURS_START ?? '23:00',
    quietEnd: process.env.QUIET_HOURS_END ?? '07:00',
    // SEND_MODE: 'capture_only' (default) keeps the RSS poller storing items
    // as DRAFT campaigns without dispatching, so iZooto and our system can
    // run in parallel without double-sending. Flip to 'live' to take over.
    mode: process.env.SEND_MODE === 'live' ? ('live' as const) : ('capture_only' as const),
    // Minimum minutes between two notifications to the SAME subscriber. Guards
    // against burst fatigue (and the unsubscribes it causes) when several
    // articles publish close together: a subscriber who got a push inside this
    // window is skipped for the next campaign. Complements the daily freq cap
    // (which limits volume, not spacing). 0 disables the cooldown.
    minGapMinutes: nonNegIntEnv('MIN_GAP_MINUTES', 30),
  },
  rss: {
    enabled: process.env.RSS_ENABLED === 'true',
    feeds: parseRssFeeds(),
    cron: process.env.RSS_POLL_CRON ?? '*/5 * * * *',
    tz: 'Asia/Kolkata',
    portal: 'taxscan',
    // Editorial classifier (SEND_PACING_PLAN.md Stage 1). When true, the poller
    // classifies each article by title and, in `live` mode, dispatches only
    // QUALIFIED (allow-list) items; FALLBACK (ITAT/CESTAT/NCLAT/NCLT) and REVIEW
    // (unclassified) items are captured as DRAFT and held, not sent. Default
    // false = legacy "send everything" behaviour, so the code can ship dark and
    // be switched on deliberately. Classification is recorded on every item
    // regardless of this flag; only the hold/route behaviour is gated.
    editorialFilter: process.env.RSS_EDITORIAL_FILTER === 'true',
  },
  // Duplicate-title guard. taxscan occasionally publishes the SAME story twice
  // as two posts with different ids/slugs; GUID dedupe can't see that (different
  // guid = new article), so the second copy classifies and pushes as fresh news.
  // Observed 2026-07-28: subscribers got one headline 3× in 23h, and when the
  // desk later deleted one of the two posts the notification pointing at it
  // dead-ended on a 404. When ON, an article whose normalised title was already
  // captured within `windowHours` is routed to REVIEW instead of the auto queue —
  // defer-not-drop, so an editor decides (same treatment job posts already get).
  // Default off; a legitimately recurring headline (e.g. the weekly Round-Up)
  // lands in Review rather than being suppressed.
  duplicateTitleGuard: {
    enabled: process.env.DUPLICATE_TITLE_GUARD_ENABLED === 'true',
    windowHours: intEnv('DUPLICATE_TITLE_WINDOW_HOURS', 72),
  },
  // Pre-push link check. The pacer HEADs the article URL immediately before
  // dispatch and archives (EXPIRED) anything the CMS has already deleted, so a
  // post pulled between capture and its send slot never goes out as a dead link.
  // FAIL-OPEN by design: only an explicit 404/410 counts as dead — timeouts,
  // network errors and 5xx all send as normal, because a flaky check must never
  // block the channel. Default off.
  /**
   * Soft-prompt v2 (2026-10-15): a yes/no ask with no topic chips that may also
   * appear on a reader's first page, after real engagement. Off = the original
   * prompt. Served to the SDK via /api/config.
   */
  softPrompt: {
    v2: process.env.SOFT_PROMPT_V2 === 'true',
    /**
     * 2026-11-03: the scroll trigger counts only a real reader's scroll (a trusted input, a full window scrolled, a page at
     * least two windows tall, a visible tab). Off = today's rule byte for byte. Served to the SDK via /api/config.
     */
    realScroll: process.env.SOFT_PROMPT_REAL_SCROLL === 'true',
    /**
     * 2026-12-03 (brief 2026-12-03-prompt-second-chance): a reader who tapped Allow on our card but closed or ignored the browser's own
     * prompt (PROMPT_IGNORED) is asked again after 1 day instead of 7, ONCE per browser, with a "finish turning on alerts" line on the
     * card. Our own No / x / Esc and a browser Block keep their waits. Off = every dismissal is 7 days, as before. Served to the SDK via
     * /api/config.promptSecondChance.
     */
    secondChance: process.env.SOFT_PROMPT_SECOND_CHANCE === 'true',
  },
  linkCheck: {
    enabled: process.env.LINK_CHECK_ENABLED === 'true',
    timeoutMs: intEnv('LINK_CHECK_TIMEOUT_MS', 5000),
  },
  sweeper: {
    enabled: process.env.SWEEPER_ENABLED === 'true',
    cron: process.env.SWEEPER_CRON ?? '* * * * *',
  },
  // Editorial pacer (SEND_PACING_PLAN.md Stage 2). Releases one queued article
  // per global spacing slot, best-first, up to a daily ceiling. Requires the
  // editorial filter (RSS_EDITORIAL_FILTER) — when the pacer is on the poller
  // QUEUES qualified articles as DRAFT instead of sending them immediately, and
  // the pacer dispatches them on the slot schedule. Default off = no pacing
  // (Stage-1 behaviour: qualified sends immediately on capture).
  pacer: {
    enabled: process.env.PACER_ENABLED === 'true',
    cron: process.env.PACER_CRON ?? '* * * * *',
    spacingMinutes: nonNegIntEnv('SEND_SPACING_MINUTES', 45),
    dailyCeiling: nonNegIntEnv('DAILY_SEND_CEILING', 20),
  },
  // Morning backfill (SEND_PACING_PLAN.md §5a). When ON, otherwise-empty morning
  // slots (after quiet hours, before MORNING_BACKFILL_UNTIL, and only while today
  // has produced NO qualified article yet) are filled from YESTERDAY's articles:
  // re-send yesterday's SC → Bombay HC → other HC first, else yesterday's unsent
  // other-category items, else yesterday's best-clicked other-category items.
  // Each yesterday article is re-used at most once per day. Default off.
  backfill: {
    enabled: process.env.MORNING_BACKFILL_ENABLED === 'true',
    until: process.env.MORNING_BACKFILL_UNTIL ?? '12:00',
  },
  // Weekly/monthly coverage report emails (internal). Default off; needs email
  // configured. Crons are IST (env.rss.tz): Monday 07:00 weekly, 1st 07:00 monthly.
  reports: {
    enabled: process.env.REPORTS_ENABLED === 'true',
    weeklyCron: process.env.REPORT_WEEKLY_CRON ?? '0 7 * * 1',
    monthlyCron: process.env.REPORT_MONTHLY_CRON ?? '0 7 1 * *',
  },
  // Reads from the CMS (Feed 2): the sync flag, READS_SOURCE, READS_CMS_FROM, door V's secret. See parseReadsEnv.
  cmsViews: parseReadsEnv(process.env),
  // Per-article read counts synced from the GA4 Data API into ArticleReadStat
  // (src/services/gaReads.ts). Default off. Credentials: GA_SERVICE_ACCOUNT_JSON
  // holds the service-account key JSON inline (Railway), else the key is read
  // from GA_SERVICE_ACCOUNT_FILE on disk (local dev; gitignored). The sync
  // re-fetches a rolling lookback window because GA settles late (24-48h).
  gaReads: {
    enabled: process.env.GA_READS_ENABLED === 'true',
    cron: process.env.GA_READS_CRON ?? '15 */2 * * *',
    propertyId: process.env.GA_PROPERTY_ID ?? '258445828',
    lookbackDays: intEnv('GA_READS_LOOKBACK_DAYS', 3),
    // Daily build of the cached "Reads" report (bench/category × trailing
    // windows). IST, after the nightly sweepers.
    reportCron: process.env.GA_READS_REPORT_CRON ?? '45 5 * * *',
    serviceAccountJson: process.env.GA_SERVICE_ACCOUNT_JSON ?? '',
    serviceAccountFile: process.env.GA_SERVICE_ACCOUNT_FILE ?? 'ga-service-account.json',
  },
  // Google Discover / Google News pickup, synced from the Search Console Search
  // Analytics API into ArticleSurfaceStat (src/services/searchSurfaces.ts).
  // Default off. Reuses the GA service-account key, but Search Console does NOT
  // inherit GA permissions — the service account must ALSO be added under
  // Search Console → Settings → Users and permissions (Restricted is enough),
  // and the Search Console API enabled in the same GCP project.
  //
  // `siteUrl` must match how the property is registered, and the two spellings
  // are not interchangeable: a domain property is `sc-domain:taxscan.in`, a
  // URL-prefix property is `https://www.taxscan.in/` (trailing slash included).
  // Lookback defaults to 7 days — longer than the GA sync's 3, because Search
  // Console settles 2-3 days late and back-fills as it does.
  searchConsole: {
    enabled: process.env.SEARCH_CONSOLE_ENABLED === 'true',
    siteUrl: process.env.SEARCH_CONSOLE_SITE_URL ?? '',
    cron: process.env.SEARCH_CONSOLE_CRON ?? '40 */6 * * *',
    lookbackDays: intEnv('SEARCH_CONSOLE_LOOKBACK_DAYS', 7),
  },
  // Off-platform disaster copy. Exports the irreplaceable tables as gzipped
  // NDJSON to S3-compatible object storage (Cloudflare R2) — see docs/BACKUPS.md.
  //
  // WHY THIS EXISTS SEPARATELY FROM RAILWAY'S VOLUME BACKUPS: those are
  // copy-on-write snapshots that share blocks with the live volume, "wiping a
  // volume deletes all backups", and they can only be restored back into the
  // same Railway project. They cover a bad migration; they cover nothing about
  // losing Railway itself — which happened for 2.5 days on 2026-09-01, with the
  // data intact and completely unreachable.
  //
  // Default off. `endpoint` is derived from the account id when left empty.
  backup: {
    enabled: process.env.BACKUP_ENABLED === 'true',
    // 02:20 IST daily — quiet hours, before the morning traffic. Daily rather
    // than weekly because each copy is ~3 MB: with a short retention window,
    // frequency is what gives you usable recovery points, and it costs nothing.
    cron: process.env.BACKUP_CRON ?? '20 2 * * *',
    bucket: process.env.R2_BUCKET ?? '',
    accountId: process.env.R2_ACCOUNT_ID ?? '',
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
    endpoint: process.env.R2_ENDPOINT ?? '',
    prefix: process.env.BACKUP_PREFIX ?? 'taxscan-push',
    // Objects older than this are deleted after a successful upload. R2's free
    // tier is 10 GB and one export is ~3 MB, so this is about tidiness, not cost.
    keepDays: intEnv('BACKUP_KEEP_DAYS', 180),
  },
  // No-miss backstop: periodically reconcile against taxscan's complete daily
  // sitemap and capture any article the RSS feeds missed (feeds only show the
  // latest ~11 per poll). Default off.
  reconciler: {
    enabled: process.env.RECONCILER_ENABLED === 'true',
    cron: process.env.RECONCILER_CRON ?? '*/20 * * * *',
    sitemapUrl: process.env.RECONCILER_SITEMAP ?? 'https://www.taxscan.in/news-sitemap-daily.xml',
  },
  // Retention: auto-archive (status EXPIRED) DRAFT articles never sent within
  // RETENTION_DAYS, so the Queue/Review backlog stays bounded. 0 = disabled.
  retention: {
    days: intEnv('RETENTION_DAYS', 0),
    cron: process.env.RETENTION_CRON ?? '30 3 * * *',
  },
  // Event retention (src/sweepers/eventRetention.ts). Bounds the delivery log
  // to a rolling window by folding old SENT/CLICKED/FAILED rows into per-
  // campaign and lifetime roll-ups and deleting them; DISMISSED goes at any
  // age (no reader). Nothing reads a SENT row older than 7 days except to
  // count it, so 30 is generous. Default OFF: it deletes rows, so it is
  // switched on deliberately — dry-run first with `npm run event-retention`.
  eventRetention: {
    enabled: process.env.EVENT_RETENTION_ENABLED === 'true',
    cron: process.env.EVENT_RETENTION_CRON ?? '30 3 * * *', // 03:30 IST, after the audit sweep
    days: intEnv('EVENT_RETENTION_DAYS', 30),
    batchSize: intEnv('EVENT_RETENTION_BATCH', 5000),
    // Batches per nightly run. 0 = until the backlog is clear. The default
    // caps a run at 2M rows so a first pass over a large backlog is bounded;
    // the next night continues from where it stopped.
    maxBatches: nonNegIntEnv('EVENT_RETENTION_MAX_BATCHES', 400),
  },
  // Daily subscriber snapshot (src/services/subscriberSnapshot.ts, brief 2026-12-03-subscriber-daily-snapshot). Default OFF; needs
  // SUBSCRIBER_SNAPSHOT_ENABLED=true AND SUBSCRIBER_SNAPSHOT_FROM=YYYY-MM-DD (the deploy day: no earlier day is ever written).
  subscriberSnapshot: parseSubscriberSnapshotEnv(process.env),
  // Digest retention (src/sweepers/digestRetention.ts, design task 11). Folds EmailEvent
  // rows older than EMAIL_EVENT_RETENTION_DAYS (90) into DigestSend.rolled* and deletes
  // them; nulls DigestSend.html/text older than DIGEST_HTML_RETENTION_DAYS (30).
  // EmailSuppression is never touched. Default OFF: it deletes rows — dry-run first
  // with `npm run digest-retention`. 03:45 IST: after the audit sweep (03:00) and the
  // event/feed retention (03:30), clear of the reconciler (:00/:20/:40) and the backup (02:20).
  digestRetention: {
    enabled: process.env.DIGEST_RETENTION_ENABLED === 'true',
    cron: process.env.DIGEST_RETENTION_CRON ?? '45 3 * * *',
    batchSize: intEnv('DIGEST_RETENTION_BATCH', 1000),
    // Batches per nightly run; 0 = until clear. ~50 events/day, so 50 × 1,000 is ample.
    maxBatches: nonNegIntEnv('DIGEST_RETENTION_MAX_BATCHES', 50),
  },
  sso: parseSsoConfig(process.env),
  // Staff sign-in by e-mail (brief 2026-12-10-forgot-password-email-code). Two doors, each its own switch, both off by default:
  // forgotPasswordEnabled = "Forgot password?" reset link; emailCodeEnabled = "Email me a code" sign-in. Off = the endpoints answer 404.
  auth: {
    forgotPasswordEnabled: process.env.AUTH_FORGOT_PASSWORD_ENABLED === 'true',
    emailCodeEnabled: process.env.AUTH_EMAIL_CODE_ENABLED === 'true',
  },
  audit: {
    // Default ON so a deploy without the env var still gets retention
    // sweeping. Set AUDIT_LOG_SWEEPER_ENABLED=false to disable.
    sweeperEnabled: process.env.AUDIT_LOG_SWEEPER_ENABLED !== 'false',
    sweeperCron: process.env.AUDIT_LOG_SWEEPER_CRON ?? '0 3 * * *', // 03:00 IST daily
    retentionDays: intEnv('AUDIT_LOG_RETENTION_DAYS', 90),
    failedLoginRetentionDays: intEnv(
      'AUDIT_LOG_FAILED_LOGIN_RETENTION_DAYS',
      30,
    ),
  },
  // WhatsApp channel queue (brief 2026-11-02): a screen listing pushed articles as ready-to-copy posts. Default off = 404.
  // nudgeEnabled: a 5-minute tick that tells opted-in staff devices when articles are waiting for WhatsApp (needs queueEnabled).
  // premiumEnabled (brief 2026-12-03-whatsapp-premium-group): the "Premium group" screen, every article captured in the last 48 h as a
  // ready post for the paid readers' WhatsApp groups. Its own switch, independent of queueEnabled. Default off = 404 on both endpoints.
  whatsapp: {
    queueEnabled: process.env.WHATSAPP_QUEUE_ENABLED === 'true',
    premiumEnabled: process.env.WHATSAPP_PREMIUM_ENABLED === 'true',
    // devicesEnabled (brief 2026-12-10-whatsapp-devices): the "WhatsApp Devices" screen (per-phone lists, ads, repost requests). Default off = 404 on every path.
    devicesEnabled: process.env.WHATSAPP_DEVICES_ENABLED === 'true',
    nudgeEnabled: process.env.WHATSAPP_NUDGE_ENABLED === 'true',
    // From this time every push (article, course, product) is its own row; null = today's rule (one row per article). Never move it earlier.
    allPushesFrom: parseAllPushesFrom(process.env, WHATSAPP_ALL_PUSHES_FROM_VAR).at as Date | null,
  },
  // Brief 2026-11-07-social-every-link: from this time a push to any other allowed page also reaches every social channel. Default off.
  social: {
    anyLinkFrom: parseAllPushesFrom(process.env, SOCIAL_ANY_LINK_FROM_VAR).at as Date | null,
    // Brief 2026-11-08-social-picture: a picture uploaded on Compose goes on the push's LinkedIn + Facebook posts. Default off:
    // Compose shows no upload, /api/send ignores `socialImageId`, and the workers ignore any stored picture.
    pictureEnabled: process.env.SOCIAL_PICTURE_ENABLED === 'true',
  },
  // LinkedIn page posting (docs/LINKEDIN_POSTING.md). Default off. `postFrom` is REQUIRED when enabled (the worker refuses to
  // start without a valid one; nothing pushed before it is ever posted). `pages` = the pages with a token of their own: only
  // `taxscan`. The Academy page (optional, own go-live time, the Taxscan token) is in `sharedPages` below.
  linkedin: {
    enabled: process.env.LINKEDIN_POSTING_ENABLED === 'true',
    postFrom: (() => {
      const t = Date.parse(process.env.LINKEDIN_POST_FROM ?? '');
      return Number.isNaN(t) ? null : new Date(t);
    })(),
    apiVersion: (process.env.LINKEDIN_API_VERSION ?? '').trim() || '202603',
    pages: {
      taxscan: {
        orgUrn: (process.env.LINKEDIN_TAXSCAN_ORG_URN ?? '').trim(),
        accessToken: (process.env.LINKEDIN_TAXSCAN_ACCESS_TOKEN ?? '').trim(),
        // The refresh token (about a year) and, if LinkedIn doesn't report it, when it expires (ISO).
        refreshToken: (process.env.LINKEDIN_TAXSCAN_REFRESH_TOKEN ?? '').trim(),
        refreshExpiresAt: (() => {
          const t = Date.parse(process.env.LINKEDIN_TAXSCAN_REFRESH_EXPIRES_AT ?? '');
          return Number.isNaN(t) ? null : new Date(t);
        })(),
      },
    } as Record<string, { orgUrn: string; accessToken: string; refreshToken?: string; refreshExpiresAt?: Date | null }>,
    // Pages that post with ANOTHER page's token, kept OUT of `pages` on purpose: every token loop (renewal, `LinkedInToken` rows,
    // the active-token cache) walks `pages`, and a page without a token of its own must never get a row or a renewal. Today only
    // `academy` and `shopscan`, each only while it is ACTIVE (both of its LINKEDIN_<PAGE>_* variables valid, see parseSharedLinkedInPage, and
    // its org URN not another page's, see linkedinSharedPages). Read at call time everywhere, so a test can add a private page here.
    sharedPages: linkedinSharedPages(process.env).pages,
    // The daily quota guard (see LINKEDIN_HEADROOM_VARS): a page named here holds itself once today's create attempts, across ALL
    // pages, reach its number. Taxscan is never in it. Read at call time everywhere, so a test can give a private page a number.
    dailyHeadroom: {
      academy: parseLinkedInHeadroom(process.env, 'academy').value,
      shopscan: parseLinkedInHeadroom(process.env, 'shopscan').value,
    } as Record<string, number>,
    // "Every push posts" (brief 2026-11-04-academy-store-posts): one time per page, null = that page stays on today's rule (one
    // post per article). The Academy one is used only while the Academy page is active (see `pageAllPushesFrom`). Read at call time
    // everywhere, so a test can set a private page here.
    allPushesFrom: {
      taxscan: parseAllPushesFrom(process.env, ALL_PUSHES_FROM_VARS.linkedinTaxscan).at,
      academy: parseAllPushesFrom(process.env, ALL_PUSHES_FROM_VARS.linkedinAcademy).at,
    } as Record<string, Date | null>,
    // Automatic renewal of the access token with the refresh token (docs/LINKEDIN_POSTING.md "Token renewal"). Default off.
    // One LinkedIn app serves every page (client id / secret); the key encrypts the renewed token in Postgres (32 bytes, base64).
    tokenRefresh: {
      enabled: process.env.LINKEDIN_TOKEN_REFRESH_ENABLED === 'true',
      clientId: (process.env.LINKEDIN_CLIENT_ID ?? '').trim(),
      clientSecret: (process.env.LINKEDIN_CLIENT_SECRET ?? '').trim(),
      key: (process.env.LINKEDIN_TOKEN_KEY ?? '').trim(),
      // The access token's lifetime, used to ESTIMATE its expiry when LinkedIn's token inspector gives no date (default 60).
      accessTtlDays: (() => {
        const n = Number((process.env.LINKEDIN_ACCESS_TOKEN_TTL_DAYS ?? '').trim());
        return Number.isInteger(n) && n >= 1 && n <= 365 ? n : 60;
      })(),
    },
  },
  // Facebook page posting (docs/FACEBOOK_POSTING.md). Default off. `postFrom` is REQUIRED when enabled. `pages` = the Taxscan page
  // (one entry per page); the optional Shopscan and Academy pages are in `sharedPages` below. The page token goes in the POST body / Authorization
  // header only, never a URL, log, column or email.
  facebook: {
    enabled: process.env.FACEBOOK_POSTING_ENABLED === 'true',
    postFrom: (() => {
      const t = Date.parse(process.env.FACEBOOK_POST_FROM ?? '');
      return Number.isNaN(t) ? null : new Date(t);
    })(),
    graphVersion: (() => {
      const v = (process.env.FACEBOOK_GRAPH_VERSION ?? '').trim();
      return /^v\d{1,3}\.\d{1,2}$/.test(v) ? v : 'v25.0';
    })(),
    // At least this many minutes between two posts on the page, and at most this many posts per IST day (account safety).
    minGapMinutes: (() => {
      const n = Number((process.env.FACEBOOK_MIN_GAP_MINUTES ?? '').trim());
      return Number.isInteger(n) && n >= 0 && n <= 720 ? n : 10;
    })(),
    dailyCap: (() => {
      const n = Number((process.env.FACEBOOK_DAILY_CAP ?? '').trim());
      return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 30;
    })(),
    pages: {
      taxscan: {
        pageId: (process.env.FACEBOOK_TAXSCAN_PAGE_ID ?? '').trim(),
        accessToken: (process.env.FACEBOOK_TAXSCAN_PAGE_TOKEN ?? '').trim(),
      },
    } as Record<string, { pageId: string; accessToken: string }>,
    // Pages that post EVERY push of the Taxscan portal besides the Taxscan page, with a page id, token and go-live of their own (briefs
    // 2026-11-12-facebook-shopscan-page, 2026-11-27-facebook-academy-page): `shopscan` and `academy`, each only while ALL THREE of its
    // FACEBOOK_<PAGE>_* variables are valid (see parseSharedFacebookPage) and its page id is not another page's (see facebookSharedPages).
    // Kept OUT of `pages` on purpose: `pages` is the set the worker must be able to post to before it starts, and a shared page must never
    // stop it from starting. Read at call time everywhere, so a test can add a private page here.
    sharedPages: facebookSharedPages(process.env).pages,
    // "Every push posts" (brief 2026-11-04-academy-store-posts): the page's time for it, null = the page stays on today's rule.
    allPushesFrom: parseAllPushesFrom(process.env, ALL_PUSHES_FROM_VARS.facebook).at as Date | null,
  },
  // Telegram channel posting (docs/TELEGRAM_POSTING.md) — see parseTelegramEnv above. Default off; all four variables are needed.
  telegram: parseTelegramEnv(process.env),
  // Automatic daily email digest — see parseDigestEnv above. Default off.
  digest: parseDigestEnv(process.env),
  // CMS audience sync — see parseAudienceEnv above. Every flag default off.
  audience: parseAudienceEnv(process.env),
  // Door N (the CMS digest-notice list) — see parseNoticesEnv above. Default off: the door answers 404.
  notices: parseNoticesEnv(process.env),
  // Digest task 14: staff push notifications for digest approval. A KILL-SWITCH,
  // default ON: nothing is ever sent unless DIGEST_ENABLED is on too (the push rides
  // on the digest's own editor alerts) AND a staff member tapped "Notify me on this
  // device". Set DIGEST_STAFF_PUSH_ENABLED=false to stop the pushes (email unaffected).
  staffPush: {
    enabled: process.env.DIGEST_STAFF_PUSH_ENABLED !== 'false',
  },
  // Absolute origin the admin SPA is reachable at — used to build invite
  // links (`<appBaseUrl>/admin/accept-invite?token=…`). Falls back to the
  // request origin at call time when unset (dev / preview).
  appBaseUrl: (process.env.APP_BASE_URL ?? '').replace(/\/+$/, ''),
  email: {
    // ElasticEmail transactional API. Optional: when apiKey or from is
    // absent the invite flow degrades to handing the admin a copyable link
    // instead of sending mail. See src/lib/email.ts.
    apiKey: process.env.ELASTICEMAIL_API_KEY ?? '',
    from: process.env.EMAIL_FROM ?? '',
    fromName: process.env.EMAIL_FROM_NAME ?? 'Taxscan Reach',
  },
  invite: {
    ttlHours: intEnv('INVITE_TTL_HOURS', 72),
  },
  testSegmentTopic: process.env.TEST_SEGMENT_TOPIC ?? 'test',
  allowedPushHosts,
  rateLimit: {
    // Per-minute caps. Defaults are conservative — burst legitimate traffic
    // shouldn't hit them, but bot subscribe/track spam does.
    publicPerMin: intEnv('RATE_LIMIT_PUBLIC_PER_MIN', 60),
    loginPerMin: intEnv('RATE_LIMIT_LOGIN_PER_MIN', 5),
  },
  analytics: {
    // UTM tags appended to the push click URL so Google Analytics attributes
    // the click to this channel (mirrors how iZooto tagged its pushes as
    // `izooto / push_notifications`). Without this, notification-click traffic
    // has no referrer and GA lumps it into `(direct) / (none)`. Default medium
    // matches iZooto's so the new `taxscan-push / push_notifications` row is
    // directly comparable in the same Traffic-acquisition report. Set either to
    // an empty string to disable that tag. `??` keeps the default only when the
    // var is unset, so `UTM_SOURCE=` (empty) intentionally turns it off.
    utm: {
      source: process.env.UTM_SOURCE ?? 'taxscan-push',
      medium: process.env.UTM_MEDIUM ?? 'push_notifications',
    },
  },
};
