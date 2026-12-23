# Project: Taxscan Web Push Platform (the app is called "Taxscan Reach" since 10 Dec 2026)

## What this is
A self-hosted web push notification service. Phase 1 target is taxscan.in only.
Architecture must stay portal-agnostic so academy.taxscan.in (WooCommerce) and
shop.taxscan.in (Shopify) can be added later without rework.

## Current state (updated 2026-12-23) — LIVE in production
Deployed on Railway; admin SPA at `push.taxscan.in/admin`. Live since 2026-06-09,
~2,790 active subscribers on 23 Dec (delivery ~99%, unsub ~0.02%). **iZooto has STOPPED (confirmed 2026-10-15)**
— taxscan's iZooto account access is disabled and it no longer sends. Its ~3M base is unreachable
from here: a send needs each subscription's endpoint + p256dh + auth (iZooto's database) AND iZooto's
VAPID private key, and the pushes land in iZooto's service worker. Only an export from iZooto could
change that. **This platform's ~3,040 active subscribers are now taxscan's entire push audience.**
Recapture of previously-granted browsers still runs (~300/week) but mostly re-subscribes the same
browsers after endpoint rotation, so it barely grows the base.

**What's been built:**
- **Capture** — browser SDK on taxscan.in (soft prompt, topic opt-in, recapture of
  iZooto-granted browsers, `pushsubscriptionchange`). **Soft-prompt funnel tracked step by step since
  2026-10-15:** `PROMPT_SHOWN` → `PROMPT_ALLOW_CLICKED` | `PROMPT_DECLINED` (meta.how) → `PROMPT_ACCEPTED`
  | `PROMPT_BLOCKED` (browser denied) | `PROMPT_IGNORED` (browser prompt closed/ignored), each with
  `meta {device, landing, variant, trigger}` (strict enum allow-list on public `/api/track`).
  **Prompt v2 — LIVE since 2026-10-22 10:43:51 UTC** (`SOFT_PROMPT_V2`=true, served via
  `/api/config.promptVariant`; compare v1-before vs v2-after with `scripts/sql/soft-prompt-funnel.sql`
  over ≥2 weeks, grants/day + shown/day): yes/no
  with no topic chips and the approved copy "Be first to know about new tax rulings — Supreme Court and High Court rulings as they’re published. About 20 a day, never at night." / "Turn on alerts"; it may show on a reader's FIRST page after 60% scroll or 45 s (v1 never asks on
  a first page). Baseline before v2: ~1–1.5% of prompts → granted; the SDK is injected ~6 s after
  navigation on the new CMS.
- **RSS → editorial classifier** (`src/services/classify.ts`) — polls 5 section feeds
  (corporate / gst / income-tax / customs / jobs) PLUS the master feed (`RSS_FEED_NEWS`
  = taxscan.in/feed, all sections); stores each article's RSS `<category>` tags and routes
  by TITLE into QUALIFIED (SC / Bombay-priority HC / other HC / regulatory) · FALLBACK
  (ITAT/CESTAT/NCLAT/NCLT) · REVIEW (analytical + job/recruitment posts, editor-decided).
- **Editorial pacer** (`src/services/pacer.ts`) — 1 push per global 45-min slot, paced by
  quiet hours (23:00–07:00 IST) + spacing (~21/day max; the `DAILY_SEND_CEILING` hard cap is
  now disabled at 999 in prod — it was 20 but redundant), best-first (today → authority tier →
  oldest-published-first), defer-not-drop; morning backfill from yesterday (behind
  `MORNING_BACKFILL_ENABLED`). Runs at cap=Infinity, so the per-subscriber `FREQ_CAP_PER_DAY`
  gates ONLY manual non-force `/api/send` (prod=30, raised from 4 on 2026-07-03).
- **No-miss reconciler + retention** (`src/services/reconciler.ts`) — feeds expose only ~11
  items/poll, so a cron reconciles against taxscan's complete daily sitemap and captures any
  missed article (behind `RECONCILER_ENABLED`); DRAFTs unsent within `RETENTION_DAYS` are
  archived (EXPIRED status). Reports infer category from the title when no RSS tag.
- **Coverage reports** (`src/services/reports.ts` + `reportScheduler.ts`) — weekly + monthly
  Category×dates and Bench×dates heatmaps + insights (totals, vs-prev, gaps, quality split),
  counting every UNIQUE captured taxscan.in article by capture date (re-sends — e.g. the
  morning backfill clone or a manual re-push — collapse by **article id** (taxscan's trailing
  `-<id>`, `articleKey`), and anything captured in the 90 days before a window is a re-capture, not
  new output (2026-10-07: the 09-28 re-GUID had inflated Sep 23–29 344→128 and September 903→685); academy/shop storefront
  pushes are excluded as non-articles). Category rows (2026-07-07, PR #28): taxscan's feed
  emits ONE comma-joined tag string, aliased to clean rows incl. "Other Taxations" (guides);
  title inference covers tag-less reconciler captures — Audit/Profession, JobScan, and the
  once-dormant Benami/PMLA / FEMA / International Tax/TP / Labour Law / Round-Ups/Digests.
  In-app **Reports** screen (Weekly / Monthly / **Custom** — any date range up to 30 days via
  `?period=custom&from&to`, validated server-side; Download/Copy image for
  WhatsApp) + emailed Mon 07:00 IST / 1st 07:00 IST to app users + a report-only email list
  (`ReportRecipient`); INTERNAL — never to subscribers. Behind `REPORTS_ENABLED`.
- **GA4 read tracking (PRs #33–#36, 2026-07-11, all LIVE)** — per-article pageview counts
  from the GA4 Data API (property 258445828), behind `GA_READS_ENABLED`. Four pieces, one
  invariant: **the request path NEVER calls GA** — crons mirror GA into Postgres, requests
  read Postgres, a GA outage only staleness. (1) `src/services/gaReads.ts`: ~2h cron →
  `ArticleReadStat` (portal, pagePath, date, totalViews + push-attributed pushViews; rolling
  `GA_READS_LOOKBACK_DAYS=3`, one-time 30-day backfill done). Zero-dep auth: service-account
  JWT via node:crypto (deliberately no `@google-analytics/data` — keeps package-lock
  untouched). Creds = `GA_SERVICE_ACCOUNT_JSON` on Railway / gitignored
  `ga-service-account.json` locally — NEVER commit. (2) **Reports → Reads tab**: bench×window
  + category×window read heatmaps over trailing 1w/1m/3m/6m/12m windows (headlines classified
  with the coverage report's own rules), built daily 05:45 IST by `readsReport.ts` into the
  `GaReadsReport` cache row, served by `GET /api/reports/reads`. (3) **Campaigns**: sortable
  Reads + via-Push columns (`listCampaigns` sums `ArticleReadStat` by taxscan URL path;
  "—" = no data ≠ 0). (4) **Coverage email**: "How it was read" section (reads by category +
  top-10 most-read; failure never blocks the email).
- **Admin SPA** — Compose (All/topic targeting, Breaking/Force, schedule, taxscan/academy/
  shop click URLs, **Test on this device** isolated preview), **Review queue**, **Send queue**
  (Push-now), **Dashboard**, **Campaigns** (sortable; captured vs pushed time; Source =
  Manual/Automatic — Push-now sets `createdByUserId`), **Reports**,
  **Activity** (audit), **Users** (RBAC + email invites), in-app **Guide** (one HTML copy; "Print / Save as PDF" makes a PDF on the spot — the stored PDF and `build:guide` were removed 2026-10-29).
  Responsive phone→tablet→desktop (menu = sections on top + a tab row per section since 9 Nov, brief `2026-11-09-menu-sections`; hamburger on phones only, ≤720 px; a section reopens its last-used screen via localStorage `tsp.nav.last.*`). **Phones (≤720px,
  2026-10-07):** data tables carry `class="stack"` and render one card per row — `data-label` on each
  `<td>` names it, `cell-lead/-wide/-full/-late/-actions` place it (app.css); fields are 16px (no iOS
  zoom); Reports heat-table row labels are sticky; **Share image** (Web Share, touch devices only).
  **Report images are a summary card** (`ShareCard.vue`: headline + change + two top-5 lists, fixed
  480px → 1080px PNG, identical from any device); the full heat-table PNG is desktop-only "Full report image".
  **Push now (Queue + Review) asks "Send to everyone now?"** (`ConfirmPush.vue`, Cancel focused) —
  added 2026-10-07 at the user's request; kept button-sized on phones too. **Compose "Send now" confirms
  too (2026-10-21) and can't double-send:** each composed message carries a one-time `clientRequestId`
  (unique on `Campaign`); a repeat `/api/send` with the same id gets **409 `duplicate_send`** and sends
  nothing. Push requests wait 90 s (`PUSH_REQUEST` in `useApi`; Cloudflare cuts at 100 s/524), and a
  write with no reply says "may still be sending — check Campaigns", never "try again". "Recent campaigns"
  (Dashboard) and the Campaigns list union in recently-PUSHED items so they aren't dropped by
  the capture-time window. **Night rule (owner, 2026-10-21; PR #74):** during quiet hours (23:00–07:00
  IST) Queue/Review Push now answer **409 `quiet_hours`** and change nothing; the admin then offers
  "Send now as Breaking" / "Leave for morning" — Breaking is the only way through at night (Compose
  `force` without `breaking` was already deferred). Both Push now doors also run the pacer's dead-link
  check (deleted article → EXPIRED, **410 `dead_link`**; fail-open). Admin guide now **v2.5** (29 Oct: publishers may use Ads + Templates; Templates → "Preview built-in").
- **Resilient data fetch** — the shared `useApi` adds a 15s timeout + retry (network/502/503/504,
  GET-only) and routes a 401 to `/login?reason=expired`, so a cold worker / flaky connection no
  longer leaves Refresh stuck or "failed to load". `/api/metrics` (20s) and `/api/reports` (60s)
  are short-TTL cached.
- **Security** — cookie-session auth + `ADMIN_TOKEN` (cron/curl), DB-level append-only audit
  log, push-URL allowlist (`ALLOWED_PUSH_HOSTS`, incl. academy/shop), rate limits, helmet.
  `/api/admin/subscribers` + `…/test-segment` need the bearer or an **ADMIN** session and return
  `endpointHint` (push host + last 6 chars), never the endpoint (PR #74). **Railway breach (disclosed
  2026-10-21):** session secret, `ADMIN_TOKEN`, ElasticEmail, R2 and GA keys rotated 2026-10-23 and the
  old keys deleted; Postgres public TCP proxy removed. **Pending:** the Postgres password (a planned
  window) and the VAPID decision. Mailercloud's key post-dates containment and was kept.
- **Send-path hardening (PR #74, LIVE 2026-10-22):** delivery Events are `createMany`'d in batches of 100
  **while** the fan-out runs (was ~3,000 sequential inserts after it; a mid-send write failure re-queues
  instead of aborting). The pacer and Queue Push now stamp **`Campaign.claimedAt`** on claim;
  `recoverStrandedClaims()` (each pacer tick) closes a claim >30 min old still SCHEDULED as SENT (deliveries
  recorded, live or rolled) or FAILED — **never re-sent**. Morning backfill also skips URLs claimed today.
  GA reads / Search Console syncs now **fail instead of writing** a truncated response. The report-email
  banner also shows runs that failed before sending.
- **Push-side changes in the digest PR (2026-10-23):** notifications use our own icon + badge
  `push.taxscan.in/brand/taxscan-icon-192.png` (the designer's 2026-10-23 mark; taxscan.in's old PWA icon
  has 404'd since the CMS move); body-parser errors answer **413/400/415** and never log the body
  (`src/lib/httpErrors.ts`); every `console.*` of an error goes through **`safeErrorLog`** (`src/lib/httpErrors.ts`; redaction in `src/lib/redact.ts`;
  never a Prisma message, which quotes query values — a source-scan test fails on a bare `err`); the R2
  backup is **format v2** (adds the digest tables + `EmailSuppression`; v1 files still restore).
- **Email digest (Mailercloud, "Option B") — BUILT, shipped DARK (every digest flag OFF).** Replaces the
  hand-made daily Mailercloud digest; Mailercloud still sends. Design + per-task "Built" notes:
  `docs/EMAIL_DIGEST_DESIGN.md` (§5 = every flag/env, §12 decisions, §13 tasks 1–14); rollout:
  `docs/DIGEST_PILOT_RUNBOOK.md`; retention: `docs/DIGEST_RETENTION.md`; code `src/services/digest/`.
  Two versions a day (Free / Premium), **at most one each per day, never re-sent, never late**. A 1-minute
  tick (IST): 06:15 run + complaint check + health → 06:30 build, freeze, render, Mailercloud **draft**,
  "ready" email + staff push → 07:30 send (once approved) → verify polls → 08:30 "not approved yet" → 17:00
  cut-off (unsent = skipped, top stories roll into tomorrow's ICYMI). Retries +1/+5/+15 min then hourly;
  the night rule applies on every door. Templates are **plain email HTML (MJML not adopted)**; the built-in
  template stays close to today's Mailercloud look; one ACTIVE template per audience, checklist-gated,
  built-in fallback. House ads only (3 slots, never empty, never the subscription ad to Premium).
  Mailercloud webhooks → `EmailEvent` (hashes only) + `EmailSuppression`; **`digestSendStats()` is the
  single rolled + live implementation** (like `campaignStats()`). Restore safety: names
  `TS-DIGEST-<date>-<AUDIENCE>`, a provider lookup before every first create, and the `createSentAt`
  stamp decides whether a found draft is ours; a foreign draft always needs an Approve. Staff push:
  approvers opt in per device (Digests card) via the separate **`/admin/sw-staff.js`** (`public/sw.js`
  untouched; `StaffPushSubscription` is invisible to every reader door and not in the backup). Screens:
  **Digests** (all users), **Ads** + **Templates** (ADMIN). 12 additive migrations
  (`20261022124755_email_digest` … `20261023170000_digest_create_sent_marker`).
  **Decisions:** all users (ADMIN + PUBLISHER) may approve; approval ON through the pilot; go/no-go =
  unsubscribes < 0.5%, hard bounces < 2%, complaints < 0.1% per send, automatic next-day hold above 0.3%
  complaints; suppression reason escalates SPAM > HARD_BOUNCE > UNSUBSCRIBE, MANUAL never rewritten;
  re-subscribe = an explicit opt-in dated after the suppression lifts it (MANUAL never automatically).

**Live flags (Railway):** `SEND_MODE=live`, `RSS_EDITORIAL_FILTER`/`PACER_ENABLED`=ON,
`RSS_FEED_NEWS`=master feed, `REPORTS_ENABLED`=ON, `MORNING_BACKFILL_ENABLED`=ON,
`RECONCILER_ENABLED`=ON + `RECONCILER_SITEMAP`=`https://www.taxscan.in/news-sitemap.xml`
(the old `news-sitemap-daily.xml` was removed by the 2026-09-28 CMS migration and now 301s),
`RETENTION_DAYS`=3, `DAILY_SEND_CEILING`=999 (ceiling disabled; quiet-hours+spacing pace the
pacer), `FREQ_CAP_PER_DAY`=30 (manual non-force path only), `MIN_GAP_MINUTES`=0,
`GA_READS_ENABLED`=ON + `GA_SERVICE_ACCOUNT_JSON` + `GA_READS_LOOKBACK_DAYS`=3,
`SEARCH_CONSOLE_ENABLED`=ON, `DUPLICATE_TITLE_GUARD_ENABLED`=ON +
**`DUPLICATE_TITLE_WINDOW_HOURS`=720** (raised from 72 on 2026-09-29 — see KNOWN_ISSUES #9),
`LINK_CHECK_ENABLED`=ON, **`SOFT_PROMPT_V2`=ON** (since 2026-10-22 10:43:51 UTC), `AUDIT_LOG_SWEEPER_ENABLED`=ON (90d / 30d failed logins),
**`EVENT_RETENTION_ENABLED`=ON** (30d window, nightly 03:30 IST),
**`BACKUP_ENABLED`=ON** (daily 02:20 IST to Cloudflare R2, `BACKUP_KEEP_DAYS`=14, `R2_*` creds).
**Digest (since 2026-11-06): Premium goes to real paid readers, Free only to the STAFF list and only on Send Free.** `DIGEST_ENABLED`=ON,
`DIGEST_WEBHOOKS_ENABLED`=ON, **`DIGEST_SEND_LIVE`=ON**, `DIGEST_APPROVAL_REQUIRED` unset (= true, owner: keep
approval on); `DIGEST_RETENTION_ENABLED` off. `MAILERCLOUD_SENDER_EMAIL`=newsletter@hello.taxscan.in (sender name
"Team Taxscan"; "noreply" is refused by design), `MAILERCLOUD_REPLY_EMAIL`=info@hello.taxscan.in (Mailercloud is
restricted to @hello.taxscan.in; a reply-to must be on its **Reply IDs** list), `DIGEST_PREMIUM_SEGMENT_IDS`=segment `TS Premium segment (auto)`
(`DIGEST_PREMIUM_LIST_IDS` deleted), `DIGEST_FREE_MANUAL`=ON, `DIGEST_AUDIENCE_FROM_CMS` OFF, `DIGEST_FREE_LIST_IDS` = `hgvfXF` (staff trial), `DIGEST_FREE_EXCLUDE_LIST_IDS`=`HwEWai`
(Mailercloud refuses an exclude list with no active contacts, so it holds one internal address), postal address +
test recipients set; the Mailercloud webhook is registered (5 events, payload signing on, not yet verified by us).
**Before Free reaches real readers it needs a segment (brief `2026-11-07-free-digest-segment`).**
**CMS feeds (since 2026-10-29):** `AUDIENCE_SYNC_ENABLED`=ON (Feed 1 receiver + pulls, all accounts since 2026-11-05);
`AUDIENCE_SYNC_WRITE_MAILERCLOUD`=ON since 2026-11-05 (tags members in Mailercloud), `CMS_FEED_INBOUND_SECRET`/`_PULL_SECRET`/`CMS_FEED_VIEWS_SECRET`
set (W/L/V, 48 chars, copied straight from the CMS box), `CMS_FEED_ALLOWED_IPS`=148.113.0.114 (the CMS sender),
`CMS_FEED_BASE_URL` = default `https://api.taxscan.in`. **`CMS_VIEWS_ENABLED`=ON, `READS_SOURCE`=cms,
`READS_CMS_FROM`=2026-10-08** (the CMS's earlier days are inflated by robots; owner accepted the counts are
indicative, incl. for digest ranking). **Railway Static Outbound IPs ON** for taxscan-push: 208.77.246.240/.241/.242
(shared) — the CMS fences doors L/V on them; side effect: `railway ssh` and the dashboard Console no longer
connect to this service (use the admin endpoints, e.g. `POST /api/admin/cms-views/backfill`).
(`METRICS_CACHE_TTL_MS`=20s, `REPORTS_CACHE_TTL_MS`=60s and `METRICS_HEAVY_REFRESH_MS`=5min
default in code; not set on Railway.) **Secrets live only in Railway — never in this file.**

**Durability + performance work, 2026-09-08 → 2026-09-22 (PRs #54–#61, all LIVE):**
- **Backups now exist, in two layers** (`docs/BACKUPS.md`). Railway volume snapshots
  (daily 6d / weekly 27d / monthly 89d) are a *rollback only* — they are copy-on-write, are deleted
  with the volume, and restore only into the same Railway project. The real disaster copy is a
  **daily gzipped-NDJSON export to Cloudflare R2** (`src/services/backup.ts` + a zero-dependency
  SigV4 client in `src/lib/r2.ts`): live `Subscriber` rows, `User`, `ReportRecipient`, `Campaign`,
  `FeedItem`, `EventRollup`. `npm run backup:now` / `backup:fetch` / `restore:backup`.
  **A restore also needs the VAPID keypair, which is deliberately NOT in the backup** — subscriptions
  are bound to it, so the rows are inert without it. Rehearsed twice, including a full rebuild from
  an empty database.
- **`Event` is now bounded** (`docs/EVENT_RETENTION.md`). It had reached **6.4M rows / 1.45 GB**,
  growing ~75k/day, with the volume ~4 months from full. `src/sweepers/eventRetention.ts` folds
  SENT/CLICKED/FAILED older than 30 days into `Campaign.rolled*` + `EventRollup` and deletes them;
  DISMISSED is purged at any age and `/api/track` no longer stores it (nothing ever read it).
  **The rule: every statistic is `rolled-up + live`, and `campaignStats()` in `metrics.ts` is the
  single implementation — do not add a per-campaign event query anywhere else.** Backlog cleared
  2026-09-22: 6.4M → 1.77M rows, then `VACUUM FULL` took the table 1,449 → 370 MB. Disk 29%.
- **Dashboard cold-load fixed.** The lifetime totals used to scan every `Event` row, which took
  6–7 s on the first load each morning. They now come from a 5-minute in-process warmer
  (`startMetricsWarmer`); the request path never waits for them.
- **Silent failures are now visible.** `ReportEmailRun` + `GET /api/reports/email-status` drive a
  standing amber banner on **Reports** when a scheduled coverage email fails (two failed unnoticed
  for a week in Aug); `BackupRun` + `GET /api/backup-status` drive the same on **Dashboard** when a
  backup fails or is >50 h old.

**taxscan.in moved to a NEW CMS on 2026-09-28 (Nuxt SPA, was Hocalwire).** What this means for us:
- **The page HTML no longer contains any push reference — scripts are injected at runtime.**
  Verify the SDK/service worker **in a browser**, never with `curl | grep`, or you will conclude
  capture is dead when it is fine.
- Verified intact: all six RSS feeds at unchanged URLs, old pushed links still resolve (the
  trailing-numeric-id pattern survived, so `readsPath()` still holds), `www.taxscan.in/sw.js` is
  still our worker, and a live subscription's `applicationServerKey` matches `/api/config`.
- Fixed *by* the migration: `apiBase` is now `https://push.taxscan.in` (was the raw Railway
  domain, so migrating off Railway is now a DNS change we control) and `cutoverMode` is gone.
- Broken *by* the migration: every article got a new RSS GUID, so the poller re-captured the whole
  site and re-pushed 12 already-sent articles to ~2,900 subscribers. See **KNOWN_ISSUES #9** —
  widen `DUPLICATE_TITLE_WINDOW_HOURS` *before* the poller reads a re-platformed feed.

**Surfaces rebuilt for stakeholders — SHIPPED + LIVE 2026-08-06 (PR #51, merge `e489404`).**
Three asks: data from 01-Jan-2026, a custom date filter, month-to-month comparison. **The backfill is
already IN PRODUCTION** (data only): `ArticleSurfaceStat` 3,744 → **31,832 rows**, 2026-01-01 →
2026-08-06, via the new committed `scripts/backfill-surfaces.ts` (month-by-month, idempotent,
replaces the raise-the-lookback env dance). **Discover clicks fell 954,691 (Jan) → 138,837 (Jul),
−85% in seven months** — an SEO/editorial conversation, not a bug. The tab's columns are now
**calendar months** (cumulative trailing windows structurally hid that trend), capped at 18, with the
current month flagged partial; `?from&to` gives a custom range against the equally-long span before
it (400-day cap, validated by `customSurfacesWindow`); each row carries a trend sparkline before its
numbers and a Δ against the last complete month. `syncSearchSurfaces` gained explicit
`startDate`/`endDate` — **its `now` also signs the service-account JWT, so back-dating it to fetch
history gets the token rejected**. The payload now states `compare: {current, base}` because the two
modes order columns differently and the client's own inference silently INVERTED every range delta.
Guide → v1.3. Suite **382**.

**2026-10-29 (PRs #77–#82 LIVE; suite 1,571; guide v2.7):** two-session workflow (`docs/briefs/`); publishers use Ads/Templates; Activity ADMIN-only; digest look-alike + footer contact line + honest retry message; white-T badge; CMS importer tasks 1–6 and CMS reads (Feed 2) built, live, every flag OFF; **digest stage 1 (preview) ON since 29 Oct** (sender newsletter@hello.taxscan.in, reply-to info@hello.taxscan.in, staff list hgvfXF). Detail: `NEXT_STEP.md` top block.

**23 Dec, PRs #137–#140 LIVE (main 948da4b, deploy 6f11b4b6 ~15:40 IST; last Release check = CI 51305419464 on ed55295, 3,909/3,909; guide v2.56):**
- **#137 shop links.** The shop moved to **shopscan.in**; new posts to shop.taxscan.in are refused. That host stays in `ALLOWED_PUSH_HOSTS` only because 2 ACTIVE digest ads link there (the digest refuses to build with an ad on a host that isn't allowed). A doubled link (`https://www.taxscan.in/https://…`; four pushes went out as 404s, 7 Oct–23 Dec) is refused; Compose + scheduled sends check that the page exists (`LINK_CHECK_ENABLED`); campaign details show the link; a scheduled push can be cancelled (`CampaignStatus.CANCELLED`, `Campaign.notSentReason`; migration `20261223075720_shopscan_links_cancel`).
- **#138/#139 Digests → Send to other lists** (`DIGEST_LIST_SENDS_ENABLED`=ON; `src/services/digest/{listSends,listSendRunner,newsletterTag}.ts`; migration `20261223085728_digest_list_sends`). Free edition only; an ADMIN picks the allowed lists (**only lists where people signed up or bought**, owner), ADMIN + PUBLISHER send; each list once a day, until 17:00 IST. Paid, opted-out and newsletter readers are left out by **tag rules inside a segment** (`AUDIENCE_MC_TAG_NEWSLETTER`=SHyuS, `DIGEST_NEWSLETTER_LIST_ID`=SwZafy); nobody is removed from a list. **Mailercloud's `exclude_segments` does NOT exclude (tested) — never rely on it.** Tested by Abdullah 15:19 (1 counted, 1 delivered). After a restore keep this flag off for that day.
- **#140 campaign names.** Mailercloud **title-cases campaign names on save** (`TS-DIGEST-…` → `Ts-Digest-…`), so the exact-name lookup before a create had never matched; names are now compared by `campaignNameKey()` (daily digest, list sends, webhook, `npm run digest:lookup -- --date YYYY-MM-DD`).
**10 Dec, PRs #129–#136 LIVE (8 releases):** #129 renamed **Taxscan Reach** · #130 **WhatsApp Devices** (ABD/Blue/White, `WHATSAPP_DEVICES_ENABLED`=ON; every WhatsApp link `utm_medium=whatsapp`) · #131 **Reports → WhatsApp** · #132 ads = Compose pushes ticked in "Post to", tracked **`/go/<code>`** links, Ad report, Schedule again (`WhatsAppAd*` tables unused) · #133/#135 WhatsApp lists 15 s deadline (503 `list_slow`) · #134 **Forgot password** + **Email me a code** (`AUTH_FORGOT_PASSWORD_ENABLED`, `AUTH_EMAIL_CODE_ENABLED`, both ON) · #136 **graceful shutdown** (drain ≤25 s, node PID 1 via `scripts/docker-start.sh`; Railway's Custom Start Command must stay EMPTY, `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`=30; proven 23 Dec).
**3 Dec, PR #128 LIVE (evening, main adc908d, deploy 53032248; Release check = CI 47133564657 on fe04b95, 3,411/3,411 — first CI on the merge was red on a missed audit-filter test, fixed in follow-up 1; migration `20261203140000_cms_sso`; guide v2.47):** **Sign in with Taxscan CMS** (OIDC RP to CMS OIDC v1 DRAFT 5; untracked copy `docs/integrations/cms-oidc-v1-DRAFT5.md`, never commit) — **`SSO_MODE`=off** (boot `[sso] off`, `/api/auth/methods` → off, `/api/auth/sso/*` 404). Link on (iss, sub) only (Account or invite); `/status` every ~10 min; no Push test host (owner): first real try on prod in `both`. Switch-on: Desk SSO live in prod → CMS registers `taxscan-push` (redirect https://push.taxscan.in/api/auth/sso/callback, post-logout https://push.taxscan.in/admin/login) → owner pipes `SSO_CLIENT_SECRET` (check it is URL-safe) → `SSO_ISSUER`/`SSO_CLIENT_ID` → `both` one week after Desk → `sso_only` only on the owner's say.
**3 Dec, PR #127 LIVE (~18:40 IST, main 93de37e, deploy 1b8efa21; Release check = CI 47106046615 on e0667c4, 3,236/3,236; guide v2.46; no migration):** **Reports → Audience** (`GET /api/reports/audience`, weeks/months/custom ≤400 d; snapshot rows exact, earlier days estimated; losses = unsubscribed + dropped by browser). Live check: 12 weekly columns, all estimates until snapshots accrue; active ~2,850 (mid-Sep) → 2,804; the 21 Oct mass-expiry week shows.
**3 Dec, PR #126 LIVE (~17:32 IST, main 64ed4b4, deploy 0c91cc2b; Release check = CI 47100305741 on c5611f8, 3,138/3,138):** SDK `window.TAXSCAN_PUSH_CONFIG.autoPrompt:false` = never arm the automatic card (openAlerts + granted upkeep unchanged), for PAYING subscribers on the CMS /alerts page (owner 3 Dec: paying readers get alerts only on request). CMS told safe from 2026-12-04T12:02Z (Cloudflare cache).
**3 Dec, PR #125 LIVE (~17:00 IST, main 90bb7a5, deploy 662ac8b2; Release check = CI 47096334227 on 50d2c1f, 3,133/3,133; guide v2.45; no migration):** **Today** landing screen (`GET /api/today`, `/` + `/dashboard` → `/today`, Dashboard retired; `/api/metrics` kept, no admin caller) · **prompt second chance** built, `SOFT_PROMPT_SECOND_CHANCE` OFF (`asked` 1/2/3+ and `TaxscanPush.openAlerts()` live; taxscan.in loads the SDK from push.taxscan.in, no CMS copy; Cloudflare serves `/taxscan-push.js` with max-age 14400 + stale-while-revalidate 86400, not 5 min) · CI count-race test fixes (`quiescentCounts`). **`SOFT_PROMPT_SECOND_CHANCE`=ON since 2026-12-03T11:35:54Z (17:05 IST, deploy cf8ce974)** — the 3-week before/after compare starts here. The first CI run on the Today merge failed twice on those races (run 47092202843).
**3 Dec, PR #124 LIVE (~16:45 IST, main 94ba3d3, deploy f2eb1482; Release check = CI 47086230210, 3,106/3,106; no migration):** an old taxscan article id is **6+ digits** (one shared `ARTICLE_ID` in reports.ts; real ids 202,526–1,452,282), so slugs ending in a year key by URL. Built in parallel by a planning-side agent; prod had no 4–5 digit keys, so no double-post risk.
**3 Dec, PR #123 LIVE (~16:05 IST, main c4605d0, deploy 538a2da5; Release check = CI run 47083499423 on 3180d6f, 3,103/3,103; migration `20261203095242_subscriber_daily_snapshot`):** **daily subscriber snapshot** (`SubscriberDailySnapshot`, 00:05 IST for the IST day just ended: active, gained recapture/soft-prompt/rotation/other, lost, unsubscribed (⊂ lost); in the R2 backup, format still v2) — **ON since ~16:10 IST** (`SUBSCRIBER_SNAPSHOT_FROM`=2026-12-03, `SUBSCRIBER_SNAPSHOT_ENABLED`=true, deploy 2b05b294; first row 4 Dec 00:05 IST); **CI on GitHub Actions** (`.github/workflows/ci.yml`; the Release check is this run).
**3 Dec, PR #122 LIVE (~18:20 IST, main 8942fc0, deploy f7fa4547; Release check 9a19222 3,080/3,080 first run; guide v2.43; migration `20261203084843_whatsapp_group_post`):** **WhatsApp → Premium group** (every taxscan.in article captured in 48 h; Copy / Copy next 2 / Posted / Skip shared; UTM `taxscan-whatsapp / social / whatsapp-premium / <id|slug>`; table `WhatsAppGroupPost`, not in the backup) replaces the taxscan-automation sheet (feed 403 to GitHub since ~2–3 Dec). **`WHATSAPP_PREMIUM_ENABLED`=ON ~18:22 IST** (deploy 14df0eb6); live list 33 to do, a real Posted + undo through Cloudflare OK. Poster: Anagha (PUBLISHER). Retire `taxscan-sync.yml` after a day or two of use.
**3 Dec, PR #121 LIVE (~15:10 IST, main b2c9305, deploy 44adcac9; Release check 23dac4b 3,059/3,059 first run; no migrations):** digest footer "Taxscan website" link carries the digest UTM (`utm_content=footer`; the other four icons + mailto stay plain); test servers bind 127.0.0.1. Found 3 Dec: Mailercloud 401 "unpaid" skipped Premium 28–29 Nov; Free never pressed since 12 Nov (automatic Free = `DIGEST_FREE_MANUAL=false`, waits on credit confirmation); the old taxscan-automation premium-WhatsApp sheet gets 403 from taxscan.in/feed since ~2–3 Dec (migration here proposed).
**27 Nov, PR #120 LIVE (~17:30 IST, main 8fd4bf6, deploy d612d8a2; Release check 08c1672 3,040/3,040 on the 4th full run — runs 1–2 failed only whatsappAllPushes route tests with 404s, likely macOS test-port sharing; guide v2.42; data-only migration `20261127111037_surfaces_clicked_only`):** ArticleSurfaceStat keeps only page-days with ≥1 click (owner, option 1); impressions count clicked page-days only; click rate removed. VACUUM FULL run after deploy: **456 MB → 23 MB**, volume 52% → 42%; rows 878k → 48k; clicks per surface/month identical (33 months compared).
**27 Nov, PR #119 LIVE (~16:24 IST, main d7b198c, deploy d93bb0ad; Release check e500f91 3,035/3,035 first run; guide v2.41; migration `20261127095058_surfaces_search_news`):** Surfaces third surface **"Google Search · News"** = Search Console type `news` (the News tab in Google Search ONLY — not Top stories) + ADMIN/bearer `POST /api/admin/surfaces/backfill {surface,from,to}` (in-app, month chunks, audited). Backfill `news` from 2026-01-01 run 16:25 IST: done in 3.5 min, **839,057 rows (96% zero-click, impressions only) → ArticleSurfaceStat 456 MB, DB 1.4 GB, volume 52%**. Verified live: News tab clicks Jan 9,095 … Oct 3,789, Nov 978.
**27 Nov, PR #118 LIVE (~15:21 IST on the owner's "yes now", main c94d677, deploy 477e76c6; Release check 2f4e3bc 2,995/2,995 first run; guide v2.40; no migrations):** Reports → Surfaces counted only old `-<id>` article URLs, hiding all new-CMS pages since Oct (Discover Oct 39,303 / Nov 18,881 hidden); shared `isArticlePath` (old id OR `/<section>/<slug>` in an allow-listed section — add new article sections there). Verified live: Discover Sep/Oct/Nov 119,492 / 39,320 / 18,881 = Search Console. Separately Google's own Discover/News/News-tab numbers fell ~95% from 16 Nov (Nov 2026 core update, 10–24 Nov; no manual action). Next: brief `2026-11-27-surfaces-news-tab` (third surface = Search Console type `news`, migration + ADMIN backfill).
**27 Nov, PR #117 LIVE (~13:48 IST, main 73eb817, deploy 1ea322bb; Release check 52d2e75 2,964/2,964 first run; no migrations):** a shared Facebook/LinkedIn page with the same id/URN as Taxscan or an earlier shared page stays off (boot line names the clash, never the id); campaignChannels random failure fixed (no longer a flaky entry). Facebook Academy first posts seen 27 Nov (2 POSTED by 13:05 IST).
**27 Nov (PR #116 LIVE ~11:36 IST, main 69010f5, deploy 61063eb4; Release check d925f18 2,936/2,936 on the 2nd run — the 1st hit a random campaignChannels test fault; guide v2.39; no migrations):** Digests screen reloads on return + after a refused press and scrolls to the red message (owner hit a stale Approve 27 Nov); Audience `pending_writes` leaves out refused (FATAL+address) and suppressed Premium, guard-off card says "Would hold…" (**before ever turning the send guard on, split FATAL into address-refused vs other**); **Facebook Academy page** (facebook.com/taxscanacademy, `FACEBOOK_ACADEMY_PAGE_ID/_PAGE_TOKEN` set 27 Nov, **ON since `FACEBOOK_ACADEMY_POST_FROM`=2026-11-27T06:07:32Z** — never earlier; restore → restore time; deploy bc9bf025). Found 27 Nov: Premium digest SKIPPED 17+18 Nov (Mailercloud "plan email sending limit exceeded"); Free not pressed since 12 Nov.
**12 Nov (PR #115 LIVE ~19:20 IST, main 9bc97a7, deploy 3f4e202b; Release check 34bed06 2,896/2,896 first run; guide v2.37; no migrations):** audience-test-flake (jest advisory lock for the AudienceMember/CmsAccount suites; other flake families remain: cmsEvents, cmsNoticesDoor, socialComposeSkip, telegramWorker) · **Facebook Shopscan.in page** (`FACEBOOK_SHOPSCAN_PAGE_ID`=109769738364445, never-expiring Page token from `taxscan_post_app`, **ON since `FACEBOOK_SHOPSCAN_POST_FROM`=2026-11-12T13:42:46Z** — never earlier; restore → restore time; also fixed a multi-page tick skip) · **re-subscribe via Mailercloud `POST /v1/contacts/resubscribe`** (ticket #46846; `AUDIENCE_RESUBSCRIBE_WRITES`=ON ~19:25 IST; CMS button `DIGEST_NOTICES_RESUBSCRIBE` stays OFF until the Mailercloud status import). Settings: **`DIGEST_SEND_AT`=09:00** (build 08:00, reminder 10:00; owner 12 Nov) and **`DIGEST_FREE_SEGMENT_IDS`=EEZEK,EEZES,EEZEu** (newsletter + former + CMS free readers; ~41k on 13 Nov → ~65k/day). Send Free failed 10–12 Nov (test segment EEZEa had 0 active); Abdullah sent Free BY HAND in Mailercloud 11 Nov (25,160, no paid exclusion) and 12 Nov (14,166) — Free goes only via Send Free from now on.
**9 Nov (PRs #110–#114 LIVE; guide v2.36):** #114 (18:34 IST, main 75a2333, deploy dd42006d; Release check 5bc88ae 2,842 on the 2nd run) social page alerts (held / 2 FAILED in a row → one admin email per page per kind per IST day) + ADMIN Pause/Resume per page (SKIPPED `page_paused`). Audience test flake failed run 1 of both checks → brief `2026-11-09-audience-test-flake`. #113 (17:51 IST, main 0a39b16, deploy a04dca0e; Release check 2b96cc2 2,795 — passed on the 2nd full run, the 1st had 2 audience-test flakes from a shared-DB breaker count) menu sections + small fixes. #110 (12:28 IST, merged BEFORE its Release check by mistake; check then passed) audience-alert IST date + honest "refused" copy, **LinkedIn Shopscan page** (`urn:li:organization:80241094`, ON 12:32 IST, `LINKEDIN_SHOPSCAN_POST_FROM`=2026-11-09T07:02:41Z) + daily quota guard (Academy held at 75, Shopscan at 85 posts/IST day across pages; Taxscan never; Compose Send now / Push now / Breaking never held). #111 (13:15) **Compose "Post to"** ticks (`Campaign.socialSkip`, SKIPPED `compose_skip`, Compose door only). #112 (16:16) **digest-notice door N** (`GET /api/integrations/cms/digest-notices`, OFF via `DIGEST_NOTICES_ENABLED`; contract FINAL in `docs/CMS_AUDIENCE_SYNC_DESIGN.md` §5.2a; paid = memberRole PREMIUM) + ADMIN Mailercloud status import, and **Telegram** (`@taxscan_in`, channel id -1001476232747, bot `@taxscan_telegram_bot`, ON 16:17 IST, `TELEGRAM_POST_FROM`=2026-11-09T10:47:44Z; first post 16:50 with picture). Shipped in #113: **menu sections** (top row + tab row; ☰ phones only) and **small fixes** (LinkedIn "Organization post creation limit reached" → page held until 00:00 UTC, SKIPPED `org_daily_limit`; push wording; `[social]` any-link boot line; jest leak fixed). **Owner rule 9 Nov: deploy ALWAYS after the Release check.** Free digest now targets TEST segment `EEZEa` (`DIGEST_FREE_LIST_IDS` deleted). **Mailercloud refuses API re-subscribe** of an unsubscribed contact (PUT + upsert both revert) — owner wrote to Mailercloud; CMS keeps its "turn it back on" switch OFF. Shopscan gets ~3 posts/day from LinkedIn (per-org limit). Next build: `2026-11-09-social-page-alerts-pause`. Detail: memory `project_taxscan_push_state`.
**8 Nov, PR #109 LIVE (~11:50 IST, main d233b36, deploy e126fe1f; Release check 05becb8 2,487):** Compose picture field says "Clears after a successful send, so attach it again for the next push if needed."
**8 Nov, PR #108 LIVE (~11:25 IST on the owner's yes, main 99c8d24, deploy 6ae6839e; Release check c8f69aa 2,487/2,487; migration `20261108051708_social_picture`):** an optional **picture on Compose** goes large on both LinkedIn pages (image post) and Facebook (`/photos`, one fallback to `/feed` on a plain 4xx), tagged link in the text; no picture = today's posts. `SOCIAL_PICTURE_ENABLED` **ON since 8 Nov ~11:29 IST** (deploy c2d4a60e). Picture clears after a successful send (one-time send id kept). Served at `/social-images/:file`; `SocialImage` not in the backup. Not in the notification (owner: social pages only; `sw.js` untouched; note taxscan.in serves a CMS-kept COPY of our `sw.js`). CMS is adding server-rendered og tags to non-article pages (due 9–10 Nov) as the fallback picture.
**8 Nov, PR #107 LIVE (~10:50 IST on the owner's "move to production now", main fd4c0ed, deploy 386201c7; guide v2.28; suite 2,470; migration `20261108043339_audience_free_admitted_at`):** owner ruling: **Free = `SwZafy` + every CMS free/ended account** (replaces 24 Oct "SwZafy only"; ~88k, hash count 8 Nov), rolled out ~10k/day; Free is sent manually, only when there is credit. New role FREE behind `AUDIENCE_FREE_READERS` (OFF), `AUDIENCE_FREE_ADMIT_PER_DAY` (0), `AUDIENCE_MC_TAG_FREE` (unset); runbook "Free to CMS free readers". **`AUDIENCE_PULL_PAGE_PAUSE_MS`=2000 default, live** (CMS asked after its 8 Nov 04:30 OOM outage, caused by its own bug, fixed e52f778). Turning the flag off doesn't demote FREE members: roll back with cap 0 + drop the segment. Also ships Send Free dialog Follow-up 1. Release check on 4d59982 passed afterwards (2,470/2,470). **Switched on 8 Nov 10:33 IST:** tag `TS Free reader (auto)` = `SwfaE` (created via API) → `AUDIENCE_MC_TAG_FREE`=SwfaE, `AUDIENCE_FREE_READERS`=true, cap unset (=0); deploy 9863de0a, boot `free readers on (admit 0/day)`.
**7 Nov, PR #106 LIVE (~19:14 IST on the owner's yes, main 8bd1874, deploy d3ed8f05; guide v2.27; suite 2,444; no migrations):** `SOCIAL_ANY_LINK_FROM`=2026-11-07T13:45:53Z (19:15:53 IST) makes a push to any other allowed page reach LinkedIn, Facebook and WhatsApp; `DIGEST_FREE_SEGMENT_IDS` (unset) lets Free target a segment. Set the first to the moment of switch-on and never move it earlier; after a restore, set it to the restore time.
**7 Nov, Retry refused pressed 19:26 IST:** 0 of 79 paid and 1 of 295 former accepted; Mailercloud answers createContact 400 "Invalid email" for well-formed addresses (74 of the 79 on domains with MX), so a repeat press will not help. Those 79 get no paid digest. **Free dialog Follow-up 1 is on develop, not on main.**
**7 Nov, findings:** two paid digests sent with no hard bounces, spam complaints or unsubscribes reported: `KwHuHuf` 1,927 and `KwHEuHf` 1,924. **Owner: paid readers no longer get the hand-made digest. The 79 refused Premium readers are not on its list `SffwSu` either, and get no paid digest.** Of 2,535 tagged paid readers, 1,989 are on `SffwSu`; 1,833 on `SffwSu` are not Premium in the CMS. **Social gap:** `isAllPushesCampaign` accepts only articles, `/course/<slug>` and `/products/<slug>`, so 3 pushes since 4 Nov posted nowhere (`shop…/collections/all`, `/subscription`, `/trackers`), against the owner's "every push" rule; fixed by PR #106 once switched on.
**6 Nov, PR #105 LIVE (~13:02 IST, main cd500da; guide v2.25; suite 2,359):** the audience writer logs why Mailercloud refuses a contact (`[audience] writer refused op=… http=… count=N reason="…"`, redacted, never an address); the Audience card shows refused counts (ADMIN); ADMIN **Retry refused** (`POST /api/digest/audience/retry-refused`, audit `AUDIENCE_REFUSED_RETRIED`, counts only).
**6 Nov, FIRST PAID DIGEST SENT (approved 09:06 IST, confirmed 09:38 IST):** 1,927 sent and delivered, 0 hard bounces at first read. Flags: `AUDIENCE_SYNC_WRITE_MAILERCLOUD`=ON, `DIGEST_PREMIUM_SEGMENT_IDS`=segment `TS Premium segment (auto)` (no Premium list), `DIGEST_AUDIENCE_FROM_CMS` OFF, approval still ON. Audience: 2,622 CMS paid → 2,541 tagged (81 refused on create) → 2,540 after the No marketing rule → 1,927 mailable; the other 613 are unsubscribed, bounced or spam in Mailercloud's own status. **Refresh and read the segment before every approval.** A full tagging run takes ~2.5 h (~92 members a minute, Premium mixed with ~7,000 Former, writes pause 07:10–08:00 IST), not 20 minutes. **Free stays on the staff list:** Free accepts lists only and exclusions are unproven, so it needs a segment build first.
**5 Nov, PRs #103 + #104 LIVE:** Send Free button (`DIGEST_FREE_MANUAL` ON: Approve covers Premium only, Free goes only on its own press); every push gets its own WhatsApp row (ON 16:14 IST).
**4 Nov, PR #102 LIVE (~15:55 IST, main bf5b9e8; guide v2.22; suite 2,266):** every push can post on LinkedIn + Facebook (articles, academy courses, shop products, repeats included; owner's standing rule), per page via `LINKEDIN_TAXSCAN_ALL_PUSHES_FROM`, `LINKEDIN_ACADEMY_ALL_PUSHES_FROM`, `FACEBOOK_ALL_PUSHES_FROM`, all three ON since 2026-11-04T10:26:26Z; never move one earlier. Removing one reposts nothing. **Academy page articles ON since 4 Nov 13:40 IST** (`LINKEDIN_ACADEMY_ORG_URN`, `LINKEDIN_ACADEMY_POST_FROM`), first post OK 13:47 IST. Manual posts continue, no filtering.
**4 Nov, PR #101 LIVE (~12:35 IST, main 28b8be8; guide v2.21; suite 2,023):** LinkedIn + Facebook have **no age limit** (only the page's post-from time is absolute; post rows are not in the backup, so a restore must set every post-from to the restore time first). **LinkedIn Academy page** (company 91100022) built, **OFF** until `LINKEDIN_ACADEMY_ORG_URN` + `LINKEDIN_ACADEMY_POST_FROM` (same articles, shared Taxscan token, own go-live, per-page stops). The LinkedIn app is on the **Development tier**; Standard appeal open, case CAS-12316619-W9J3R4. Detail: `NEXT_STEP.md` top block.
**3 Nov, PRs #99 + #100 LIVE (guide v2.19; suite 1,925):** digest story row fit (picture + text side by side in any desktop
pane, compact text, no gap); **Facebook page posting ON since 17:43 IST** (`src/services/facebook/`, `docs/FACEBOOK_POSTING.md`;
`FACEBOOK_POSTING_ENABLED` + `FACEBOOK_POST_FROM` 2026-11-03T11:59:00Z; the token must be the **Page** token from `me/accounts`,
not the system-user token; paced 1/10 min, 30/day; Graph code 368 = policy stop kept until an ADMIN Resume); LinkedIn picture fix
(encoded image URN); **`SOFT_PROMPT_REAL_SCROLL` ON since 2026-11-03T13:24:51Z** (scroll trigger needs a real reader's input; the
desktop first-page scroll trigger had logged ~79k ghost shows in 11 days). Detail: `NEXT_STEP.md` top block.
**2 Nov, PR #95 LIVE (~15:40 IST; guide v2.16; suite 1,806):** **LinkedIn page posting** (**ON since 2 Nov ~16:30 IST**, post-from 10:26:27Z; `src/services/linkedin/`,
`docs/LINKEDIN_POSTING.md`; flag `LINKEDIN_POSTING_ENABLED` OFF + required `LINKEDIN_POST_FROM`; every pushed taxscan.in
article incl. manual sends, never test-segment-only; hashtags from the CMS public article API keywords/courts; UTMs
`taxscan-linkedin / social / linkedin-taxscan`); old poster in taxscan-automation PAUSED. **SOCIAL menu** (WhatsApp,
LinkedIn), **Channels marks on Campaigns**, opt-in **WhatsApp nudge** (`WHATSAPP_NUDGE_ENABLED` **ON since 2 Nov ~16:00 IST**; staff devices have
`kinds`, existing = digest). Nav: sections + tab row; hamburger ≤720 px only (9 Nov). One shared rule `isPublicArticleCampaign()` (`src/services/social/`).
**2 Nov, PR #94 LIVE (~14:10 IST):** the WhatsApp list was empty — **current taxscan.in article URLs no longer end in
a numeric id** (`/<section>/<slug>`), so anything requiring `-<id>` drops them. `articleKey()` falls back to the URL
(reports/digest fine); the WhatsApp queue now accepts both shapes (`utm_content` = id, else slug).
**2 Nov (PR #93 LIVE, ~13:45 IST; guide v2.14; suite 1,740):** built-in digest — buttons + header no longer pin their
background (dark mode recolours background + text together), header = one banner image
`/email/taxscan-header-1800x220.png` with "Daily Digest · date" below on white (`{{header}}` placeholder), phone pictures
fill the column. **WhatsApp channel queue** (PUSH → WhatsApp, behind `WHATSAPP_QUEUE_ENABLED` — **ON since 2 Nov ~13:55 IST**):
pushed taxscan.in articles in push order with ready post text, Copy/Share/Posted/Skip, links tagged
`taxscan-whatsapp / social / whatsapp-channel / <article id>`; table `WhatsAppPost`, not in the backup. No official
WhatsApp Channel API exists — posting stays manual by design. New standing rule: area tests per build, one full-suite
**Release check** per release, production ~13:00 / ~18:00 IST.

**30 Oct (PRs #86–#92 LIVE):** #90 grouped menu; #91 Ads picture hints; #92 digest polish (old look on phones, default story picture on Templates, 15 stories, warn 80 KB). Earlier: #89 = built-in digest in the old Mailercloud format + desktop/mobile ad images (1720×400 / 1080×1080) + Edit subject before approval (unverified on a real draft) + our dead unsubscribe link removed (Mailercloud's footer is the unsubscribe). Earlier: CMS webhook fence reads Railway's two-hop X-Forwarded-For (the CMS event now lands; Feed 1 end-to-end applied); rate limiters + audit IPs use the same real-client derivation (`requestClientIp`, never `req.ip`); audience tasks 7–8 — send guard + derived targets behind `DIGEST_AUDIENCE_FROM_CMS` (off), Audience card + ADMIN Resume on Digests. Breaker `first_load` awaits the owner's review. Detail: `NEXT_STEP.md` top block.

**Evening 29 Oct (PRs #83–#85):** digest STAGE 2 live sends to the staff list (approval on); CMS Feed 1 receiver ON (Postgres only); CMS reads ON (`READS_SOURCE=cms`, from 8 Oct). (Fence fix shipped 30 Oct, PR #86.)

**Open next steps (2026-10-29):** digest stage-1 week (daily 06:30 drafts, Anagha reviews; owner signs off after 7 clean days); CMS Feed 1 allowlist (~1–2 Nov: set CMS egress IP + W/L secrets, then AUDIENCE_SYNC_ENABLED) and Feed 2 (~4–5 Nov: cms-reads switch-on order in NEXT_STEP); real-Android white-T check; retention rule for CmsArticleView; verify Mailercloud's webhook signature (later). Older list: **Open next steps (2026-10-23; board in `NEXT_STEP.md`; suite 1,147):** deploy the digest PR (all digest flags off)
and run its post-deploy checks (runbook §1.1: 12 migrations, `[digest] disabled …` boot line, push
unchanged, the new icon on a real notification); then runbook stage 1 prerequisites + the Mailercloud tick
list; a real-device staff-push test (Android + iPhone Home Screen); the designer's single-"T" Android badge
(requested); the Postgres password window; the VAPID decision. Compare the soft-prompt v1/v2 funnel from
~2026-11-05. Still with the user, not the codebase: send the editorial 301-redirect note
(`docs/NOTE-TO-EDITORIAL-deleted-articles.email.txt`); the SEO conversation about Discover being
down ~85% since January; the CMS team's Search Console sitemap fetch failures (handed over
2026-09-29 — everything testable from outside passes, so the live candidates are Cloudflare
blocking Googlebot or a stale status); and confirming the Railway e-mandate ceiling was raised so
the billing outage does not repeat. Two slow-burn items: `ArticleReadStat` grows ~2.2 MB/day and
keeps every GA path forever (~4 years of headroom — the `Event` treatment applies), and there is
still no disk-size alert.

**Session cookie expiry — SHIPPED + LIVE 2026-08-06 (PR #50, merge `42db65d`).** Editors were being
logged out ~daily despite the 7-day sliding session, because of the COOKIE, not the session row:
(1) `SESSION_COOKIE_MAX_AGE_MS` stayed at 8h when `SESSION_TTL_HOURS` went 8h → 7 days (2026-06-19),
so the browser dropped the cookie first and the slide was unreachable — now derived from
`SESSION_TTL_HOURS`; (2) the cookie was written only at login, so it never actually slid —
`requireUser` now re-issues it (**same token, only the expiry moves**) as soon as the session
validates, before the role/reset checks, so cookie and DB expiry are always the same instant. The
cookie helpers live in `src/lib/auth.ts` as the SINGLE definition (`clearCookie` only matches
attributes it was written with), and `clearSessionCookie` strips the slide header logout would
otherwise race with. Backend-only: no schema/env/flag change. **Not retroactive** — old 8h cookies
can't be amended remotely, so each editor gets one more early logout and picks it up at next login.
**Can't be verified from outside** (Set-Cookie only appears on a successful login); check via
DevTools → Cookies → `tx_push_session` → Expires ~7 days. Suite **371**.

**Google Discover / News tracking — SHIPPED + LIVE 2026-08-05 (PRs #46/#47).** Discover turned out
to be taxscan.in's biggest Google channel: **109,125 clicks/28d (84%) vs Search 19,752 (15%) and
Google News 1,075 (0.8%)** — 5.5× Search, and invisible in GA4 by construction (a Discover click
carries a plain google.com referrer, so GA4 files it as `google / organic`; the Google app strips
the referrer into `(direct)`). Search Console's `type` parameter is the only authoritative split.
`ArticleSurfaceStat` + `searchSurfaces.ts` (flag-gated ~6h cron, same never-call-Google-on-the-
request-path invariant as GA reads) feed a fifth **Surfaces** tab on Reports: Discover/News clicks
by category and bench over trailing windows + most-surfaced articles. Deliberately NOT columns on
Campaigns — Search Console has no data at all for the newest 2-3 days, so fresh rows would always
read as no-data. Flags: `SEARCH_CONSOLE_ENABLED`=ON, `SEARCH_CONSOLE_SITE_URL`=`https://www.taxscan.in/`
(URL-prefix property), `SEARCH_CONSOLE_LOOKBACK_DAYS`=7. **⚠️ OPEN: a one-off history backfill** —
the rolling 7-day lookback means every window currently shows the same ~8 days; raise the lookback,
run one sync, put it back (see `NEXT_STEP.md` item -6). The panel is honest about this meanwhile
via `dataFrom`. **Superseded 2026-08-06 — the backfill is done and the tab is month-based; see the
Surfaces-rebuild note above.**
A tapped notification hit taxscan's 404: the desk published one story twice (two ids/slugs), GUID
dedupe can't see a re-post so the second copy pushed as fresh news, then the desk deleted one of the
two posts. Not a URL bug on our side — and note taxscan resolves articles by the **trailing id and
301s any slug**, so only an actual deletion can break a pushed link. GA4 measured 2 dead pushes in
14 days (~1.5% of ~129), each to ~2,550 subs. Shipped behind two flags (suite 338/338):
`DUPLICATE_TITLE_GUARD_ENABLED` (repeat headline within `DUPLICATE_TITLE_WINDOW_HOURS`=72 → REVIEW,
defer-not-drop) and `LINK_CHECK_ENABLED` (pacer HEADs the URL pre-dispatch, archives a deleted
article as EXPIRED, reason `dead_link`; **fail-open** — only 404/410 count). **Both flags set true
on Railway 2026-07-28 13:23 UTC; verified live** — poll lines now log `duplicates=` (a field that
exists only in the new build). **Residual gap needs editorial, not code:** a notification already
delivered can't be edited, so taxscan must **301-redirect removed duplicates to the survivor**
(note drafted at `docs/NOTE-TO-EDITORIAL-deleted-articles.md` — user to send). See `NEXT_STEP.md`
item -4.

**Prior board state: clean as of 2026-07-15.** Last item (report-logic corrections)
SHIPPED to `main` this date; editorial confirmed and **FEMA is kept as a separate row** (user's
decision). The user delivered the corrections as **column G of `docs/News-vs-Articles-Study.xlsx`**
(71 keyword→category rules). Decisions: strong **title keyword wins over generic RSS tags**;
**broad keywords constrained to safe phrasings**; do **BOTH** the category remapping AND the
News/Articles/Job split. Merged develop→main (**PR #39** `b0d08b5`, suite 324/324) — report-only
in `src/services/reports.ts` (title-first `reportCategory`, widened safe keyword sets,
`\bGST\b`→GSTR/GSTN/IGST fix, U+2011-hyphen fix, DRT/DRAT benches + PCESTAT, `detectContentType`
splitting Uncategorized→Other News/Articles–General and Unspecified→No bench – News/Articles/Job
posts; `readsReport` uses the new row-key helpers). **Coverage 59/71** (12 held back = broad-word
collisions, uncaught by design; default safely). Fixtures committed as regression oracles. Editorial
PDF at `docs/News-vs-Articles-Report-Corrections.{html,pdf}` (untracked) — circulated + confirmed.
**Post-ship (PR #40 `98d9f95`):** validated old-vs-new over a live prod week (6–12 Jul, 225 unique)
and fixed a false positive — Benami/PMLA keyword now matches **`unexplained asset(s)` only** (s.68/69
"unexplained cash credit/income/investment" are Income-Tax, NOT PMLA). **VERIFIED LIVE 2026-07-15:**
`/api/reports?period=weekly` returns the new rows (No bench – News/Articles/Job posts, Other News);
Uncategorized/Unspecified gone. History reclassifies automatically (computed at report time).
Groundwork done 2026-07-13 (News-vs-Articles study): full prod dump
(1,137 unique articles, 1 Jun–13 Jul) shows the report's residual rows (240 items) split
**News 115 / Articles (knowledge content) 91 / Job posts 34** — Uncategorized is 87%
adjacent-law court news (SARFAESI/DRT/NI Act/PC Act titles with no tax keyword); Unspecified
is 44% Articles + 39% dept news + 17% job posts. A draft title-grammar `detectContentType`
classifier (~97% vs manual read of all 240) + labeled ground truth + shareables live in
`docs/News-vs-Articles-{draft-classifier.ts,study-data.json,Study.{html,pdf,xlsx}}` (untracked
by design). Proposal on the table: split both residual rows by content type + add DRT/DRAT
benches (report-only; history reclassifies). Details in memory `news-vs-articles-study` +
NEXT_STEP.md item -3. GA4 reads (item 10) closed 2026-07-11 with all four pieces live.
Closed for the record: keep-warm is fine (UptimeRobot 5-min pings, 100% uptime —
the flaky GitHub `*/5` ping is redundant); session TTL raised 8h → 7-day sliding (2026-06-19 —
but the COOKIE capped it at 8h until PR #50 on 2026-08-06, see above; that is why editors kept
being logged out);
watch items (backfill unsub 0.016%, report emails landing, retention-3d working) all verified
healthy 2026-07-10; Compose "Force" stays default-OFF by explicit user decision — don't
re-propose. First scheduled email with the reads section went out Mon 2026-07-13 07:00 IST —
confirm with the user it landed well. See `NEXT_STEP.md`.

**Read for detail:** `NEXT_STEP.md` (running state board + capability overview),
`SEND_PACING_PLAN.md`, `KNOWN_ISSUES.md`, `README.md`, `SECURITY.md`, `docs/EMAIL_DIGEST_DESIGN.md`,
`docs/DIGEST_PILOT_RUNBOOK.md`, `docs/BACKUPS.md`. Keep this section +
`NEXT_STEP.md` current when shipping.

## Stack (do not change without asking)
- Backend: Node.js 24 LTS + TypeScript + Express. The exact runtime is the `FROM node:24.x.y`
  tag in `Dockerfile` (24.22.1 since 2026-10-23, the 2026-10-21 security release); `engines` keeps
  the major line. Bump the Dockerfile tag for each Node security release.
- DB: PostgreSQL via Prisma ORM, hosted on Railway (see section 0.6)
- Push: the `web-push` library (VAPID)
- Scheduling: `node-cron` for RSS polling (NO Redis/BullMQ in Phase 1 — keep it simple)
- RSS: `rss-parser`
- Admin UI: Vue 3 + Vite (small SPA that calls the API)
- Email: the Mailercloud API for the digest (behind the `DigestSender` interface); ElasticEmail
  for internal mail (report emails, digest alerts) — deliberately a different channel

## Hard rules
- HTTPS everywhere in production; localhost is fine for dev (browsers treat it as secure).
- Every subscription is tagged with a `portal` field ("taxscan" for now).
- Never trigger the native browser permission prompt directly — always a soft prompt first.
- Prune dead subscriptions on 404/410 from the push service.
- Dedupe RSS items by GUID so an article is never sent twice.
- Secrets (VAPID keys, DB URL, admin password) live in .env, never committed.

## Workflow
- All work happens on the `develop` branch. NEVER commit directly to `main`.
- Ship by opening a PR `develop` → `main` (`gh`) and merging it; Railway auto-deploys `main`.
  Behaviour-changing features land behind a flag (default off) and are enabled deliberately.
- The image is built from the repo's `Dockerfile` (Railway builder = **Dockerfile** since
  2026-10-23; it was Nixpacks, whose pinned nixpkgs held Node at 24.10.0). The remaining deploy
  settings (`/healthz` healthcheck, restart on-failure ×5) live in the Railway **service
  settings**, not in the repo — `railway.json` was removed 2026-10-07 ahead of Railway's
  2026-12-01 Config-as-Code cutoff. Rollback for a bad image: set the builder back to Nixpacks.
  **Never `railway config apply` a generated IaC file**: its plan showed it would delete all 65
  service variables (incl. VAPID keys) and disconnect GitHub.
- **Agents + machine resources (owner's standing rule, 2026-10-21):** at most **two** agents or
  background programs in parallel, together using **no more than half this Mac** (4 cores / 8 GB) —
  jest is capped at `maxWorkers: 2`, long work runs under `nice`, one test run / dev server / browser
  at a time. Project roles live in `.claude/agents/` (software-architect, product-manager,
  backend-developer, ui-developer, qa-verifier, devops-engineer, record-keeper, authz-sweeper,
  audience-strategist); default pipeline Architect → Developer → QA. Agents never push or merge.
- **Testing + release rhythm (owner's standing rule, 2026-11-02).** A build runs tsc, lint, its new tests and the test
  files of the area it touched, with **no full suite** unless it touches a shared foundation (schema/migration, auth,
  send path/pacer, config/env, `useApi`). The **full suite runs once per release** (`Release check`,
  `docs/briefs/BUILD-SESSION.md` §6) on `origin/develop`. **Since 3 Dec 2026 the Release check is the GitHub Actions run
  (`.github/workflows/ci.yml`, workflow "CI") for that exact develop commit** (push-triggered; full suite ~1.5 min, whole run
  ~2.7 min; repo public, no secrets, dummy env). A newer push to develop CANCELS the running check (concurrency), so push
  nothing to develop, not even record commits, while a Release check runs. `gh workflow run ci.yml` 404s until ci.yml is on `main`. Production moves at most **twice a day, ~13:00 and ~18:00
  IST**, only for a develop hash that passed, on the owner's yes; urgent fixes outside the windows on the owner's say. **Deploy ALWAYS after the Release check (owner, 9 Nov)** — a build's own full-suite run never stands in for it.
- **Two-session workflow (owner, 2026-10-29).** A **planning** session talks with the owner, reads code + prod
  read-only, writes one brief per change (`docs/briefs/<date>-<name>.md`, from `docs/briefs/TEMPLATE.md`),
  reviews each build's `.REPORT.md`, merges `build/<name>` → `develop`, and moves to `main` only on the owner's
  explicit yes. It is the ONLY session that edits the record (this file, `NEXT_STEP.md`, `KNOWN_ISSUES.md`,
  memory) and it runs no full suite. A **build** session follows `docs/briefs/BUILD-SESSION.md`: its own
  worktree off `origin/develop` + its own `taxscan_push_build_<name>` DB + a minimal `.env` with no live keys,
  one code commit + one report commit, pushes only its branch, never touches `main`/`develop`/Railway/the stash.
- Work one numbered task at a time. After each, run the acceptance check, then stop and summarize.
- Commit to `develop` after each task with a clear message (e.g. "Task 3: VAPID config").
- Write tests as you go. Keep functions small and documented.
