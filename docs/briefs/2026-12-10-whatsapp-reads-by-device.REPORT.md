# REPORT: whatsapp-reads-by-device — Reports → WhatsApp

- **Branch:** `build/whatsapp-reads-by-device` (base `origin/develop` a9d5b94).
- **Code commit:** `4e4c9ef`. Screenshots ride in this report commit.
- **Not built (out of scope, as instructed):** ad clicks / Stage B, per-group reads, GA4, any change to door V, the WhatsApp Devices screen.

## What was built
- **Parser** (`cmsViews/client.ts`): `ViewRow.whatsappViews: Record<string, number> | null`. `whatsapp_views` null or absent → `null` (not counted); `{}` → `{}` (a counted zero); an object of keys matching `^whatsapp-[a-z0-9-]{1,40}$` or exactly `other` with non-negative ints ≤ 2,147,483,647, at most 50 keys, stored as received. Anything else (non-object, array, bad key, negative, fraction, string/null count, >50 keys) → FATAL `cms views: bad whatsapp_views…`, naming the field, never a key or value. One bad row fails the whole page and the run writes nothing (the existing all-or-nothing rule).
- **Storage / upsert** (`cmsViews/sync.ts`): the map is inserted as `jsonb` and **rewritten on conflict** (`"whatsappViews" = EXCLUDED."whatsappViews"`) next to `pushViews` / `digestViews`. It is always rewritten, whatever the row's `updated_at`, so the history backfill fixes existing rows. An older CMS that omits the field overwrites a stored map with null (same "as received" rule as `pushViews`).
- **Report** (`src/services/reportsWhatsApp.ts`, contract in `reportsWhatsAppTypes.ts`, route `GET /api/reports/whatsapp` in `src/routes/api.ts` next to `/reports/audience`, `requireBearerOrUser()`):
  - `?from&to` (both or neither; neither = last 30 IST days; validated by the same `customSurfacesWindow` as Surfaces/Audience: format, real date, from ≤ to, not in the future, **≤ 400 days**; a `to` after today is clamped to today) and `?group=day|week|month` (default day; else 400 `bad_group`). 400 bodies are `{error:'bad_range'|'bad_group', message}`.
  - IST days = the row's `date`. Buckets: day, Monday-start week, calendar month, **clipped to the range**, each with `days`, `counted`, `partial`.
  - Per key (only keys with views in the range): `total`, `previous` / `change` against the **equally long span before** (`compare` states it; null when none of its days is counted), `shareOfAll` (of every article view on the counted days), `shareOfWhatsApp`, per-bucket `cells` (**null = bucket has no counted day, never 0**; a counted bucket with none = 0), and `top` (10 articles).
  - Totals: all WhatsApp views, `allViews` (the denominator: views on counted days only), previous, change, changePct; `countedFrom` / `countedThrough` (first/last counted day anywhere in our data).
  - Labels: `whatsapp-channel` → "WhatsApp Channel", `whatsapp-premium` → "WhatsApp Premium Group", `whatsapp-<slug>` → the `WhatsAppDevice.name` when a device has that slug (any, incl. switched off), else the raw slug, `other` → "Other / mistyped tags". A fixed group always wins over a device with the same slug.
  - Top 10 per key: SQL `ROW_NUMBER()`, one row per article id (newest address shown), headline = our `Campaign.title` matched by taxscan.in path (query/fragment/trailing slash ignored) **or by the old numeric id** (`-<id>` at the end of the path; a story re-slugged by the CMS), else the slug read as words (`titleFromPath`); `fromCampaign` says which.
  - Cache 60 s (`REPORTS_CACHE_TTL_MS`, 0 under test), keyed by portal + IST day + range + group. **Postgres only**: the module imports no CMS client (a test pins it).
  - `READS_SOURCE` ≠ `cms` → 200 `{ready:false, reason:'source', message:'WhatsApp reads come from the CMS feed.'}` (a bad range is still a 400 first); no counted day anywhere → `{ready:false, reason:'no_data'}`.
- **Admin** (ui-developer): Reports → **WhatsApp** tab after Audience. Range presets (7 / 30 / 90 days, Custom…) + By day / By week / By month; headline total + change vs the previous equal range (text names its dates; grey and "not like-for-like" when the previous span is only partly counted); the counted-from note; stacked chart (fixed colour per tag, hatched "not counted" gap, partly-counted bars hatched, keyboard/touch tooltip); **By tag** table (Views, Change, Of WhatsApp, Of all views) and **Views by day** grid (tag × bucket, Total column, All WhatsApp row, sticky labels); expandable top 10 per tag (headline links out, "Pushed by us" chip); summary share card (headline, change, top 5, house `ShareCard` style). Not-ready shows the server's message as one plain line. A range with no counted day shows "—", never 0 (the server sends `totals.whatsapp: 0` there; the client has its own `counted === 0` rule).
- **Guide**: v2.50 — "The WhatsApp tab — which WhatsApp link brought the readers" in §8 (after Audience), Reports table row and TOC line, cover note.

## Files changed
- `prisma/schema.prisma`, `prisma/migrations/20261210075559_cms_whatsapp_views/migration.sql` — the one column.
- `src/services/cmsViews/client.ts`, `src/services/cmsViews/sync.ts` — parser + upsert.
- `src/services/reportsWhatsApp.ts` (new), `src/services/reportsWhatsAppTypes.ts` (new, import-free API contract — a deviation: the brief names only `reportsWhatsApp.ts`; the admin build type-checks anything it imports, so the types sit in an import-free file the SPA can `import type`), `src/routes/api.ts` (route).
- `admin/src/components/ReportsWhatsApp.vue`, `WaReadsChart.vue`, `admin/src/composables/whatsappReadsView.ts` (new), `admin/src/views/Reports.vue` (tab; the tab bar now fits 7 tabs: 7 columns to 720 px, 4+3 below 640 px).
- `docs/Taxscan-Push-Admin-Guide.html` — v2.50.
- Tests: `reportsWhatsApp.test.ts` (new, 24), `reportsWhatsAppView.test.ts` (new, 36, the admin helper), `cmsViewsSync.test.ts` (+4: parser and upsert), `fixtures/cms-views-a8/rows.ts` (optional `whatsapp_views` on the row type).

## Migration
`20261210075559_cms_whatsapp_views` — `ALTER TABLE "CmsArticleView" ADD COLUMN "whatsappViews" JSONB;` **Additive: one nullable column, no default, no backfill.** A test asserts the SQL is exactly that statement.

## Flags / env
None added. Storage is inert until data arrives; the tab depends on the existing `READS_SOURCE=cms` (live). Backup: **`CmsArticleView` is not in the R2 backup** (a re-fetchable mirror of the CMS, per `backup.ts`) and still isn't; nothing changed there.

## After deploy: the one ADMIN call (history)
The routine sync only re-reads today − 2 … today, so history must be re-fetched once. As an ADMIN session, or with the bearer, against production:
```
POST /api/admin/cms-views/backfill      {"from":"2026-10-15"}
```
(202 + a run id; poll `GET /api/admin/cms-views/backfill/<id>` until `state:"done"`; chunks of ≤ 30 days; idempotent, a failed chunk can be re-run; it holds the sync lock, so the cron is skipped meanwhile). The upsert rewrites `whatsappViews` on every existing row it returns, even when the CMS's `updated_at` has not moved (test: "the upsert … rewrites it on conflict"). `BACKFILL_MIN_FROM` is 2026-09-28, so 2026-10-15 is accepted. Until it runs, days before today − 2 show as "not counted" — correct, not zero.

## Test results (verbatim)
- tsc: `npx tsc -p tsconfig.json --noEmit` — no output (exit 0)
- lint: `eslint "src/**/*.ts"` — no findings
- admin build (`vue-tsc` inside): `✓ built in 3.13s`
- new: `reportsWhatsApp.test.ts` + area (`cmsViewsSync`, `cmsViewsBackfill`, `readsCms`) — `Test Suites: 4 passed, 4 total` / `Tests: 85 passed, 85 total`; `reportsWhatsAppView.test.ts` (ui-developer) — `Tests: 36 passed, 36 total`
- **Full suite (schema/migration touched, brief says "Full suite: yes"):** `Test Suites: 140 passed, 140 total` / `Tests: 3540 passed, 3540 total`

## Acceptance tests
1. **PASS** parser: valid map, `{}`, null and absent stored as read (`{}` stays `{}`, null/absent → null); bad key (no prefix, upper case, empty or 41-char slug, space, `__proto__`), negative, fraction, string/null/over-int count, array/string/number, 51 keys → FATAL `bad whatsapp_views`, and the message holds no key or value; 50 keys accepted; one bad row fails the page and writes nothing.
2. **PASS** migration additive (one nullable column); the upsert stores the map, rewrites it on conflict (new numbers, an old day now counted, a counted day withdrawn to null) and touches nothing else.
3. **PASS** `/api/reports/whatsapp`: day / week (Monday, clipped) / month buckets; null rows excluded from totals and from the "all views" denominator, bucket cells null where no day is counted, `countedFrom` / `countedThrough`; device slug → device name (a device `Blue` created in the test; its slug is `blue-<run>` instead of plain `blue`, so it cannot collide with another suite's device); > 400 days → 400, one end only / reversed / impossible / future start → 400, bad group → 400; PUBLISHER 200, bearer 200, unauthenticated 401; `READS_SOURCE=ga` → ready:false; no data → `no_data`.
4. **PASS** top 10 per key ordered by views, capped at 10, limited to the range, one row per article across an address change, headline from Campaign (by path and by old id) else the slug as words.
5. **PASS** UI renders at desktop and 360 px with seeded data; also checked at 800 and 320 (no page overflow, no console errors). Screenshots in `docs/briefs/2026-12-10-whatsapp-reads-by-device.shots/`: `whatsapp-desktop`, `whatsapp-360`, `whatsapp-bytag-360`, `whatsapp-table-360`, `whatsapp-top10-360`, `whatsapp-notready-360`, `whatsapp-share-card`. The agent exported the share card as a real 1080 px PNG with Playwright.
6. **PASS** tsc, lint, new + area tests, full suite.

## Agents run
- `ui-developer` (one at a time): the whole tab, chart, tables, share card, view-helper unit tests, a real-browser walk (Playwright/Chromium at 1280/800/360/320) against a throw-away clone DB seeded with 868 rows; it found and fixed its own layout bugs. The clone DB (`taxscan_push_ui_whatsapp`) is dropped.

## Deviations from the brief
- `reportsWhatsAppTypes.ts` added (see Files).
- The brief's one "table key × bucket with totals" is two tables: **By tag** (totals, shares, change) and **Views by day** (tag × bucket, Total). A 30-column grid cannot be a card on a phone and cannot carry the shares.
- `shareOfAll` is of every article view on the **counted** days (the number the CMS counted against); `shareOfWhatsApp` is added beside it (one extra number per tag; the owner's "share of all views" is `shareOfAll`).
- The tab is always on the Reports tab row; "shows only when `READS_SOURCE=cms`" is implemented as the API answering `ready:false` + the plain line otherwise (the SPA has no existing feature flag for the source).

## Worth remembering
- **Null vs zero in the contract:** with no counted day in the range the server sends `totals.whatsapp: 0` and `keys: []`; the SPA shows "—" there. Making `totals.whatsapp` null for that case would be cleaner (suggestion, not done).
- **Colour-named devices:** the real devices are ABD / Blue / White, and the palette is by slug hash (a device keeps its colour across ranges), so "Blue" may not be blue and the Channel is sky blue. Only 4 device colours; more than 4 device-type tags fold into grey on the chart only (they keep their table rows).
- Only keys with views in the range get a row. A device with no views does not appear (suggestion: list every active device with 0, so a silent phone is visible).
- Real device checks not done: the iOS Safari share sheet and real touch scrolling for the chart.
- `Campaign` is scanned with a regex per request (one query, top rows only, behind the 60 s cache); fine at today's size, an index on the path would be the fix if the table grows large.
- The 3 Dec "not recomputed" case is real: a counted day and an uncounted day can sit in the same week; that bucket shows as partial and its cell is the sum of the counted days only.

## Clean-up
```sh
git worktree remove ../taxscan-push-worktrees/whatsapp-reads-by-device
dropdb taxscan_push_build_whatsapp-reads-by-device; dropdb taxscan_push_build_whatsapp-reads-by-device_shadow
git branch -D build/whatsapp-reads-by-device; git push origin --delete build/whatsapp-reads-by-device
```
