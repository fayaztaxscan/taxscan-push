# REPORT: whatsapp-devices — Stage A (+ Revision 1, Follow-up A1)

- **Branch:** `build/whatsapp-devices` (base `origin/develop` 52fd623; brief re-read at 9d35b7c for A1).
- **Code commit:** `3b72bee` — screenshots ride in this report commit.
- **Stage B (tracked `/go/` links, click counts, Ad report + CSV + share card, week calendar) is NOT built**, as instructed. The tables for it (`WhatsAppAdLink`, `WhatsAppAdClick`) are not created either.

## What was built
- **Devices** (ADMIN, "Devices" tab): add / rename / switch off + on, slug fixed at creation (`^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$`, unique; a `slug` key on PATCH is a 400), unique name, members (active ADMIN/PUBLISHER), per-user **Senior** tick (table `WhatsAppSenior`, not a column on User).
- **Per-device list** = every push of the last 48 h, built by calling the channel queue's own `getQueue()` for the IST days the window touches (same rows, all-pushes rule, courses/products/pages), minus pushes unticked for WhatsApp on Compose. Each post is `*headline*` + blank line + link tagged `taxscan-whatsapp / whatsapp / whatsapp-<slug> / <id|slug>` (`buildDevicePostText`, server only). Marks Posted / Skipped / Undo per device (`WhatsAppDevicePost`).
- **Who sees what** (every check on the server): manager = assigned devices only (403 on another device's list/marks); ADMIN + bearer = every active device; Senior (ADMIN or ticked) = Ads, Plan, repost requests; unassigned non-senior gets `devices: []` and the screen shows the plain line.
- **Ads + rhythm (R1/R2)**: ad = title, advertiser, text, https link (any host), optional picture (reuses `/api/social-picture` → `SocialImage` id), start/end, target devices or "all active", daily cap per device, IST time windows, status Draft/Scheduled/Paused/Ended. Live on a device = SCHEDULED + inside dates + inside a window + under today's cap + targets the device. Several live → least posted today on that device, then oldest last post, then id. Bundles: `articlesPerAd` 1 or 2 per device (default 1); the bundle = due reposts first, then newest To do, + blank line + the rotation's ad (text + link). A Taxscan-host ad link gets the device UTMs with `utm_content=ad-<last 8 chars of ad id>`; any other host is posted exactly as saved. No live ad → article-only bundle + "No ad scheduled for <device> now — tell a senior".
- **Mark bundle posted**: one transaction = article marks (+ repost targets) + one `WhatsAppAdPost`; Undo within 10 min (409 `too_late` after, nothing changes).
- **Red mark (R3)**: today (IST) posted articles (rows + reposts) > ad posts × articlesPerAd → "N articles posted without an ad" on the device list and the Plan strip. **Today's plan** note per device per IST day (today or tomorrow, ≤300, "copy to all").
- **Repost requests**: ADMIN/Senior only; article by headline search (any age, one per article, articles only) or pasted taxscan.in link (host + article-path + allowlist checked; headline = latest captured title, else typed); one/several/all devices, note ≤140, post-from quick picks (This evening 18:00 — null once passed; Tomorrow morning 08:00; Monday morning 08:00 = next Monday after today) or any IST date-time (not in the past — 2 min slack for a minute-resolution field — and ≤14 days ahead). Shows at the top of each device's list from that time until marked; each request is its own record; requester/ADMIN see per-device done/not yet; cancel removes only open targets (done ones stay).
- **Audit** (10 new `AuditAction` values, ids/counts only): `WHATSAPP_DEVICE_CREATED, _DEVICE_UPDATED, _DEVICE_MEMBERS_SET, _SENIOR_SET, _AD_CREATED, _AD_UPDATED, _AD_STATUS_CHANGED, _PLAN_SET, _REPOST_REQUESTED, _REPOST_CANCELLED`; Activity filter + one-line summaries added.
- **Follow-up A1**: `WA_UTM_MEDIUM` is now `'whatsapp'` (channel, premium, devices all use it; the separate `WA_DEVICE_UTM_MEDIUM` the planner message mentioned was never needed). `grep` found nothing else that reads `utm_medium=social` to recognise WhatsApp (reads/report code, CMS code). LinkedIn/Facebook/Telegram UTMs untouched. Guide's Premium box updated.

## Files changed
- `prisma/schema.prisma`, `prisma/migrations/20261210061022_whatsapp_devices/migration.sql` — below. (`prisma format` also re-aligned whitespace in the `User` relation block and one other model: whitespace only.)
- `src/services/whatsapp/deviceTypes.ts` — the API contract (types + route table in the header).
- `src/services/whatsapp/devices.ts` — devices, members, seniors, 48 h list, marks, bundles, plan, day stats, boot line.
- `src/services/whatsapp/deviceAds.ts` — ad validation, rotation, liveness, link tagging, ad CRUD/status.
- `src/services/whatsapp/reposts.ts` — quick picks, search, link resolution, create/list/cancel.
- `src/routes/whatsappDevices.ts` — routes (**mounted at `/api/whatsapp-devices`**, see Deviations); `src/app.ts` mount; `src/index.ts` boot line.
- `src/services/whatsapp/utm.ts` (+ `premium.ts` comment) — medium `whatsapp`, `withWhatsAppDeviceUtm`, `waDeviceCampaign`.
- `src/lib/env.ts` (`whatsapp.devicesEnabled`), `.env.example`, `src/routes/auth.ts` (`features.whatsappDevices`).
- `admin/src/views/WhatsAppDevices.vue` + `components/WaDevicePost|WaDeviceAds|WaDevicePlan|WaDeviceManage|WaRepostDialog.vue` + `composables/deviceView.ts|waBrowser.ts` (ui-developer); `router.ts`, `useAuth.ts`, `useNavSections.ts`, `Activity.vue`.
- `docs/Taxscan-Push-Admin-Guide.html` — **v2.49**: "WhatsApp Devices" + "ads, plans and reposts (seniors)" sections in §11, menu description, cover note, Premium UTM wording.
- Tests: new `whatsappDevices.test.ts` (27) and `whatsappDevicesView.test.ts`; updated `whatsappPostText`, `whatsappPremium`, `whatsappAllPushes`, `socialEveryLink` (+ its golden JSON, WhatsApp keys only), `whatsappQueue` (features object).

## Migration
`20261210061022_whatsapp_devices` — **additive only** (CREATE TYPE `WhatsAppAdStatus`; `ALTER TYPE "AuditAction" ADD VALUE` ×10; CREATE TABLE `WhatsAppDevice`, `WhatsAppDeviceMember`, `WhatsAppSenior`, `WhatsAppDevicePost`, `WhatsAppAd`, `WhatsAppAdDevice`, `WhatsAppAdPost`, `WhatsAppDevicePlan`, `WhatsAppRepostRequest`, `WhatsAppRepostTarget`; indexes + FKs). No DROP, no column or data change (a test asserts it). **None of these tables is in the R2 backup** (working lists, short-lived marks, like WhatsAppPost / WhatsAppGroupPost). A restore loses devices, members, ads and the Senior ticks, so an admin must re-create devices with the SAME slugs; note for the backup doc if planning wants it.

## Flags / env
- `WHATSAPP_DEVICES_ENABLED` — default **off**: every `/api/whatsapp-devices/*` path is 404 before auth, menu item hidden, boot line `[whatsapp] devices off` (`devices on` when set). Ad pictures need the existing `SOCIAL_PICTURE_ENABLED`.
- No other env. (`EMAIL_FROM_NAME` etc. unrelated.)

## Test results (verbatim)
- tsc: `npx tsc -p tsconfig.json --noEmit` — no output (exit 0)
- lint: `eslint "src/**/*.ts"` — no findings
- admin build (`vite build`, vue-tsc inside): `✓ built in 2.91s`
- new: `whatsappDevices.test.ts` — `Tests: 27 passed, 27 total`; `whatsappDevicesView.test.ts` + `audit.test.ts` (ui-developer) — `Tests: 47 passed, 47 total`
- area: whatsappQueue/Premium/AllPushes/Nudge/PostText, socialEveryLink, today, whatsappDevices — `Tests: 183 passed` + the one fix to whatsappQueue → `Tests: 12 passed`
- **Full suite (schema/migration + auth `/me` + env touched):** `Test Suites: 138 passed, 138 total` / `Tests: 3476 passed, 3476 total`

## Acceptance tests
1. **PASS** migration additive (test reads the SQL); tables as listed; none in the backup (said above).
2. **PASS** flag off → 404 on `/me /manage /ads /reposts /plan /:id/list` with and without the bearer, and POST; boot line `[whatsapp] devices off`.
3. **PASS** list = channel queue rows for 48 h (Compose-skipped, test-only, >48 h, other portal absent; course listed with kind), links `utm_campaign=whatsapp-<slug>` + right `utm_content`; ABD's Posted leaves Blue To do.
4. **PASS** ABD manager 403 on Blue's list and mark; sees only ABD in `/me`; ADMIN marks any; unassigned publisher `devices: []` (UI shows the plain line — screenshot `no-device-360.png`).
5. **PASS** slug format/unique/immutable; deactivated device: list 404, gone from `/me` and repost targets (400 `unknown_device`), history rows kept.
6. **Replaced by Revision 1 → covered by 11/12/16**; "Copy 2 + ad" became the article(+article)+ad bundle (R1). **PASS** text = posts + blank line + ad text + link; Taxscan-host ad link device-tagged with `ad-<short id>`, other host as saved; no live ad → warning + article-only.
7. **PASS** non-senior 403; past and >14 d refused; quick picks (Saturday → Mon 08:00 IST = `2026-12-07T02:30Z`; after 18:00 evening null; Sunday → Monday tomorrow; on a Monday → the next Monday); absent before the time, at the top with requester + note after; marking on ABD leaves Blue open; second request = second row; cancel removes only undone targets, requester/ADMIN only.
8. **PASS** non-taxscan host / course / section page / home / non-link refused (`not_an_article`); unknown article → `headline_required`; known one takes the captured title (www and non-www match).
9. **PASS** phones: Post (list, Copy/Share, bundle), repost dialog usable at 360 px (and 320/375 spot-checked); no horizontal overflow, fields ≥16 px, tap targets ≥44 px. Screenshots `docs/briefs/2026-12-10-whatsapp-devices.shots/`: `post-desktop, post-360, bundle-360, repost-dialog-360, ads-desktop, ads-form-360, plan-desktop, devices-desktop, no-device-360, menu-social-360`.
10. **PASS** tsc, lint, new + area tests, full suite.
11. **PASS** articlesPerAd 1 → 1 article + ad, 2 → 2 + ad; marking writes the article marks + exactly one `WhatsAppAdPost`; undo ≤10 min restores both, >10 min 409 and nothing changes; foreign/unknown ad and a stale list are refused.
12. **PASS** two live ads alternate; a capped ad drops out at its cap; a windowed ad appears only inside its IST window (`[from,to)`); an ad not targeting Blue never shows on Blue; no live ad → article-only + warning. Pure rotation tested separately.
13. **PASS** red mark gap and message, clears when ads catch up; same numbers on the Plan overview.
14. **N/A — Stage B** (`/go/`). 15. **N/A — Stage B** report/CSV/card; the Ads/Plan/Devices endpoints return 403 to non-seniors/non-admins (**PASS**, tested).
16. **PASS** refuses `http://`, `user:pass@`, >2,000 chars, start ≥ end, unknown device, no devices, window from ≥ to, cap 0; accepts any https host.
17. **PASS** channel, premium and device post texts all carry `utm_source=taxscan-whatsapp&utm_medium=whatsapp`.

## Public routes (for the authz sweep)
**No new public route.** Everything under `/api/whatsapp-devices` needs a staff login (ADMIN/PUBLISHER) or the bearer; the flag-off 404 comes before auth. (`/go/` is Stage B.) Existing public `/social-images/:file` serves the ad picture, as for Compose.

## Agents run
- `ui-developer` (one at a time): whole admin screen, Activity entries, view-helper unit tests, real-browser walk of every tab/flow at 1280 and 360 px with seeded data (clone DB `taxscan_push_ui_wad`, dropped), screenshots. Found + fixed two UI bugs (a numeric daily-cap field crashed Save draft; a 320 px sideways scroll).

## Deviations from the brief
- **Mounted at `/api/whatsapp-devices`**, not under `/api/whatsapp/devices…`: the existing `/api/whatsapp` router gates every non-premium path on the queue flag, which would have 404'd devices whenever `WHATSAPP_QUEUE_ENABLED` is off. Own router, own flag.
- Brief's "Copy 2 + ad / Copy next 2" → Revision 1's bundle (R1); there is no separate "Copy next 2" on devices.
- Ads are created as DRAFT; scheduling is a second call (`POST /ads/:id/status`), which the screen's "Save and schedule" does.
- Ad `allDevices` is stored as a flag (new devices are included automatically), not as join rows.
- Audit metadata for device/members/senior carries ids and counts only, no names/emails (the screen shows "a WhatsApp device"; the Who column names the actor). Optional polish: add the device `name` to `WHATSAPP_DEVICE_UPDATED` / `_MEMBERS_SET`.

## Worth remembering
- The 48 h list calls `getQueue()` for up to three IST days and filters to `pushedAt` in the window: same rows as the Channel list by construction; a campaign's URL is fetched separately because queue rows carry the channel-tagged text, not the URL.
- A repost's `articleKey` is not used for matching (a new-shape key is the raw URL, www vs non-www differ), so pasted links are matched to captured titles by path.
- Not tested on real hardware: real Web Share with a picture on a phone, iOS Safari; the owner should try Share once. Switch-on / ad-picture replace / Reactivate buttons were not pressed in the browser (covered by API tests except the picture).
- The login limiter (5/min) trips test harnesses that log in many users in one minute.

## Switch-on notes (planning / owner, after deploy)
1. Deploy; boot shows `[whatsapp] devices off`. 2. Set `WHATSAPP_DEVICES_ENABLED=true` (`SOCIAL_PICTURE_ENABLED` is already on). 3. As an admin: Devices tab → add ABD (`abd`), Blue (`blue`), White (`white`), assign the people, tick Senior for the chiefs. 4. Create the first ad (Ads tab), Schedule it, write today's plan. 5. Every WhatsApp link (channel + premium + devices) is `utm_medium=whatsapp` from the deploy, not from the flag. 6. Tell the CMS owner the device campaigns are `whatsapp-abd|blue|white`, source `taxscan-whatsapp`, medium `whatsapp`.

## Clean-up
```sh
git worktree remove ../taxscan-push-worktrees/whatsapp-devices
dropdb taxscan_push_build_whatsapp-devices; dropdb taxscan_push_build_whatsapp-devices_shadow
git branch -D build/whatsapp-devices; git push origin --delete build/whatsapp-devices
```
