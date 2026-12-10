# REPORT: whatsapp-lists-speed — the WhatsApp lists never hang

- **Branch:** `build/whatsapp-lists-speed` (base `origin/develop` 65eafb7). **Code commit:** `22715f3`. Screenshots ride in this report commit.
- **Behaviour is unchanged:** the five lists answer with the same rows, order, texts and links as before (compared by a one-off before/after dump, below). Existing `/go/` codes are never touched.
- **Not built (out of scope, as instructed):** any UI redesign, caching of list answers, the reports / Discover paths, a guide change (the brief lists none).

## What was built
1. **`ensureAdLinks(pairs)`** (`adLinks.ts`): ONE `findMany` for the links that exist, ONE `createMany({ skipDuplicates: true })` for the missing ones (fresh random codes), ONE `findMany` to read back the winners. **3 queries for any number of new pairs, 1 when every link exists.** Race-safe: the (campaign, list) primary key decides, `ON CONFLICT DO NOTHING` leaves a concurrent creator's row alone and the read-back returns THAT row, so two pages built at once end with one code per pair. A pair whose fresh code collided with another pair's code is still missing after the read-back and is drawn again — those pairs only, at most 3 rounds, then an error. An existing pair keeps its code. `ensureAdLink(campaignId, listKey)` stays as a thin wrapper.
2. **No per-row link lookups** (`promos.ts`): `promoTexts(items, ref)` builds every promo post of ONE list from that batch (`promoText` is its one-item wrapper); `isPostablePromo` decides what is postable first, so a promo that can never be posted never gets a link row. Used by the Premium list (`listPromoArticles`), the device list and the repeat path (`openAgainOf` takes the first postable request and makes ONE lookup for that one pair; `lastAgainPostedOf` one pair).
3. **Parallel follow-ups:** `getPremiumList` runs marks, the open "again" request (+ its picture), `articlesSinceAd`, `lastAgainPostedOf` and the promos' pictures with `Promise.all`; `getDeviceList` runs marks, the promos' links, due reposts, today's marks, the "again" request, the last repeat and the pictures together; `getPlanOverview` runs the promo marks and the open-again counts together.
4. **15 s limit** (`deadline.ts`, new): `runList(label, fn, { deadlineMs, slowMs, rowsOf })` races the work against a timer and hands the work a `Deadline` whose `check()` throws once time is up. `QueueOpts` carries it, so `getQueue`, `listPushRows`, the Premium / device / plan builders and the link batch call `check()` between database rounds and a late list **stops instead of carrying on for nobody**; a round already in flight finishes by itself (everything a list writes is idempotent). On overrun the routes answer **503 `{ error: 'list_slow', message: 'Taking too long — tap Refresh' }`** on `/api/whatsapp/queue`, `/api/whatsapp/premium`, `/api/whatsapp-devices/me`, `/api/whatsapp-devices/:id/list`, `/api/whatsapp-devices/plan`. The router options `listDeadlineMs` / `slowListMs` let tests make both small (defaults 15,000 / 2,000 ms).
5. **Slow-load log:** one line when a list takes longer than 2 s: `[whatsapp] slow list=<premium|channel|device|plan|me> ms=<n> rows=<n>` — no id, no title, no address. A list that timed out logs `[whatsapp] slow list=<name> ms=<n> rows=n/a timed_out=1` (its rows are not known).
6. **Index** (additive migration `20261210105419_campaign_portal_created_at_index`): `CREATE INDEX "Campaign_portal_createdAt_idx" ON "Campaign"("portal", "createdAt")` — see "Indexes" below for why.
7. **Admin** (ui-developer): `useApi` gains `RequestOptions.maxRetries` (default stays 2) and `get(path, opts?)`; `LIST_REQUEST = { timeoutMs: 20_000, maxRetries: 1 }` is used on the eight list reads (Channel `/queue`, Premium `/premium`, Devices `/me` ×2, device Post `/list` and its `/plan`, Plan `/plan`, and the "Ask to post again" dialog's `/plan`). The client waits 20 s so the server's 503 (at 15 s) arrives before the client's own abort, and retries **once**, so a slow list costs at most 2 attempts, not 3. One pure helper `listSlowMessage(e)` (`admin/src/composables/listSlow.ts`) turns 503 + `list_slow` into **"Taking too long — tap Refresh"**; every screen's own error line shows it (Premium used to show "Request failed: 503"). The Devices shell's banner button "Try again" is now "Refresh"; on phones that button and the Channel Refresh are 44 px.

## Files changed
- `src/services/whatsapp/adLinks.ts` — `ensureAdLinks` (batch), `adLinkKey`, `ensureAdLink` wrapper.
- `src/services/whatsapp/promos.ts` — `promoTexts`, `isPostablePromo`, `promoText` wrapper.
- `src/services/whatsapp/premium.ts`, `devices.ts`, `promoAgain.ts`, `pushRows.ts`, `queue.ts` — batch use, parallel reads, `deadline` threaded through `QueueOpts`, the three queue days read together.
- `src/services/whatsapp/deadline.ts` (new) — `runList`, `ListSlowError`, `Deadline`, constants, the 503 body.
- `src/routes/whatsapp.ts`, `src/routes/whatsappDevices.ts` — the five lists run under `runList`; `ListSlowError` → 503.
- `prisma/schema.prisma`, `prisma/migrations/20261210105419_campaign_portal_created_at_index/` — the index.
- `admin/src/composables/useApi.ts`, `listSlow.ts` (new), `deviceView.ts`; `admin/src/views/WhatsApp.vue`, `WhatsAppPremium.vue`, `WhatsAppDevices.vue`; `admin/src/components/WaDevicePost.vue`, `WaDevicePlan.vue`, `WaRepostDialog.vue`.
- Tests: `src/__tests__/whatsappListsSpeed.test.ts` (new, 23), `useApiRetries.test.ts` (new, 9), `whatsappListSlowView.test.ts` (new, 8).

## Migrations
`20261210105419_campaign_portal_created_at_index` — one `CREATE INDEX`, **additive**, no DROP / UPDATE. A plain (non-concurrent) CREATE INDEX holds a short write lock on `Campaign` while it builds (about 0.1 s at 16,000 rows; the index is 0.5 MB).

## Flags / env
None. Defaults: limit 15 s, log threshold 2 s (constants in `deadline.ts`, not env).

## Indexes (brief item 6)
EXPLAIN (ANALYZE, BUFFERS) on a throw-away clone with **16,000 campaigns** (25 MB heap, 1.2 KB bodies, 30% SENT; roughly production size today):
- `listArticles` (Premium: `portal = … AND createdAt >= now() - 48 h AND url LIKE 'http%'`): **Seq Scan, 3,202 buffers (25 MB) read for 159 rows, 18.8 ms warm.** It reads the whole table on every Premium load (every open tab refreshes it each minute) and grows with the table, so on a cold cache it is a disk read of the full heap. With `(portal, createdAt)`: **Index Scan, 39 buffers, 0.27 ms.** Added.
- `getQueue` (SENT, `lastSentAt >= since`): already uses `Campaign_lastSentAt_idx`, 1.2 ms. No change.
- `WhatsAppAdLink` PK (campaignId, listKey) serves the batch; `WhatsAppGroupPost.articleKey` unique and `WhatsAppDevicePost (deviceId, articleKey)` unique serve the marks; `WhatsAppGroupPost` / `WhatsAppPremiumTarget` `actedAt` day reads scan tables of a few thousand rows at most (no index added; not measured at larger sizes).

## Test results (verbatim)
- Full suite (run, because the schema and the shared `useApi` changed):
  ```
  Test Suites: 145 passed, 145 total
  Tests:       3664 passed, 3664 total
  Snapshots:   0 total
  ```
- `npx tsc -p tsconfig.json --noEmit`: clean. `npm run lint`: clean. `cd admin && npx vue-tsc --noEmit`: clean. `npx vite build`: built (chunk-size advisory only).
- The three new files together: `Test Suites: 3 passed, 3 total` / `Tests: 40 passed, 40 total`. `whatsappListsSpeed.test.ts` alone, three more runs in a row (it has timing assertions): `Tests: 23 passed, 23 total` each time.

## Acceptance tests
1. **PASS** — `ensureAdLinks` with 10 new pairs = **3 queries** (counted at the database client), every pair has its own 10-character code, a second call = 1 query with the same codes; old + new mixed = 3 queries and the old codes unchanged; two concurrent calls for the same 10 pairs end with exactly 10 rows and both callers hold the stored code; six concurrent single-pair calls end with one code; a forced code collision is redrawn for that pair only (1 find + 2 × (create + read-back) = 5 queries, the other pair keeps its code).
2. **PASS** — Premium on an empty link table with 6 promos + 40 articles: **19 queries cold, 17 warm (old path: 26 cold, 21 warm)**; cold − warm = exactly 2, and with 6 MORE new promos the cold count is still warm + 2 (it no longer grows with the promos). The answer is checked against what the seed data says it must be (order, counts, article texts, promo texts = title + the stored `/go/` code, `next2`, the ad card, the page unticked for Premium absent). Device list (ABD, cold): **21 queries (old: 30)**, warm 19 (old 24), Blue cold 21 (old 28); the plan, the channel and "me" stay at 15 / 4 / 3.
   **Golden against the OLD code:** with the same seed I dumped every list answer on `origin/develop` (65eafb7) and again on this branch (Premium cold + warm, ABD cold + warm, Blue, channel, plan, me), replaced the run-specific ids, slugs, emails and `/go/` codes, and diffed: **all eight answers are identical.** (A one-off script, not committed; the committed test checks the same properties from the seed.)
3. **PASS** (server and client; the real 15 s was not waited for) — with every database round delayed 700 ms and the limit set to 300 ms, each of the five lists answered **503 `list_slow`** with the exact body after 280–650 ms (the limit, not the slow round); Premium with 120 ms rounds and a 250 ms limit: **no more than 3 queries started after the answer** (unaborted it runs to ~19); no unhandled rejection from work that fails after its answer. The constants are asserted: limit 15,000 ms, log threshold 2,000 ms. The screen shows the line: real Chromium (desktop 1280 + 360 px) with the five endpoints stubbed to that 503 — **exactly 2 requests per load** (still 2 after 3 s), the line after ~1.3 s (2 × 0.3 s stub + 0.5 s backoff), un-stubbing + Refresh loads the list; a normal read of anything else still makes 3 attempts. Unit: `useApiRetries.test.ts` (list reads = 2 attempts, default reads = 3, writes never replayed, `maxRetries: 0` = 1).
4. **PASS** — above the threshold a list leaves exactly one line `[whatsapp] slow list=premium ms=<n> rows=<n>` (same shape for channel, me, plan and `list=device`); the test asserts no campaign id, headline, address or link appears in any logged line; a fast list logs nothing.
5. **PASS** — tsc, lint, vue-tsc, vite build, the three new files, and the **full suite** (run: schema + shared `useApi`).

## Agents run
- **`ui-developer`** (one at a time, resumed): the `useApi` option, the eight call sites, the message helper, the browser check with stubbed 503s, 5 screenshots; it found and fixed that Premium showed "Request failed: 503" and that two buttons on the error path were 36–40 px on phones. Its clone DB is dropped, nothing of it is running.
- No other agents.

## Deviations from the brief
1. **The three queue days are read in parallel** (`listPushRows`, folded back in day order so the first day to list a key still wins — same result). The brief names `Promise.all` for the follow-up reads of the Premium / device builders; this is the same idea one level down and is the biggest single stage of those lists (3 × `getQueue`). Say if you would rather not have it.
2. **The client timeout for the list reads is 20 s** (the brief says the 15 s GET timeout today). The server's limit is 15 s and the client's own abort is also on a 15 s clock measured from an earlier start, so with 15 s the client would abort before the server's answer and show the generic message.
3. **The 503 body also carries `message`** ("Taking too long — tap Refresh"), beside `error: 'list_slow'` as specified; the screens map by `error` and use their own constant, so a reworded server message cannot change them.
4. **"No per-row lookups: resolve the list ref once per request":** the device slug was already resolved once per request in the current code (`promoText` receives the ref); the per-row work was the link round trips, which are now one batch. `listRefOfKey` is used only by `/go/`.
5. **Repeat path:** `openAgainOf` does not batch several requests; it picks the first postable one (no database needed to decide) and looks up that one pair, which is what the old loop effectively returned — requests further down get their link when they become the first. Same output.
6. **The "Ask to post again" dialog's `/plan` read also uses `LIST_REQUEST`** (the endpoint now has the 15 s limit; the dialog would otherwise say "took too long to respond"). One word.
7. **Timeout log line** carries `rows=n/a timed_out=1` (the brief's format has `rows=<n>`; a timed-out list has no row count).

## Worth remembering
- **The stall is not reproduced and its cause is not proven.** On a seeded local database the OLD Premium page took 190 ms cold (26 queries), so the sequential link work (≈ 2 round trips per promo) cannot by itself explain 30–45 s. What this change removes: about a quarter to a third of the round trips (26 → 19 cold, 30 → 21 for a device), the 2N sequential link round trips, the Campaign seq scan, and the chance of a request waiting for ever; what it adds: a hard 15 s answer and a log line so the next occurrence names itself. The `/me` request that took 5 s did only 2–3 trivial queries, which points at waiting for a database connection or a busy database, not at our code. **Suggestions (not done):** check the Prisma pool in production (`connection_limit` / `pool_timeout` on `DATABASE_URL`; default = 2 × CPUs + 1, and the parallel reads now use up to ~7 connections for one device list, so several tabs opening Social at once could queue behind a small pool), and look at what else was running at the release time (the metrics warmer, the GA / Search Console / CMS crons, a deploy's own migrations).
- The link batch is a write inside a read (idempotent, only for promos with no link yet); a list that times out in the middle of it leaves at most some links created, never a partial or doubled code.
- Postgres `ON CONFLICT DO NOTHING` also skips a row whose CODE collides, which is why the read-back (not the insert's count) decides who still needs a code.
- The counting test uses a `jest.mock('../lib/prisma')` proxy around the real client; it counts every delegate call and `$query` / `$execute` / `$transaction`, can delay each call, and passes calls through untouched when no delay is set (so `$transaction([…])` still works). Reusable for other "N queries" claims.
- `WaRepostDialog` and the other calls to the repost / search / report endpoints keep the default retry rule.

## Not verified
- The real 15 s deadline end to end in a browser (the browser check stubbed the 503; the server side is tested with a shortened limit), the production connection pool size, and whether the production stall recurs after this release.

## Clean-up (for the planner; run from the main checkout)
```
git worktree remove ../taxscan-push-worktrees/whatsapp-lists-speed
dropdb taxscan_push_build_whatsapp-lists-speed
dropdb taxscan_push_build_whatsapp-lists-speed_shadow
git branch -D build/whatsapp-lists-speed      # after the merge
```
(The scratch databases `lists_speed_explain` and the UI agent's clone are already dropped. Older builds' worktrees and DBs — `rename-taxscan-reach`, `whatsapp-devices`, `whatsapp-reads-by-device`, `whatsapp-ads-stage-b` — still wait for you.)
