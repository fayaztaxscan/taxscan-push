# Brief: Reads by WhatsApp device (store CMS `whatsapp_views`, show it in Reports)

- **Date / name:** 2026-12-10-whatsapp-reads-by-device  →  branch `build/whatsapp-reads-by-device`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). UI items go to the `ui-developer` agent.

## Goal
Our CMS-views mirror stores the CMS's new per-article, per-day `whatsapp_views` map, and **Reports** gets a **WhatsApp** tab:
views per WhatsApp tag (devices ABD/Blue/White…, Channel, Premium Group, other) by day / week / month, and the most-read
articles per tag.

## Why (owner, 10 Dec 2026)
> Owner wants to "read them by device": each staff phone posts into hundreds of WhatsApp groups, links are tagged
> `utm_campaign=whatsapp-<device>`. The CMS added the split to door V (v1.2, live 10 Dec 12:42 IST, backfilled 15 Oct → 10 Dec).
> Owner "ok" to this brief, built before WhatsApp Devices Stage B.

## The CMS contract (door V v1.2, additive; agreed with CMS planning 10 Dec)
Each view row gains `whatsapp_views`:
- an object `{ "<key>": <non-negative int>, … }`; keys match `^whatsapp-[a-z0-9-]{1,40}$` or are exactly `"other"`; keys sorted;
  a key appears only when > 0; `{}` = a counted day with no WhatsApp views;
- `null` = not counted (days before 2026-10-15, or a not-yet-recomputed old day) — **null is not zero**;
- counts views in visits whose LANDING utm_source = `taxscan-whatsapp`, keyed by landing utm_campaign; same audience rules as
  `views` (humans, no staff, published stories). Absent field (older CMS) = null.
- Totals seen at backfill (15 Oct → 10 Dec): whatsapp-premium 5,671 · whatsapp-channel 247 · whatsapp-blue 56 · other 1.

## Scope
**In:**
1. `src/services/cmsViews/client.ts` `parseViewRow`: parse `whatsapp_views` strictly (object of allowed keys → non-negative
   ints; null/absent → null; ≤ 50 keys; anything else → FATAL naming the field, never its value — same style as `push_views`).
2. Storage: additive migration — `CmsArticleView.whatsappViews Json?` (the map as received, null kept). Upsert writes it
   (`sync.ts`) and updates it on conflict like `pushViews`/`digestViews`.
3. Re-fetch history: the CMS backfill bumped `updated_at`, so the normal pull may re-fetch; regardless, document in the REPORT
   the one ADMIN call to run after deploy (`POST /api/admin/cms-views/backfill` from 2026-10-15) and make sure it rewrites
   `whatsappViews` on existing rows.
4. `GET /api/reports/whatsapp?from&to&group=day|week|month` (ADMIN + PUBLISHER, same auth as other reports; range ≤ 400 days,
   validated like the other custom ranges; IST days = the row's `date`): per key totals per bucket, overall totals per key,
   share of all views, top 10 articles per key (headline from our Campaign by `articleKey`/path, else the path), and
   `countedFrom` (first non-null day). Keys are shown with friendly labels: `whatsapp-channel` → "WhatsApp Channel",
   `whatsapp-premium` → "WhatsApp Premium Group", `whatsapp-<slug>` → the WhatsApp device's `name` when a device with that slug
   exists, else the raw slug; `other` → "Other / mistyped tags". Short-TTL cache like `/api/reports` (60 s).
5. Reports → new tab **WhatsApp** (after Audience): a stacked/series chart of views per key over time (house chart style, same
   palette rules as the other tabs), a table key × bucket with totals, and the top-10 per key (expandable). Shows "counted from
   15 Oct 2026" and the null rule in one line. The summary-card share image (house `ShareCard` style: headline total + change vs
   the previous equal range + top-5 keys) like the other tabs.
6. Guide: a short "Reports → WhatsApp" section; version bump.

**Out:**
- Anything about ad clicks (Stage B `/go/` links); per-group reads; GA4 data; changing door V.
- The WhatsApp Devices screen itself.

## Acceptance tests
1. Parser: valid map, `{}`, null, absent → stored correctly; bad key / negative / non-int / > 50 keys → FATAL with the field name only.
2. Migration additive (one nullable column); upsert updates `whatsappViews` on conflict.
3. `/api/reports/whatsapp`: buckets by IST day/week/month; null rows excluded from totals and reported via `countedFrom`;
   labels map device slugs to device names (create a device `blue` named "Blue" in the test); range > 400 days → 400; PUBLISHER ok,
   unauthenticated 401.
4. Top-10 per key ordered by views, headline resolved from Campaign when available.
5. UI: tab renders at desktop and 360 px with sample data; screenshots in `docs/briefs/2026-12-10-whatsapp-reads-by-device.shots/`.
6. tsc, lint, new + touched area tests, **full suite** (schema).

## Files
- `prisma/schema.prisma` + migration `2026121x…_cms_whatsapp_views`
- `src/services/cmsViews/client.ts`, `src/services/cmsViews/sync.ts`
- `src/services/reportsWhatsApp.ts` (new), route in the reports router
- `admin/src/views/Reports.vue` + `admin/src/components/ReportsWhatsApp.vue` (new, like `ReportsAudience.vue`)
- `docs/Taxscan-Push-Admin-Guide.html`; tests in `src/__tests__/`

## Constraints
- Flag: none for storage (additive, inert until data arrives); the tab shows only when `READS_SOURCE=cms` (live) — else a plain
  line "WhatsApp reads come from the CMS feed."
- Migrations: additive only. Full suite: yes.
- The request path reads Postgres only (never calls the CMS) — same invariant as GA/CMS reads.
- Not in the R2 backup unless `CmsArticleView` already is (keep whatever it is today; say which in the REPORT).

## Context the builder needs
- `ReportsAudience.vue` + `/api/reports/audience` are the newest example of a self-fetching Reports tab with custom ranges.
- `articleKey()` / `readsPath()` in `reports.ts` / `reads.ts` for path ↔ article.
- WhatsApp device slugs live in `WhatsAppDevice.slug` (PR #130).
