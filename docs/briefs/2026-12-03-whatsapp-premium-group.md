# Brief: WhatsApp "Premium group" list (replaces the taxscan-automation sheet)

- **Date / name:** 2026-12-03-whatsapp-premium-group  →  branch `build/whatsapp-premium-group`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). UI part goes to the `ui-developer` agent.

## Goal
A new screen **Social → WhatsApp → Premium group** lists every taxscan.in article captured in the last 48 hours,
newest first. Each article has a ready post (bold headline plus a tracked link) with Copy, a **Copy next 2** button for
the two newest To do articles, and Posted / Skip marks shared by the whole team. The team uses it to post a pair of
stories into the paid readers' WhatsApp groups every 15–20 minutes. It replaces the Google Sheet that the
taxscan-automation GitHub job filled (broken since ~2–3 Dec: taxscan.in/feed answers 403 to GitHub's servers).

## Why (owner's words)
> 3 Dec 2026: "We have been using [taxscan-automation taxscan-sync.yml] to generate UTM links for posting articles to
> premium whatsapp group … Now for some reason it is also not working … Can we migrate this here." "15 to 20 minutes is
> the gap. They share a pair of stories in the premium groups during these period." Then "go with recommendation":
> (1) every published article, not only pushed ones; (2) new UTM `taxscan-whatsapp / social / whatsapp-premium /
> <article id>`; (3) posters get Publisher logins; (4) the GitHub job is retired after go-live (not in this build).

## Scope
**In:**
1. **Article list (server).** Source = `Campaign` rows, `portal` = the RSS portal (`env.rss.portal`), whose `url` is a
   taxscan.in article (`articleContentOf(c) !== null`, `src/services/whatsapp/postText.ts`), with `createdAt` (capture
   time) within the last 48 h. **Any status**: DRAFT, REVIEW, SCHEDULED, SENT and EXPIRED all count, because the list is
   "every published article", not "every push". Group by `articleKey()` (`src/services/reports.ts`): one row per
   article, at its EARLIEST capture, headline from that row. Exclude test/academy/shop (the URL rule already does).
   Newest first.
   - Also exclude an article EXPIRED as a dead link, if the pacer records that reason anywhere readable. If it doesn't,
     leave it in and say so in the REPORT (don't add a column for this).
2. **Post text (server, never assembled in the client):** `*<cleanHeadline(title)>*` + blank line + link. Link =
   article URL via `withSocialUtm` with source `taxscan-whatsapp`, medium `social`, campaign **`whatsapp-premium`**,
   content = `articleContentOf()` (id, else slug). Put the constant beside `WA_UTM_CAMPAIGN` in
   `src/services/whatsapp/utm.ts` (e.g. `WA_PREMIUM_UTM_CAMPAIGN`). No short line (matches the old sheet: title + link).
   "Copy next 2" text = the two posts joined by one blank line.
3. **Marks.** New table `WhatsAppGroupPost` (additive migration): `id`, `articleKey` (unique), `campaignId`, `status`
   (reuse enum `WhatsAppPostStatus` POSTED|SKIPPED), `actedByUserId`, `actedAt`, `createdAt`. A row exists only once
   someone marks; no row = To do. Undo = delete the row (as the channel queue does). Not in the backup (like
   `WhatsAppPost`); say so in `docs/BACKUPS.md`'s "not backed up" list if it has one.
4. **API** (in `src/routes/whatsapp.ts`, same STAFF gate = ADMIN + PUBLISHER, cookie or bearer as the queue):
   - `GET /api/whatsapp/premium` → `{ rows: [{articleKey, campaignId, capturedAt, capturedTime (HH:MM IST), headline,
     category|null, status TODO|POSTED|SKIPPED, actedBy {id,email}|null, actedAt|null, text}], next2: {keys:[…],
     text}|null, counts {todo, posted, skipped, all} }`.
   - `POST /api/whatsapp/premium/:articleKey` `{status: POSTED|SKIPPED|TODO}` → 404 if the key is not in the current
     48 h list. Two people pressing at once: last write wins, no error.
   - Behind its own flag **`WHATSAPP_PREMIUM_ENABLED`** (default off) → 404 when off, as the queue does. Exposed to the
     admin via `/api/auth/me` features like `whatsappQueue` (e.g. `whatsappPremium`).
5. **Screen (ui-developer).** A "Premium group" tab beside the existing WhatsApp channel tab in the Social section (the
   menu-sections pattern, brief 2026-11-09-menu-sections). Top: **Copy next 2** (copies the pair, then offers "Mark
   both posted"), and the counts. Then one row per article: time captured, headline, category chip, status, Copy,
   Posted, Skip, Undo, and who marked it. Filter chips To do / All. Refresh button plus a 60 s auto-refresh while the tab
   is visible. Phones (≤720 px) use the `stack` card rows, Copy at least 44 px. Follow the existing `WhatsApp.vue` look; no
   new visual language.
6. **Guide:** a short "WhatsApp → Premium group" section (what it lists, the pair routine, tags, marks are shared);
   bump the guide version.

**Out (do not build):**
- No automatic posting (WhatsApp has no group-posting API).
- No change to the channel queue, its UTMs, its rows or the nudge. No staff-push nudge for this list (later, if asked).
- No Google Sheet writing. No change to the taxscan-automation repo (the planning session retires that job separately).
- No timed reminder or "every 20 minutes" pacing logic. The team keeps the rhythm; the screen only makes the next
  pair one click away.

## Acceptance tests
Each one must PASS in the REPORT.
1. Captured taxscan.in articles of the last 48 h appear once each, newest first. One that was pushed twice (backfill
   clone) appears once. One captured 49 h ago does not appear.
2. DRAFT / REVIEW / EXPIRED (not dead-link, or dead-link if not detectable; say which) / SENT articles all appear.
   Academy, shop, home page and section-index URLs never appear.
3. Each `text` = `*headline*\n\n<link>`. The link carries `utm_source=taxscan-whatsapp&utm_medium=social&
   utm_campaign=whatsapp-premium&utm_content=<id or slug>`, keeps other query params, and has no duplicate UTMs. A
   headline with `*` `_` `~` is cleaned.
4. `next2` = the two newest To do articles; their joined text equals the two `text`s joined by one blank line. With one
   To do article, next2 holds one; with none, `null`.
5. Mark POSTED / SKIPPED / TODO works and shows `actedBy` and `actedAt`. A key outside the list → 404, and an invalid
   status → 400. Marks are visible to another user.
6. Flag off → both endpoints 404 and the tab is hidden. Flag on → PUBLISHER and ADMIN may use it, a logged-out request
   gets 401.
7. The channel queue's tests pass unchanged.
8. UI checked in a real browser at 1280 px and 390 px (screenshots in the REPORT), Copy next 2 → clipboard text shown,
   then Mark both posted moves both rows to Posted.

## Files
- `prisma/schema.prisma` + migration `…_whatsapp_group_post`.
- `src/services/whatsapp/premium.ts` (new: list + mark), `src/services/whatsapp/utm.ts` (constant + helper),
  `src/routes/whatsapp.ts` (2 endpoints, flag), `src/lib/env.ts` (flag), `/api/auth/me` features.
- `admin/src/views/WhatsAppPremium.vue` (new) + router + Social tab row.
- Guide HTML + version. `docs/BACKUPS.md` if it lists tables not backed up.
- Tests: `src/__tests__/whatsappPremium.test.ts` (new), plus the existing `whatsapp*.test.ts` files as area tests.

## Constraints
- Flag: `WHATSAPP_PREMIUM_ENABLED`, default off.
- Migrations: additive only (one new table).
- Full suite: **yes**, because it touches the schema/migration and config/env.
- Docs that ship with it: admin guide section + version bump.
- Must not: assemble links in the client, change `withSocialUtm`, `articleKey`, `articleContentOf` or the channel
  queue's behaviour, or write to Google.

## Context the builder needs
- Volume: taxscan.in publishes roughly 40–60 articles a day; the list holds about 80–120 rows at 48 h. Query it with one
  `findMany` (index on `createdAt` already exists? check, and add `@@index([portal, createdAt])` only if a query plan
  needs it, mentioned in the REPORT).
- The channel queue (`src/services/whatsapp/queue.ts`, `WhatsApp.vue`) is the pattern for marks, actor display,
  compose-skip aside. Reuse `istTime`, `cleanHeadline`, `articleContentOf`, `withSocialUtm`.
- Current taxscan.in article URLs have no numeric id (`/<section>/<slug>`), so `utm_content` is usually the slug. That is
  expected.
- Production: ships after a Release check and the owner's yes; switch-on = set `WHATSAPP_PREMIUM_ENABLED=true`.
