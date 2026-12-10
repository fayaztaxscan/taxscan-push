# Brief: WhatsApp Devices Stage B — tracked ad links, advertiser report, week calendar

- **Date / name:** 2026-12-10-whatsapp-ads-stage-b  →  branch `build/whatsapp-ads-stage-b`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). UI items go to the `ui-developer` agent.
- **Parent brief:** `docs/briefs/2026-12-10-whatsapp-devices.md` — Revision 1 **R2 (week calendar)** and **R4**, acceptance tests
  **14** and **15**. Those sections are the spec; this brief adds only what Stage A taught us.

## Goal
Every ad posted from a WhatsApp device carries a tracked short link; seniors see posts and clicks per ad, device and day, can
download a CSV and a summary image for the advertiser, and see a week calendar of which ad runs where.

## Why (owner, 10 Dec 2026)
> "Between each article posting the device managers ensure to post an ad, which is where our revenue opportunity is lying."
> Owner: "yes, start stage B" (after Stage A went live 12:15 IST, switched on 13:23 IST).

## Scope
**In:**
1. Tables (additive): `WhatsAppAdLink` (adId, deviceId, code unique, createdAt; one per ad+device, created lazily the first time
   a bundle for that ad+device is built) and `WhatsAppAdClick` (adId, deviceId, day `@db.Date` IST, clicks int; unique
   adId+deviceId+day; upsert increment). No IP, no user agent, no referrer stored.
2. Public `GET /go/:code` (mounted at the app root, NOT under `/api`; works with the flag on only, else 404):
   - code format check first (`^[A-Za-z0-9]{8,16}$`, else 404); unknown code → 404; ad deleted → 404;
   - crawler / link-preview user agents are redirected but NOT counted (at least `WhatsApp/`, `facebookexternalhit`,
     `Facebot`, `TelegramBot`, `Twitterbot`, `LinkedInBot`, `Slackbot`, `Googlebot`, `bingbot`, generic `bot|crawler|spider|preview`);
   - otherwise increment today's IST counter, then **302** to the ad's saved `url`; when that URL's host is a Taxscan host
     (`ALLOWED_PUSH_HOSTS`), add `utm_source=taxscan-whatsapp&utm_medium=whatsapp&utm_campaign=whatsapp-<slug>&utm_content=ad-<adId short>`
     via the shared `withSocialUtm`; other hosts unchanged. An ad with no `url` → 404;
   - `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`;
   - rate limit per client IP via the existing `requestClientIp` (never `req.ip`; Railway two-hop XFF) — e.g. 120/min → 429;
   - never redirects to anything but the stored URL (no query passthrough → no open redirect).
3. Bundle text (Stage A's "Copy/Share article + ad"): the ad line now carries `https://push.taxscan.in/go/<code>` for that ad+device
   instead of the tagged destination (only when the ad has a `url`). Use `APP_BASE_URL` for the origin. The `/go/` link must
   pass whatever allowlist check the bundle text runs.
4. Ad save validation (if not already in Stage A): `url` https only, no `user:pass@`, ≤ 2,000 chars.
5. **Ad report** (seniors only, a new tab **Ad report** in WhatsApp Devices): pick an ad (default: live or most recent) and a range
   (last 7 / 30 days / custom ≤ 400 days, IST); shows posts (from `WhatsAppAdPost`) and clicks (from `WhatsAppAdClick`) by device
   and by day, totals, clicks per post; **Download CSV** (`date,device,posts,clicks`, IST dates, one row per day×device + a total
   row) and a **share card image** in the house `ShareCard` style (ad title + advertiser, range, total posts, total clicks, top
   devices) — fixed width, built from the screen's own numbers.
   API: `GET /api/whatsapp-devices/ads/:id/report?from&to` + `…/report.csv`.
6. **Week calendar** (seniors, on the Ads tab): rows = active devices, columns = 7 IST days (prev/next week), blocks = ads live on
   that device that day (respect start/end, allDevices, target devices, Paused/Ended; windows shown as a small time label).
   Click a block → that ad's edit form. Phones: a per-day list instead of the grid.
7. Guide: short sections for tracked links, Ad report, calendar; version bump.

**Out:** per-reader tracking of any kind; click attribution to articles; Reports → WhatsApp changes (that tab is CMS views);
the chart-colour nit; changes to Stage A behaviour beyond the bundle link.

## Acceptance tests
Parent tests 14 and 15, plus:
17. Bundle text for an ad with a url contains `/go/<code>` (stable per ad+device: building it twice gives the same code; a
    different device gets a different code); an ad without a url keeps its text-only line.
18. `/go/` with the flag off → 404; code with bad characters → 404 without a DB query (assert).
19. Click counting writes only (adId, deviceId, day, clicks) — assert the stored row shape — and two clicks the same IST day make
    clicks=2; a click at 23:59 IST and 00:01 IST land on different days.
20. Calendar: an ad Paused or outside its dates is absent; allDevices ad shows on a device added later.
21. CSV: header, IST dates, totals row; a non-senior PUBLISHER gets 403 on report + CSV; bearer ok.
22. tsc, lint, new + touched area tests, **full suite** (schema + a public route).

## Constraints
- Flag: rides `WHATSAPP_DEVICES_ENABLED` (already ON in prod) — so `/go/` goes live on deploy. No new flag.
- Migrations: additive only. Full suite: yes.
- Public route: list it in the REPORT as the one new unauthenticated door, with its rate limit and what it stores.
- No personal data stored or logged for clicks (no IP, UA, referrer in DB or logs).

## Context the builder needs
- Stage A code: `src/services/whatsapp/deviceAds.ts` (rotation, bundles), `devices.ts`, `src/routes/whatsappDevices.ts`
  (`gate('senior')`), `admin/src/components/WaDeviceAds.vue`, `WaDevicePost.vue`.
- `requestClientIp` (src/lib) for the limiter key; existing public routes (`/social-images/:file`, `/api/track`) for patterns.
- Cloudflare proxies push.taxscan.in: `no-store` keeps the 302 from being cached.
- House share-card style: `admin/src/components/ShareCard.vue`; IST helpers used by Reports → Audience.

## Follow-up 1 (owner, 10 Dec): device colours match their names in Reports → WhatsApp
> Owner: "do the colour fix too" (builder note on PR #131: "Blue" draws teal, "White" pink).

Same branch, same REPORT. `admin/src/composables/whatsappReadsView.ts` `assignStyles` (+ share card / legend use the same map):
- A device whose **name** (case-insensitive, trimmed) is a colour word gets that colour, fixed: blue `#2563eb`, white = **white
  fill with a 1 px slate outline** (`#64748b`; bars, legend swatches and table swatches all outlined so it is visible on white),
  black `#111827`, red `#dc2626`, green `#16a34a`, yellow `#eab308`, orange `#ea580c`, purple `#7c3aed`, pink `#db2777`,
  grey/gray `#6b7280`, brown `#92400e`, teal `#0d9488`, navy → keep distinct from Premium (use `#1e3a8a`).
- **WhatsApp Channel** moves off sky blue (it would read as "Blue") to WhatsApp green-teal `#25a18e`; Premium stays navy;
  Other stays `#94a3b8`. If a device is named "green"/"teal", it still gets its word colour and Channel keeps its own — check the two
  are told apart (different lightness) and note it in the REPORT.
- Devices with non-colour names (ABD…) keep the hashed palette, but the palette must never hand them a hue that a colour-named
  device present in the same report already uses (drop those slots for that report).
- Tests: Blue → `#2563eb`, White → white + outline, ABD never gets blue/white when Blue/White are present, Channel ≠ Blue.
- Screenshot the tab with ABD / Blue / White / Channel / Premium present (desktop + 360 px).

## Follow-up 2 (owner, 10 Dec): articles and the ad are posted SEPARATELY — "Copy next 2", then the ad later
> Owner (with a screenshot of WhatsApp Premium Group's "Copy next 2" card): "Currently user can only select one article. Instead
> we need to give option for user to copy next 2 like we did for whatsapp premium group." … "Ad is not posted along with 2
> articles. It is always posted after a while only."

Changes to the Stage A device Post tab (`WaDevicePost.vue`, `deviceAds.ts`, routes), same branch, same REPORT:
- **Articles card = Premium Group's pattern:** "Copy next 2" (the two newest To do on this device — due repost requests first,
  then newest pushes), the two headlines with their times under it, Share on phones, and "Mark both posted" (marks the two
  articles on this device). One left → "Copy next 1". Per-row Copy / Posted / Skip stays.
- **Ad card, separate, below it:** "Next ad: <title>" (picked by the Stage A rotation), "Copy ad" / "Share ad" (with picture on
  phones), "Mark ad posted" (writes one `WhatsAppAdPost`). Its link is the Stage B `/go/<code>` link. No live ad → the card says
  "No ad scheduled for <device> now — tell a senior".
- **Due hint:** the ad card is highlighted "Ad due now" when articles posted on this device since its last ad ≥ `articlesPerAd`;
  otherwise it shows "Ad after N more article(s)". The red mark (articles posted without an ad) keeps working from the two counts.
- **articlesPerAd:** allowed 1–4; default for NEW devices **2**. Existing devices keep their value (the owner sets them on screen).
- Remove the combined "article + ad" bundle buttons (and their combined mark endpoint) — or keep the endpoint unused only if
  removing it breaks tests in a way that needs a migration; say which in the REPORT.
- Acceptance 23: Copy next 2 copies 2 posts (device UTM, joined by one blank line, like Premium); Mark both posted marks both on
  this device only; ad card copies only the ad with its `/go/` link; "Ad due now" appears after `articlesPerAd` article marks and
  clears after "Mark ad posted"; screenshots desktop + 360 px.

## Follow-up 3 (owner, 10 Dec): "Copy next 2" on WhatsApp Channel
> Owner: "WhatsApp Channel: add a 'Copy next 2' button like Premium Group's (two unposted articles, no ad)."

Same branch, same REPORT. `admin/src/views/WhatsApp.vue` + `src/services/whatsapp/queue.ts` / `src/routes/whatsapp.ts`:
- A card at the top of the WhatsApp Channel list, the same look and wording pattern as WhatsApp Premium Group's: "Copy next 2",
  the two items with their push times, Share on phones, and "Mark both posted". One left → "Copy next 1"; none → the card says
  "Nothing left to post for this day".
- **Which two:** the channel list says "Post in this order" (push order, oldest first), so "next 2" = the FIRST two To do rows of
  the selected day in that order (not the newest). Compose-skipped rows and Posted/Skipped rows are never picked.
- Text = the two rows' existing ready posts (unchanged format and UTMs, now `utm_medium=whatsapp`), joined by one blank line,
  built on the server (add `next2` to the queue response like `premium.ts` does).
- "Mark both posted" uses the existing per-row mark logic for both (same shared marks, same audit/no-audit as today).
- Acceptance 24: next2 picks the first two To do in push order on the selected day; skips compose-skipped; one left → 1;
  Mark both marks exactly those two; screenshots desktop + 360 px.

## Follow-up 4 (owner, 10 Dec) — REDESIGN of the ad part: ads are scheduled Compose pushes; "Post to" carries the WhatsApp lists
> Owner: "all you had to do was add WhatsApp Premium Group and each of the WhatsApp devices under 'Post to' no?" … "that would
> have made it so easy for a user to schedule all ads from just one page right?" Prod shows the team already schedules ~4 promo
> pushes a day in Compose (academy courses, shop products, /trackers, /subscription). **This replaces the WhatsApp Ads design
> (parent Revision 1 R2/R4 ad source, Follow-up 2's ad card source, the calendar).** Commit 1 (colours + Channel Copy next 2)
> is unaffected.

**Compose "Post to" (the one page where ads are scheduled):**
- `GET /api/social/pages` (Compose's tick list) adds **WhatsApp Premium Group** (key `whatsapp_premium`, when its flag is on) and
  **one tick per ACTIVE WhatsApp device** (key `whatsapp_device:<slug>`, label = device name, when the devices flag is on). This
  becomes async (devices are DB rows); keep the existing pages' order, WhatsApp entries after "WhatsApp channel".
- **Default ticked**, like every other "Post to" entry (owner's standing rule: every push goes everywhere unless unticked);
  unticked keys go into `Campaign.socialSkip` exactly as today (`isComposeSkipped`). A device added later appears ticked.
  `unknownSocialKeys` must accept `whatsapp_device:<slug>` for existing slugs (and a deactivated slug: accepted, no effect).

**Where a Compose push shows up:**
- **Device list:** already lists every push of 48 h; now a push whose `socialSkip` names `whatsapp_device:<slug>` is NOT listed on
  that device. A push that is not a taxscan.in article (course / product / page — reuse `pushKindOf`) is a **promo**: shown
  marked **"Ad"**, never picked by "Copy next 2" (articles only), and offered on the **ad card**.
- **WhatsApp Premium Group list:** keeps every captured article; ADDS pushed promos of the last 48 h unless `socialSkip` names
  `whatsapp_premium`, marked "Ad", never in its "Copy next 2", offered on a Premium **ad card** with the same behaviour as a device's.
- **Ad card (device and Premium):** "Next ad: <push title>" = the newest promo on that list not yet marked on that list; Copy /
  Share (picture if the push had one) / Mark ad posted / undo. "Ad due now" / "Ad after N more article(s)" from `articlesPerAd`
  (devices; Premium uses a fixed 2) and the red mark keep working, counting promo marks as ads. No unposted promo → "No new ad from
  Compose — the last one is already posted" (offer re-copy of the latest).
- Post text for a promo = the existing push post text (`buildPushPostText`) with the list's UTMs (`whatsapp-<slug>` /
  `whatsapp-premium`, medium `whatsapp`), the link replaced by the tracked `/go/<code>` link.

**Tracked links + report (keep, re-keyed):** `WhatsAppAdLink` / `WhatsAppAdClick` keyed by **campaignId** (the Compose push) +
list (`deviceId` or the Premium list — use a nullable deviceId + a `list` discriminator, or a fixed pseudo-device; your call, say
which). The branch migration is not in prod, so reshape it freely. `/go/` behaviour, privacy and limits unchanged; it redirects
to the push's URL (with the list's UTMs for Taxscan hosts). **Ad report** = per Compose promo push: posts (marks) and clicks by
list (devices + Premium) and day, CSV + share card; seniors only. The picker lists promo pushes of the range.

**Remove:** the WhatsApp Devices **Ads** tab, ad create/edit/status/rotation/caps/windows endpoints and UI, the week calendar,
and the Stage A ad bundle. Keep the Stage A tables `WhatsAppAd`, `WhatsAppAdDevice`, `WhatsAppAdPost` in the DB (no drop — they
are live; note them for a later clean-up) but nothing reads or writes them. Plan tab (Today's plan + articles-per-ad 1–4 + red
mark) stays. Guide: ads are scheduled in Compose; "Post to" chooses the WhatsApp lists.

**Acceptance (replaces 11–16, 20 and the ad parts of 23):**
25. Compose tick list includes Premium + every active device, ticked by default; an unticked device's key lands in socialSkip.
26. A course push unticked for Blue: listed on ABD (as Ad, on the ad card), absent on Blue; an article push is never on an ad card.
27. Premium list shows a pushed promo (not skipped) as Ad; its Copy next 2 still picks articles only.
28. Ad card: newest unmarked promo; Mark ad posted → next one; "Ad due now" after articlesPerAd article marks; red mark counts promo marks.
29. `/go/` for (campaign, list): stable code, counted per day, redirect to the push URL with the list's UTMs; privacy assertions as test 19.
30. Ad report per promo push: posts + clicks by list and day; CSV; 403 for non-seniors.
31. Ads tab + ad endpoints gone (404); Stage A tables untouched (assert migration has no DROP).
32. Full suite.

## Follow-up 5 (owner, 10 Dec): "Schedule again" for a Compose push — Everywhere or WhatsApp lists only
> Owner: "one post that we scheduled using compose, user might want to post that again after few hours or next day. Can we make
> that easy to duplicate and schedule again?" → both options ("Yes"). Prod: the GSTR-9 course promo was hand-recomposed ~5× in a week.

Same branch, in commit 2 (it uses Follow-up 4's Post-to WhatsApp ticks). UI → ui-developer.
- **Button "Schedule again"** on every Compose-made push (`createdByUserId` set) in **Campaigns** (sent ones) and the **Send queue**
  (scheduled ones). Opens a small dialog: **Everywhere** | **WhatsApp lists only**, and a time from quick picks **In 3 hours**,
  **This evening 18:00**, **Tomorrow 09:00**, **Tomorrow 13:00**, or a custom IST date-time (not in the past, ≤ 14 days; reuse
  the repost quick-pick helper; hide picks that are already past).
- **Everywhere** → opens **Compose pre-filled** from that push (`/compose?from=<campaignId>`; server `GET /api/campaigns/:id/compose-copy`
  returns title, body, url, icon, audience/topics, socialSkip ticks, and the picture if its `SocialImage` file still exists; never
  breaking/force; a fresh `clientRequestId`) with "Schedule for later" set to the chosen time. The sender reviews and presses
  Schedule as usual — nothing is created until then; all Compose checks (allowlist, night rule, duplicate_send) apply unchanged.
  ADMIN + PUBLISHER (same as Compose).
- **WhatsApp lists only** → no new push notification, no social pages. Pick lists (every active device + WhatsApp Premium Group,
  all ticked by default) + time → creates a **repost request for that promo** (extend `WhatsAppRepostRequest`/`Target` to carry a
  campaignId promo and the Premium list as a target; branch migration not in prod, reshape freely). From its time it is offered
  on each chosen list's **ad card** first ("Again: <title> — asked by <name>"), with the list's tracked `/go/` link (same code as
  the original: clicks add up per campaign+list), until that list marks it. Seniors only (same as repost requests); the requester
  sees done/not yet per list and can cancel, as for article reposts.
- Acceptance 33: Everywhere pre-fills every field incl. ticks and picture-if-present, sets the time, sends nothing until Schedule;
  a second Schedule with the same text is a NEW send (fresh clientRequestId). 34: WhatsApp-only creates no Campaign and no push;
  appears on the chosen lists' ad cards only from its time; marking on ABD leaves Blue open; non-senior 403. 35: buttons absent on
  pacer/RSS pushes; screenshots desktop + 360 px.
