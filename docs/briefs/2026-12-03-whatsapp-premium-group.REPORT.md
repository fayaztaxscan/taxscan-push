# Report: WhatsApp "Premium group" list

- **Brief:** `docs/briefs/2026-12-03-whatsapp-premium-group.md`
- **Branch:** `build/whatsapp-premium-group`, base `cbc565c` (origin/develop, the brief commit)
- **Code commit:** `9c1a218` `feat(whatsapp): Premium group list, 48 h of captured articles with shared marks (brief 2026-12-03-whatsapp-premium-group)`
- **Built:** 3 Dec 2026. All eight acceptance tests PASS. One full-suite failure, a timing flake in an area I did not touch (see Test results).

## Files changed
Backend (mine):
- `prisma/schema.prisma` + `prisma/migrations/20261203084843_whatsapp_group_post/`: new table `WhatsAppGroupPost`, and the back-relation `User.whatsappGroupPosts`. (`prisma format` also re-aligned 6 existing lines of the `User` model: whitespace only; `git diff -w` shows just the 16 new lines.)
- `src/services/whatsapp/premium.ts` (new): `getPremiumList()`, `markPremium()`, `buildPremiumPostText()`, `PREMIUM_WINDOW_HOURS = 48`.
- `src/services/whatsapp/utm.ts`: `WA_PREMIUM_UTM_CAMPAIGN = 'whatsapp-premium'` beside `WA_UTM_CAMPAIGN`, and `withWhatsAppPremiumUtm()` (one line over the existing `withSocialUtm`; `withSocialUtm` itself is untouched).
- `src/routes/whatsapp.ts`: `GET /api/whatsapp/premium`, `POST /api/whatsapp/premium/:articleKey`, option `premiumEnabled`. The existing gate became one middleware that picks the flag by path: `/premium…` follows `WHATSAPP_PREMIUM_ENABLED`, everything else follows the queue's flag exactly as before (still 404 before any auth).
- `src/lib/env.ts`: `env.whatsapp.premiumEnabled`. `.env.example`: the flag, documented.
- `src/routes/auth.ts`: `features.whatsappPremium` in `/api/auth/me`.
- `docs/BACKUPS.md`: a paragraph saying `WhatsAppGroupPost` is not in the backup (and that, unlike the all-pushes time, there is nothing to reset after a restore).
- `docs/Taxscan-Push-Admin-Guide.html`: new subsection "WhatsApp → Premium group" at the end of section 11, a "Premium group" row in the section 8 menu table, version 2.42 → **2.43** (3 Dec 2026), both places.

UI (`ui-developer`, reviewed by me):
- `admin/src/views/WhatsAppPremium.vue` (new, 858 lines): the screen.
- `admin/src/router.ts`, `admin/src/composables/useNavSections.ts`, `admin/src/composables/useAuth.ts`: route `/whatsapp-premium` (meta feature `whatsappPremium`), tab `Premium group` right after WhatsApp, the feature in the type and the guard union (the only three places that list feature names).
- `admin/e2e/nav-groups.spec.ts`: one new test (not asked for by the brief, see Deviations).
- `docs/briefs/2026-12-03-whatsapp-premium-group.shots/`: 17 PNGs (1280 and 390 px), in the report commit.

Tests:
- `src/__tests__/whatsappPremium.test.ts` (new, 21 tests).
- `src/__tests__/whatsappQueue.test.ts`: ONE assertion line (see Deviations). `src/__tests__/backup.test.ts`: `WhatsAppGroupPost` added to the "not exported" list.

Not touched, as the brief required: `withSocialUtm`, `articleKey`, `articleContentOf`, the channel queue's behaviour, `WhatsApp.vue`, anything that writes to Google.

## Migrations
`20261203084843_whatsapp_group_post`, **additive**: `CREATE TABLE "WhatsAppGroupPost"` (`id`, `articleKey` UNIQUE, `campaignId`, `status` of the existing enum `WhatsAppPostStatus`, `actedByUserId` FK → User ON DELETE SET NULL, `actedAt`, `createdAt`), one unique index, one foreign key. No existing table is altered.

## Flags / env added
`WHATSAPP_PREMIUM_ENABLED`, default **off** (404 on both endpoints, tab hidden). Independent of `WHATSAPP_QUEUE_ENABLED` (tested all four combinations).

## Test results (verbatim)
- `npx tsc -p tsconfig.json --noEmit`: exit 0, no output.
- `npm run lint`: exit 0.
- `npm run build:admin`: exit 0, `✓ built in 2.41s`. `vue-tsc --build --force` clean (ran by the UI agent too).
- New tests (`jest src/__tests__/whatsappPremium.test.ts`): `Tests: 21 passed, 21 total`
- Area (`jest whatsapp backup adminLoginFeatures api`, 8 suites incl. the three untouched whatsapp* queue suites):
  `Test Suites: 8 passed, 8 total` / `Tests:       128 passed, 128 total`
- Admin e2e that covers the nav (`npx playwright test e2e/nav-groups.spec.ts`, run by the UI agent and again by me): `20 passed (57.8s)`
- **Full suite** (brief says `Full suite: yes`: schema/migration + config/env), ONE run:
  `Test Suites: 1 failed, 125 passed, 126 total` / `Tests:       1 failed, 3079 passed, 3080 total`
  The one failure: `surfacesBackfill.test.ts` › "a run › surface=news fetches only `news`, month by month oldest first…": `expected state "running", received "done"` on the 202 reply, i.e. the backfill finished before the reply was inspected (a race in the test). Nothing in `surfaces*` is touched by this build (checked with `git diff --stat origin/develop`). I re-ran that file alone three times: `Tests: 30 passed, 30 total` each time. **This flake is not on the §4 list; I suggest adding it.** I did not repeat the whole suite.

Do the new tests catch the fault? I did not run a mutation check this time (the code is new, not a change to a rule); the 21 tests assert exact output (post text with UTMs, the 48 h boundary at 47 h 30 min in / 49 h out, newest-first order, clone collapse, `next2` cases, 404/400/401, flag combinations, concurrent marks). One fixture trap found while writing them is item 1 under "Worth remembering".

## Acceptance tests
1. **PASS.** Each captured article lists once, newest first; a backfill clone (same trailing id, new slug and row) adds no row and the row keeps the first campaign's id, headline and capture time (19:00 IST); a campaign captured 49 h ago is out and one at 47 h 30 min is in.
2. **PASS.** DRAFT, DRAFT+REVIEW queue, SCHEDULED, SENT, EXPIRED and FAILED all appear. Academy, shop, the home page, a section page, another portal and a **test-segment-only send** never do. **Dead-link EXPIRED: not detectable, so it stays in the list.** The pacer only sets `status = EXPIRED` and logs a line (`src/services/pacer.ts` ≈ 370), and the retention sweep uses EXPIRED too; no readable reason is stored anywhere. A test pins this.
3. **PASS.** `text` is exactly `*headline*` + blank line + link; the link has `utm_source=taxscan-whatsapp&utm_medium=social&utm_campaign=whatsapp-premium&utm_content=<id or slug>`; other query parameters and the fragment are kept; any UTM already on the URL (any case) is replaced, so no duplicate; `*`, `_`, `~` and backticks are removed from the headline. Today's URLs have no id, so `utm_content` is the slug, as the brief expects. No short line.
4. **PASS.** `next2` = the two newest To do (skipping Posted/Skipped ones in between), its text = the two `text`s joined by one blank line; one To do → one key; none → `null`.
5. **PASS.** POSTED / SKIPPED / TODO work and show `actedBy {id, email}` and `actedAt`; the mark is visible to the other user; a key outside the list (49 h old, academy, another portal, test send, nonsense) → 404; invalid status, missing status or an extra field → 400; nothing is written on either. A URL key (today's shape) works URL-encoded in the path; so does `article:<id>`. Two simultaneous presses both answer 200 and leave one row.
6. **PASS.** Flag off → both endpoints 404 (before auth, so no 401, even with the bearer or a valid session), and the tab is hidden and the route bounces to the dashboard (e2e). Flag on → ADMIN, PUBLISHER and the bearer read; no session → 401 on both endpoints. `/api/auth/me` carries `features.whatsappPremium`.
7. **PASS, with one changed assertion.** The channel queue's tests (`whatsappQueue`, `whatsappAllPushes`, `whatsappNudge`, `whatsappPostText`) pass. One line of `whatsappQueue.test.ts` had to change: it pins `/api/auth/me` `features` with an exact `toEqual`, so the new key the brief asks for (`whatsappPremium`) needs one line there. Nothing else in those files changed.
8. **PASS** (the real-browser run is the UI agent's; I did not re-drive the browser myself: I re-ran the nav e2e, viewed four screenshots and checked its clean-up). Real Chromium via the project's `playwright-core` (true viewports, no iframes), 1280 × 800 and 390 × 844, throwaway harness and seed data outside the repo (all gone; I checked the build DB is back to 0 rows in Campaign/User/AuditLog/WhatsAppGroupPost). The clipboard was read back after **Copy next 2** and was byte-identical to `next2.text`; the copied text is shown in a read-only box; **Mark both posted** moved both rows to Posted (counts 14/0 → 12/2, To do drops them, All shows who/when, the next pair is the next two). Also checked: single-row Copy / Posted / Skip / Undo, a second user seeing the first's marks after Refresh, flag off hides the tab, empty and error states, the 60 s auto-refresh with Playwright's fake clock, the pause while the tab is hidden. Screenshots: `docs/briefs/2026-12-03-whatsapp-premium-group.shots/` (`1280-` and `390-` list, copy-next2, after-mark-both, filters-all, empty, error, error-partial, copy-failed; plus `1280-days`). I looked at `1280-copy-next2`, `390-copy-next2`, `1280-after-mark-both` and `390-list` myself: they read as the same screen as the channel queue, the pair block is the one new element, the phone cards stack, buttons are ≥ 44 px.

## Query plan (brief: "add `@@index([portal, createdAt])` only if a query plan needs it")
No index added. With 30,000 seeded `Campaign` rows (1,439 inside 48 h, far denser than production's ~50/day) the list query is a sequential scan, `Execution Time: 15.6 ms`. One query per open tab per minute. The seed rows were deleted.

## Agents run
- `ui-developer` (one, background): the screen, the nav wiring, its e2e test, the real-browser check at 1280 and 390 px, the 17 screenshots, then its throwaway data and servers removed (I checked: no leftover processes, build DB empty, no `dist`/`test-results` in `git status`).
- Backend, tests, guide, BACKUPS.md: me.

## Deviations from the brief
1. **Four chips, not two.** The brief says filter chips "To do / All"; the screen has **To do · Posted · Skipped · All** (the same four as `WhatsApp.vue`, and the brief's own four counts). Kept because the brief also says to follow `WhatsApp.vue`; removing Posted/Skipped is deleting two chips. The guide describes four.
2. **One extra e2e test** in `admin/e2e/nav-groups.spec.ts` (both tabs, either one alone, the remembered-screen fallback, route bounce when off, PUBLISHER access). Not in the brief's file list; it guards the nav wiring.
3. **Test sends are excluded with `isPublicArticleCampaign`** (the channels' shared rule), not with the URL rule alone. The brief says "Exclude test/academy/shop (the URL rule already does)": the URL rule does not exclude a test-segment-only send, the shared rule does.
4. **A "Premium group" row in the guide's section 8 menu table**, besides the section the brief lists.
5. The UI shows mark times in IST (the queue uses browser-local time), and the screen shows the day for rows captured on an earlier IST day ("Yesterday", "1 Dec") because the API gives only HH:MM.

## Worth remembering
1. **`articleKey()` merges any two slugs that end in the same 4+ digit run.** `ARTICLE_ID = /-(\d{4,})$/` reads `…-2024` as an article id. In this list two different articles whose slugs both end in `-2024` (or any identical number) within 48 h become ONE row (and share a mark), the second silently missing. I hit it with my own test fixtures (all slugs ended in the same random number and collapsed into one key). Probably rare (a headline ending in a bare year), but silent. I did not touch `articleKey` (brief: must not). Options for the planner: require 6+ digits for the id form here, or key slug-shaped URLs by URL.
2. **The window is on capture rows, with no 90-day re-capture rule.** An article first captured more than 48 h ago but captured/pushed again inside the window (a manual re-push, a CMS re-GUID like 28 Sep, the reconciler) lists at the re-capture time. The coverage reports collapse such re-captures; this list does not. If it matters, the fix is a second query for the earliest capture of each key.
3. **The key travels URL-encoded in the path** (`/premium/https%3A%2F%2Fwww.taxscan.in%2F…`). Tested end to end here with supertest. **Not tested through Railway / Cloudflare**: some proxies reject or rewrite `%2F` in paths. First check after switch-on: press Posted once on a real row; a 404 there that the list does not explain would be this.
4. `headline` in the API is the raw title (as in the queue); `text` is the cleaned post. The screen shows the headline as typed, so a title with `*` or `_` will not match the pasted text character for character.
5. A dead article (404 at taxscan) stays on the list until marked or 48 h pass; there is no reason column to hide it (see acceptance 2).
6. Marks are keyed by `articleKey` alone (the brief's table has no `portal` column); the `campaignId` stored is the article's earliest capture in the list at marking time.
7. UI judgement calls worth a look: **Mark both posted** acts on the pair captured at the moment of Copy (not whatever `next2` is after a refresh) and warns if a colleague marked one of the two meanwhile; on phones the button sits above the copied text so it stays on screen when you come back from WhatsApp; the label becomes "Copy next 1" / "Mark posted" when one article is left; when the page is scrolled to the top and a refresh adds a new article above, rows shift down (it anchors only when scrolled).
8. `WhatsAppPremium.vue` copies the clipboard helper and the scoped `.wa-*` CSS from `WhatsApp.vue` (that file may not change). A later refactor could extract both.
9. Not verified by anyone: real iOS Safari / Android (per the UI agent, Playwright's WebKit passed 3/3 at 390 px, but it is not iOS and its clipboard gesture rules differ), real screen-reader speech (only the accessibility tree and live regions were checked), a realistic 80–120 row list (14 rows seeded), a mark that takes > 15 s (the unknown-outcome message path was tested by aborting the request), two people pressing at once in a browser (the backend test covers it).
10. The harness's login hit the 5-per-minute limit a few times: not an app bug. The harness (seed, cleanup, driver) is outside the repo at `/private/tmp/claude-501/-Users-bestdoc-Documents-taxscan-push/4ef2e1be-89f2-49dd-8941-c0b2aa8b5074/scratchpad/premium-harness/` if you want to re-run it.
11. Switch-on is `WHATSAPP_PREMIUM_ENABLED=true`; the owner's "posters get Publisher logins" is the Users screen (no code). The `taxscan-automation` job is retired separately, not by this build.

## Clean-up (planning session, after merge)
```sh
git worktree remove ../taxscan-push-worktrees/whatsapp-premium-group
dropdb taxscan_push_build_whatsapp-premium-group; dropdb taxscan_push_build_whatsapp-premium-group_shadow
git branch -D build/whatsapp-premium-group; git push origin --delete build/whatsapp-premium-group
```
