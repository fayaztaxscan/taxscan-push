# REPORT: whatsapp-ads-stage-b — ads are scheduled Compose pushes, tracked /go/ links, Ad report, Schedule again

- **Branch:** `build/whatsapp-ads-stage-b` (base `origin/develop` c10e8d0; brief commits df20e9b FU1, 2637760 FU2, f6f4a9d FU3, 96dd8e4 FU4, 91787b5 FU5 were read from `origin/develop`).
- **Code commits (two, as agreed):**
  - **Commit 1 `c6e07d3`** — device colours in Reports → WhatsApp (FU1) + "Copy next 2" on the WhatsApp Channel (FU3). Self-contained (see "Commit 1 on its own" below).
  - **Commit 2 `5e1459d`** — everything else: FU2 (superseded by FU4), **FU4** (ads = scheduled Compose pushes), **FU5** (Schedule again), guide v2.52.
- Screenshots (25) ride in this report commit: `docs/briefs/2026-12-10-whatsapp-ads-stage-b.shots/`.
- **Not built (not asked):** a `Send queue` button for Schedule again (see Deviations 7), any flag, any change to the pacer, the push send path or the reports.

## What was built

### Commit 1 (FU1 + FU3)
- **Colours** (`admin/src/composables/whatsappReadsView.ts` + `WaReadsChart.vue`, `ReportsWhatsApp.vue`, `AudienceTip.vue`): a device whose name is a colour word gets that colour (the brief's table); **White** = white fill + 1 px slate outline everywhere (bars, legend, table swatches, share card). Channel is now WhatsApp green-teal `#25a18e`, Premium navy, Other slate. Devices with other names keep the hashed palette minus every hue a colour-named device present in the report already uses.
- **Channel "Copy next 2"** (`queue.ts` `next2`, shared `WaNextCard.vue`, `WhatsApp.vue`): the first two To do rows of the selected day in push order (skipping compose-skipped and Posted/Skipped), one left → "Copy next 1", none → "Nothing left to post for this day"; Share on phones; "Mark both posted" reuses the per-row mark.

### Commit 2 (FU4 + FU5) — the redesign
- **Compose "Post to"** gains **"WhatsApp Premium Group"** and one tick per ACTIVE device, labelled **"WhatsApp · <device name>"** (planner, 10 Dec; the device screens and reports keep the bare name). Default ticked; an untick lands in `Campaign.socialSkip` as `whatsapp_premium` / `whatsapp_device:<slug>` (an unknown key is 400; a deactivated device's key is still accepted, no effect). The ticks appear only while `WHATSAPP_PREMIUM_ENABLED` / `WHATSAPP_DEVICES_ENABLED` are on.
- **Promos.** A push whose URL is a course / product / page (not an article) is a promo. On a device list it is an **"Ad" row** (badge + kind chip), never in Copy next 2, and never on a device the push was unticked for. The Premium list adds promos of the last 48 h (unless unticked for Premium).
- **Ad card** (one shared `WaAdCard.vue`, device Post tab + Premium view): "Next ad: <title>" (the newest unmarked promo), Copy ad / Share ad (picture goes with it on phones), **Mark ad posted** (+ Undo, no time limit), "Ad due now" / "Ad after N more article(s)", and the plain message **"No new ad from Compose — the last one is already posted."** with "Copy the last ad again" (= the ad this list marked most recently, a repeat included). The **red mark** counts ad marks: `gap = max(0, articles − (ads + 1) × articlesPerAd)`; Premium's rhythm is fixed at 2 articles per ad.
- **Tracked links.** The ad text carries `https://push.taxscan.in/go/<code>` — one code per (push, list), created lazily; `GET /go/:code` (app root, not under `/api`) answers 302 to the push URL with that list's UTMs (`whatsapp-<slug>` / premium), counts one click per request per IST day, never counts crawlers or HEAD, 404 on a malformed or unknown code, `no-store` / `no-referrer` / `noindex`, 120/min per client IP (`requestClientIp`). Stored: link = push, list, code, created; click = push, list, day, clicks. Nothing else.
- **Ad report** (new tab, **seniors only**, replaces the Ads tab): a picker of the promo pushes of the range, then headline clicks / posts / clicks per post, a by-list table, clicks and posts per day, **CSV** `date,device,posts,clicks` (+ a final `Total,All devices,…` row, formula-neutralised) and a share card (headline + "Top lists by clicks"). Posts = POSTED marks (device marks, Premium marks and Schedule-again marks) by the IST day they were marked.
- **Plan tab:** pill "N ads waiting" per device, an amber "No ad waiting for X — schedule one in Compose (Post to)" when 0, promo repost requests in the requests list with per-list done / not yet (Premium included) and Cancel.
- **Schedule again (FU5)**, a link on every Compose-made push on **Campaigns** (`createdByUserId` set; sent and still-scheduled rows; not on pacer/RSS pushes), one dialog:
  - **Everywhere** → Compose opens pre-filled from the new `GET /api/campaigns/:id/compose-copy` (title, body, URL, icon, audience, still-valid ticks, picture when Compose pictures are on; never breaking/force; fresh one-time `clientRequestId`) with "Schedule for later" set to the chosen time and a banner "Copied from "<title>". Review it, then press Schedule." Nothing is created until Schedule is pressed; two Schedules = two campaigns.
  - **WhatsApp lists only** (seniors; promos only) → `POST /api/whatsapp-devices/promos/:id/again {deviceIds|'all', premium, postFrom, note}`: **no Campaign, no push, no social post**. It creates one repost request (devices + a Premium target) shown **first** on each chosen list's ad card as **"Again: <title> — asked by <name>"** (note + that list's tracked link, the same code as the original) from its time until that list marks it. The requester sees done / not yet per list in the Plan tab and can cancel the open parts.
  - Quick picks In 3 hours (rounded up to 5 min) / This evening 18:00 / Tomorrow 09:00 / Tomorrow 13:00 / Another time (IST, ≤ 14 days; past picks hidden). The server enforces not-past / ≤ 14 days.
- **Removed:** the Ads tab, ad form, rotation, caps, windows, week calendar, the Stage A ad bundle and the `/ads…` endpoints (404 now): `deviceAds.ts`, `WaDeviceAds.vue`, `WaDeviceCalendar.vue` deleted.
- **Guide v2.52** (`docs/Taxscan-Push-Admin-Guide.html`): Compose "Post to" with the WhatsApp ticks, new sections "Ads on the WhatsApp lists: you schedule them here" and "Schedule again: repeat a push you made", Premium "Ads" bullet, Devices section rewritten, Campaigns / Queue pointers.

## Files changed
(`git diff --stat c10e8d0 HEAD`: code 47 files, +6,133 / −2,024, guide +65 / −26 on top of v2.51.)
- **Schema / migrations:** `prisma/schema.prisma`, `prisma/migrations/20261210091034_whatsapp_ad_links/`, `prisma/migrations/20261210091929_whatsapp_promo_again/`.
- **Server:** `src/routes/go.ts` (new), `src/routes/api.ts` (`/api/send` accepts the WhatsApp keys, `GET /api/campaigns/:id/compose-copy`), `src/routes/whatsapp.ts` (Premium repost mark), `src/routes/whatsappDevices.ts` (promos / report / CSV / again), `src/app.ts` (mounts `/go`), `src/services/social/pages.ts` (WhatsApp lists in Post to), `src/services/whatsapp/`: `pushRows.ts`, `promos.ts`, `promoAgain.ts`, `adLinks.ts`, `adReport.ts` (new / rewritten), `devices.ts`, `premium.ts`, `reposts.ts`, `deviceTypes.ts` (contract), `deviceAds.ts` (deleted), `queue.ts` (commit 1).
- **Admin:** new `WaAdCard.vue`, `ScheduleAgainDialog.vue`, `WaDeviceReport.vue`, `composables/scheduleAgain.ts`, `whatsappAdsView.ts`, `downloadAuthed.ts`; changed `WaDevicePost.vue`, `WaDevicePlan.vue`, `WhatsAppDevices.vue`, `WhatsAppPremium.vue`, `Campaigns.vue`, `Compose.vue`, `deviceView.ts`; commit 1: `WaNextCard.vue`, `WhatsApp.vue`, `whatsappReadsView.ts`, `WaReadsChart.vue`, `ReportsWhatsApp.vue`, `AudienceTip.vue`; deleted `WaDeviceAds.vue`, `WaDeviceCalendar.vue`.
- **Tests:** new `whatsappPromos.test.ts` (28), `whatsappAdsStageBView.test.ts`; changed `whatsappDevices.test.ts`, `whatsappDevicesView.test.ts`, `today.test.ts` (new required fields `next2` / `adCard`), `whatsappQueue.test.ts` and `reportsWhatsAppView.test.ts` (commit 1).

## Migrations (both additive, no DROP / DELETE / UPDATE)
1. `20261210091034_whatsapp_ad_links` — CREATE TABLE `WhatsAppAdLink` (campaignId, listKey, code unique, createdAt; PK campaignId + listKey; FK Campaign cascade) and `WhatsAppAdClick` (campaignId, listKey, day DATE, clicks; PK campaignId + listKey + day; index campaignId + day). `listKey` = `device:<id>` or `premium` (no FK on the device).
2. `20261210091929_whatsapp_promo_again` — ADD COLUMN `WhatsAppRepostRequest.campaignId` (+ index + FK Campaign cascade); CREATE TABLE `WhatsAppPremiumTarget` (id, requestId unique FK cascade, status, actedByUserId FK SetNull, actedAt).
- The Stage A tables `WhatsAppAd`, `WhatsAppAdDevice`, `WhatsAppAdPost` and the `WHATSAPP_AD_*` audit enum values stay and are **unused** (test 31 asserts the migrations never touch them). A later clean-up can drop them once the owner is happy.
- The new tables are **not in the R2 backup** (like the other WhatsApp post tables). A restore loses link codes (they would be recreated lazily with new codes — old chat links would then 404) and click counts.

## Flags / env
No new flag. `/go/` is live on deploy with `WHATSAPP_DEVICES_ENABLED`; the Premium ad card / tick sit behind `WHATSAPP_PREMIUM_ENABLED`; `SOCIAL_PICTURE_ENABLED` still gates the picture in Schedule again. `/go` links are built on `APP_BASE_URL` (falls back to `https://push.taxscan.in`). The `/go` rate limit is the constant `GO_RATE_LIMIT_PER_MIN` = 120 per minute per client IP (tests pass `go.perMin`); it is not an env variable.

## Switch-on notes
- Deploy is the switch-on (devices flag is already ON in prod). Existing ad rows from Stage A are not shown any more; ads now come only from Compose pushes made **after** deploy (course / product / page pushes of the last 48 h also show as Ad rows immediately if they were pushed within the window).
- `/go/<code>` is the one new **unauthenticated** door. Worth a look from the planner: the rate limit is per client IP, no body, no cookies; it stores only push / list / day / clicks.
- Quiet-hours: a Compose push scheduled via the dialog's "Everywhere" can land 23:00–07:00 IST because a scheduled Compose push is not re-checked for quiet hours when the sweeper sends it (existing behaviour, `send.ts`). The dialog shows a non-blocking warning for "Everywhere" only. **Decision for the planner / owner:** should the server defer it?
- Compose has always sent a scheduled time that is already in the past immediately, without a confirm (existing; Schedule again never puts a past time in the field).

## Test results (verbatim)
- Full suite on the whole branch (after commit 2's code, before the last guide wording edit):
  ```
  Test Suites: 142 passed, 142 total
  Tests:       3624 passed, 3624 total
  Snapshots:   0 total
  ```
  (An earlier full run had one failing suite, `today.test.ts`, which no longer compiled because my own commit 1 made `QueueResult.next2` and `PremiumResult.adCard` required; fixed — `next2` in commit 1, `adCard` in commit 2 — and the suite then passed in the run above.)
- `npx tsc -p tsconfig.json --noEmit`: clean. `npm run lint`: clean. `cd admin && npx vue-tsc --noEmit`: clean. `npx vite build`: built (only the chunk-size advisory).
- `whatsappPromos.test.ts`: `Tests: 28 passed, 28 total`. Area run (whatsappPremium, whatsappQueue, socialComposeSkip, whatsappAllPushes, whatsappNudge, socialPageStatus, campaignChannels, whatsappDevices): 8 suites / 161 tests passed. View tests (whatsappAdsStageBView, whatsappDevicesView, reportsWhatsAppView): 3 suites / 132 tests passed.

### Commit 1 on its own
Checked in a throw-away checkout of `c6e07d3` (removed since): the type-check of every test file passes (`tsc` with a wide `rootDir`, no errors other than the expected rootDir noise), and `today.test.ts` + `whatsappQueue.test.ts` = 2 suites / 29 tests passed; earlier the same checkout passed `whatsappQueue` + `reportsWhatsAppView` + `whatsappDevicesView` = 3 suites / 96 tests. (Commit 1 was amended once, before any push: `05f3c3d` → `c6e07d3`, for the `today.test.ts` fix.)

## Acceptance tests
Numbering follows the brief. The ad design of the first brief (tests 14, 15, 17–21 and the ad half of 23) was **replaced by FU4**; each is covered by its FU4 successor below.
- **14 / 18 / 19** (`/go/` redirect, flag off / bad code, click row shape): **PASS**, as test 29 (`whatsappPromos`: "redirects 302 … counts one click per request … crawlers and HEAD are not counted"; "privacy and limits: unknown / malformed code 404; flag off 404; the stored columns are only push, list, (code), day, clicks; 429 past the per-minute limit").
- **15 / 21** (report totals match rows, CSV columns, share card, non-senior 403): **PASS**, as test 30; CSV header is exactly `date,device,posts,clicks` (checked in the file the browser downloaded too).
- **17** (ad text carries `/go/<code>`, stable per ad + device): **PASS**, as test 29 ("a stable code per (push, list); different lists, different codes; the text on the list carries it").
- **20** (calendar: paused / out-of-date ad absent): **NOT APPLICABLE** — the calendar and the Ads tab were removed by FU4 (test 31 asserts the 404s).
- **22** (tsc, lint, area tests, full suite): **PASS** (see above).
- **23** (device "Copy next 2" copies 2 posts; Mark both; ad card separate with `/go/`; Ad due now): **PASS** — the articles half is unchanged (`whatsappDevices`, 20 tests), the ad half is test 28. Screenshots `device-post-ad-after-*`, `device-post-ad-due-*`.
- **24** (Channel next2: first two To do in push order, skips compose-skipped, one left → 1, Mark both): **PASS** (`whatsappQueue.test.ts`, +46 lines) and screenshots `channel-next2-*`.
- **FU1 colours:** **PASS** (`reportsWhatsAppView.test.ts`: Blue → `#2563eb`, White → white + outline, ABD never blue / white when they are present, Channel ≠ Blue) and `reports-whatsapp-colours-*`.
- **25** (Compose tick list: Premium + every active device, default ticked, unticks → `socialSkip`): **PASS** (`whatsappPromos` 25, 2 tests) + browser: a real Compose send with White unticked stored `socialSkip {whatsapp_device:white}`.
- **26** (promo unticked for Blue listed on ABD as Ad, absent on Blue; an article is never on an ad card): **PASS** (test 26, 2 tests) + browser (Blue's list has no product row, no link row for it).
- **27** (Premium shows a pushed promo as Ad; Copy next 2 articles only): **PASS** (test 27, 2 tests) + browser.
- **28** (ad card moves on; "Ad due now"; red mark counts ad marks): **PASS** (test 28, 2 tests; "13. red mark …") + browser (due → Mark ad posted → next → Undo → "No new ad from Compose …").
- **29** (`/go/` per (push, list): stable code, per-day count, redirect with the list UTMs, privacy): **PASS** (test 29, 4 tests) + curl against the real backend: three codes answered 302 with `utm_campaign=whatsapp-abd|whatsapp-blue`, `utm_content=<slug>`; a crawler UA and HEAD answered 302 but were not counted; an unknown code 404.
- **30** (Ad report per promo push; CSV; 403 for non-seniors): **PASS** (test 30, 4 tests) + browser (98 clicks / 7 posts / 14 per post; CSV 16 day × list rows + `Total,All devices,7,98`; share image exported in headless Chromium, 1080 × 1197 PNG).
- **31** (Ads tab + ad endpoints gone; no DROP; Stage A tables untouched): **PASS** (test 31, 3 tests).
- **32** (full suite): **PASS** — 142 suites / 3,624 tests.
- **33** (Everywhere pre-fills incl. ticks / picture, sets the time, sends nothing until Schedule; a second Schedule with the same text is a NEW send): **PASS** — compose-copy tests (test 33, 2 tests) + browser: product came back with Blue unticked, page push with Premium unticked, course with its picture, Breaking and Force off, "Schedule for" set; Schedule created a new SCHEDULED campaign; two Schedules gave two campaigns (14 → 15 → 16); picture and `socialSkip` carried onto the new rows.
- **34** (WhatsApp lists only creates no Campaign / push; appears on the chosen lists' ad cards only from its time; marking on ABD leaves Blue open; non-senior 403): **PASS** (test 34, 5 tests; test 35, 1 test; test 36, 1 test) + browser: campaigns 13 before and 13 after; 3 device targets + 1 Premium target + the note; ABD / Blue / Premium show "AGAIN … asked by …"; marking ABD leaves Blue and Premium open; a plain publisher does not see "WhatsApp lists only"; a non-senior gets 403 from the endpoint.
- **35** (buttons absent on pacer / RSS pushes; screenshots desktop + 360 px): **PASS** — browser: the link is on every manual row (including the one SCHEDULED row) and on **no** pacer-made row; screenshots `schedule-again-dialog-*`, `compose-prefilled-*` (desktop and 360 px).

## Agents run
- **`ui-developer`** (one at a time, resumed with `SendMessage` across the stretch): phase 1 = FU1/FU3 UI, then phase 1 = FU4/FU5 UI (code only), then phase 2 = a real-Chromium (Playwright) walk of every screen at 1280 / 360 px (and 320 px on Post, Ad report, Plan, Premium and the dialog) against a throw-away clone DB, `SEND_MODE=dry`. It fixed three small UI bugs it found (a stale "Undone." line on the ad card, a refused 403 request from the dialog for a non-senior that put a red line in the console, chart captions that sat on the bars). Its clone DB is dropped and nothing of its is running.
- No other agents. The two-in-parallel / half-the-Mac rule held (jest under `nice -n 10`, one browser, one backend).

## Deviations from the brief
1. **Red mark formula** (a Stage A deviation kept): one ad of grace — `gap = max(0, articlesPosted − (adsPosted + 1) × articlesPerAd)` — so the red mark does not light the moment the ad is due; "Ad due now" is the earlier signal.
2. **Compose tick label** is "WhatsApp · <device name>" (the brief said "label = device name"; changed on the planner's instruction 10 Dec).
3. **New table `WhatsAppPremiumTarget`** for Premium's part of a repeat (instead of making `WhatsAppRepostTarget.deviceId` nullable, which would be a `DROP NOT NULL` on an existing table). Additive.
4. **List discriminator** = a string `listKey` (`device:<id>` | `premium`) on the link / click tables, with the campaign as FK; no FK to the device so a switched-off device keeps its history.
5. **No 10-minute undo limit** on ad marks (the ad card's Undo is the same TODO call, any time) — the normal row marks never had one either.
6. **WhatsApp lists only is promo-only.** An article push gets 400 `not_a_promo`; the dialog disables the choice with "Only courses, products and pages can be repeated on the WhatsApp lists." (articles already have "Ask to post again").
7. **No "Schedule again" on the Send queue.** The brief says "Campaigns (sent) and Send queue (scheduled)"; `GET /api/queue` returns only DRAFT feed captures (never anything from Compose), so a scheduled Compose push is listed on Campaigns, where the link also shows on still-scheduled rows. The guide says so. If you want it on the Queue, the Queue would first have to list scheduled Compose pushes.
8. **Channel colour fallback:** when a device is named Teal or Green and sits next to Channel's `#25a18e`, Channel steps aside to lime `#84cc16` / cyan `#22d3ee` / fuchsia `#c026d3` so the two stay distinguishable (brief: "check the two are told apart").
9. **"The last ad"** for "Copy the last ad again" = the ad this list marked **most recently** (a repeat included), not the one pushed last (found by the UI agent; fixed in commit 2, test 36).
10. **`today.test.ts`** is touched (new required fields), although it is not an ad file: `QueueResult.next2` and `PremiumResult.adCard` are required in the contract now.

## Worth remembering
- **Colour distances** (OKLab, from the UI agent): Channel `#25a18e` vs a device named **Teal = 4.0** (too close → fallback above), vs Green 9.5; Premium navy vs a device named **Black = 6.5** (weak); red/orange 8.7, red/pink 10.1, green/teal 10.8, grey/teal 11.3 are close too. If an owner names devices after near colours, the legend text and the table swatches still tell them apart; the chart alone may not.
- A cell with a `socialSkip` for a device only hides the push from that device's list and gives it no `/go/` link row; the Premium untick does the same for Premium.
- `/go/` links are per (push, list): a repeat reuses the original's code, so its clicks add to the same row (the Ad report counts a repeat's marks as posts of the same push).
- Device names are unique (409 `name_taken`), so each "WhatsApp · <name>" tick is unambiguous.
- Premium's "ad after 2 articles" rhythm is a constant (`PREMIUM_ARTICLES_PER_AD`); per-device `articlesPerAd` (1–4) still applies to devices.
- Fields on phones: the Plan "Cancel request" confirm has 40 px buttons and Compose's fields / Schedule button are 36–40 px on phones. Those are existing shared components, left alone (the new screens are ≥ 44 px).
- The `Share image` (Web Share) button only shows on touch browsers that can share files; headless Chromium cannot.

## Not verified
- Web Share on a real phone ("Share ad", "Share image"), a real iPhone / Safari clipboard, a real Android Chrome, 320 px beyond the five screens named above, and a real WhatsApp preview of a `/go/` link. The html-to-image export was verified (1080 × 1197 PNG) in headless Chromium only.

## Clean-up (for the planner; run from the main checkout)
```
git worktree remove ../taxscan-push-worktrees/whatsapp-ads-stage-b
dropdb taxscan_push_build_whatsapp-ads-stage-b
dropdb taxscan_push_build_whatsapp-ads-stage-b_shadow
git branch -D build/whatsapp-ads-stage-b      # after the merge
```
Older builds' worktrees and DBs are still there for you to clean once merged: `rename-taxscan-reach`, `whatsapp-devices`, `whatsapp-reads-by-device` (each: `git worktree remove ../taxscan-push-worktrees/<name>`, `dropdb taxscan_push_build_<name>`, `dropdb taxscan_push_build_<name>_shadow`, `git branch -D build/<name>`).
