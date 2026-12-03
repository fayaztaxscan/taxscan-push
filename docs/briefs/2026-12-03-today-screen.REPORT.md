# REPORT: 2026-12-03-today-screen

- **Branch:** `build/today-screen` (off `origin/develop` 19d26f0). **Not pushed** (agent rule for this session: never push, never merge).
- **Code commit:** `69af3e5`
- **Session:** one build session (no subagents), frontend-design judgement applied; the settled visual system wins.

## Files changed
- `src/services/today.ts` (new): `buildToday()`, the Today payload. Each check in its own try/catch (a failure = `checks.<name>='failed'` + navy "Couldn't check …" row). Reuses `digestStatus()` (its `attention`), `pendingReviewCount()`, `listPageStatuses()` / `activePages()` / `pageLabel()` (pageStatus.ts), `getQueue()` (WhatsApp channel), `getPremiumList()` (Premium group), `backupStatus()`, `lastReportEmailRun()`, `audienceCard()`, and `campaignStats()` for pushes + clicks. Sources and flags are injectable for tests.
- `src/routes/today.ts` (new) + `src/app.ts`: `GET /api/today`, ADMIN or PUBLISHER cookie, or the bearer (answered as ADMIN). `Cache-Control: no-store`.
- `src/services/reviewQueue.ts` (new): `PENDING_REVIEW_WHERE` + `pendingReviewCount()`, the one "pending in Review" rule, now used by `GET /api/review` too.
- `src/services/backup.ts`: `backupStatus()` + `BACKUP_STALE_AFTER_MS` (50 h), the one "backup failed / overdue" rule; `GET /api/backup-status` now answers from it (same JSON shape).
- `src/routes/api.ts`: the two call sites above (review list `where`, backup-status). No behaviour change.
- `admin/src/views/Today.vue` (new): the screen, desktop + ≤720 px.
- `admin/src/router.ts`: `/` and `/dashboard` redirect to `/today`; every fallback (logged-in /login, role gate, feature gate) goes to `today`.
- `admin/src/components/NavBar.vue`: the top-row link "Dashboard" → "Today" (desktop row and phone list).
- `admin/src/views/Login.vue`, `ChangePassword.vue`, `AcceptInvite.vue`: land on `/today`.
- `admin/src/composables/useNavSections.ts`, `admin/src/styles/app.css`: comments only.
- Removed: `admin/src/views/Dashboard.vue`, `components/MetricCard.vue`, `FunnelStat.vue`, `SparkLine.vue`, `InfoTip.vue` (each used only by the Dashboard or by MetricCard; checked with grep). `TrendLine.vue` stays (Reports).
- `admin/e2e/nav-groups.spec.ts`: Dashboard → Today throughout + a new test (`/` and `/dashboard` land on Today, the menu says Today, a PUBLISHER bounced from /users lands on Today). `users.spec.ts`, `digests-fresh.spec.ts`: `/dashboard` → `/today`. `compose-send.spec.ts`: step 5 now checks Today's "Pushes" line (the Dashboard's recent-campaigns table is gone); step 6 (Campaigns) unchanged.
- `docs/Taxscan-Push-Admin-Guide.html`: §5 rewritten ("Today — the first screen you see"), plus the 30-second box, the TOC, the Publisher role row, the menu tip, the daily routine, the amber-notice heading, the checklist and the FAQ; **v2.43 → v2.44**.
- `src/__tests__/today.test.ts` (new).
- `docs/briefs/2026-12-03-today-screen.shots/` (screenshots, below).

## Migrations / flags
None. No flag (it replaces a screen; rollback = revert), as the brief says.

## Test results
- `npx tsc -p tsconfig.json --noEmit`: clean (no output).
- `npm run lint`: clean.
- `npm run build:admin` (vue-tsc + vite): `✓ built in 3.90s`.
- New tests, `src/__tests__/today.test.ts` (+ `reportScheduler.test.ts` in the same run): `Tests: 25 passed, 25 total`.
- Area tests (today, backup, review, admin, metrics, metricsWarmer, socialPageStatus, whatsappQueue, whatsappPremium,
  adminLoginFeatures, admin-serving, digestScreen): `Test Suites: 12 passed, 12 total` / `Tests: 181 passed, 181 total`.
- **Full suite: not run locally.** The brief says `Full suite: yes`, but this session's instructions say no local full suite: it is
  covered by the GitHub CI run once planning merges the branch into develop (the Release check).
- **Admin e2e (Playwright) specs: edited but not run.** They need the backend on :3000 plus Vite on :5173, and :3000 was held by
  the parallel build's server the whole time. The real-browser check below covers the same paths (redirects, menu, Open buttons).

## Acceptance tests
1. **PASS**: all quiet → `attention: []`, every check `ok`, calm line with the time (test "acceptance 1"; browser: "✓ Nothing needs
   you right now. Checked 16:32 IST." on the real backend, ADMIN and PUBLISHER).
2. **PASS**: one of each row kind → each once, right colour, sentence and button (test "acceptance 2"; order red → time-bound red →
   amber → navy → muted). A PUBLISHER gets no backup / report-email / audience rows, and those checks don't run; a paused page is a
   muted line with no button for a PUBLISHER and with "Open LinkedIn" for an ADMIN. Browser: computed edge colours rgb(220,38,38) /
   rgb(180,83,9) / rgb(11,37,69) / rgb(226,232,240); "Open Review" goes to /admin/review.
3. **PASS**: a throwing digest source → `checks.digest='failed'`, navy "Couldn't check the digest. Open Digests.", the rest intact,
   HTTP 200, the error text not leaked; browser: no calm line in that state.
4. **PASS**: pushes + clicks equal `campaignStats()` over today's IST-day campaigns (rolled + live; a 00:10 IST push is today, a 23:50 IST
   one yesterday is not, a test-segment-only send is left out); social counts equal POSTED rows by IST day per page; 05:30 IST with no
   push → "No pushes yet today (quiet hours until 07:00)", 07:20 → "No pushes yet today".
5. **PASS**: real sources with every flag on (digest + audience switched on for the test) make no `fetch` / `http(s).request|get` call;
   a source scan finds no HTTP or provider-client import in `services/today.ts` or `routes/today.ts`.
6. **PASS**: `/` and `/dashboard` land on `/today` (browser, both roles); the menu shows "Today" (desktop row + phone list);
   `Dashboard.vue` is gone; tsc + `build:admin` pass.
7. **PASS**: real browser (Playwright Chromium, headless), 1366 px and a 390 px same-origin iframe, ADMIN and PUBLISHER, all quiet (real
   backend, seeded pushes) and every row kind (the real `buildToday()` output from fixture sources, served in place of `/api/today`).
   No overflow anywhere in the 390 px frame, including inside `overflow:hidden` boxes; phone buttons 44 px tall. Screenshots in
   `docs/briefs/2026-12-03-today-screen.shots/` (`{admin,publisher}-{quiet,every-row}-{1366,390}.png`, `admin-failed-check-1366.png`).
   Guide: printed to PDF and pages 1–6 read (cover v2.44, TOC, roles + menu tip, daily routine, the new §5).

## Who still calls `/api/metrics`
No admin screen does any more (the Dashboard was its only SPA caller). It stays, as the brief says. Callers left: the route itself (`src/routes/api.ts`), its tests (`admin.test.ts`, `metrics.test.ts`, `metricsWarmer.test.ts`), the warmer (`startMetricsWarmer`, in-process), and anyone with the bearer (curl / ops: `docs/BACKUPS.md` §restore step 6 reads its active-subscriber count; `scripts/import-izooto.ts` and `README.md` point to `subscribersBySource`). `admin/playwright.config.ts` still sets `METRICS_CACHE_TTL_MS=0` with a comment about the dashboard; harmless, left alone.

## Deviations and choices (none change the design's intent)
- **Digest approval before the send time.** `digestStatus().attention` raises `awaiting_approval` only once the send time has passed.
  The wireframe's first row ("…waiting for approval. Sends at 09:00 once approved; unsent by 17:00 it is skipped.") is earlier, so
  Today adds that row from the same payload (`today.approval === 'PENDING'`, built, in flight, live + approval required). It is not
  a second status rule, but it reads the payload's fields; planning may prefer to move it into `digestAttention()`.
- **Premium group count is in stories, not pairs** ("4 Premium group stories waiting"). The list counts articles; "pairs" would be a guess.
- **"Stopped" social pages** (login rejected / policy block / channel refused) are red rows. The design lists failing / held / paused;
  stopped is the same status function's fourth state and needs a person.
- **Rows with no button:** backup (no screen for it; the sentence says to check the job in Railway), a PUBLISHER's paused page (per
  §1.4), and the "Couldn't check" rows of the social-pages and social-post-count checks (no single screen).
- **Calm line with notes:** when only muted notes (paused pages) remain, the calm line still shows, with the notes under it. Otherwise a
  page paused for a week would hide "Nothing needs you" all week.
- **Audience rows:** breaker open = red; readers Mailercloud refused **in the last 24 h** (`errors24h.writerFatal`) = navy. Not the
  standing refused totals (the 79 permanent refusals would make a row forever).
- **"So far today" Pushes** shows "latest reached N" (the newest push's delivered count), not the wireframe's "(3,011 reach each)".
- **Removed `InfoTip.vue` too**: only `Dashboard.vue` and `MetricCard.vue` used it.
- **Small shared extractions** (to avoid second copies): `backupStatus()` in backup.ts (used by `/api/backup-status` + Today) and
  `PENDING_REVIEW_WHERE` / `pendingReviewCount()` in the new `services/reviewQueue.ts` (used by `/api/review` + Today). The report-email
  "failed" rule (`failed > 0 || error`) is still also written in `Reports.vue` (client-side, as before); Today has the server copy.
- No flag, as the brief says.

## Worth remembering
- `src/routes/api.ts` is touched in two places (review list `where`, backup-status). The parallel build `prompt-second-chance` also edits
  api.ts. The hunks are small and far apart, so expect at most a trivial conflict.
- Dead CSS left in `admin/src/styles/app.css` (`.metric-grid`, `.metric`, `.funnel*`, `.metrics-grid`, `.metric-tile`; some may still
  be used by CampaignDetail): not removed, to keep the diff to the brief. Worth a tidy later.
- `README.md` still says the iZooto import shows on "the Dashboard's Subscriber sources table" (line ~332), and
  `admin/playwright.config.ts` has a comment about the dashboard. Neither is in this brief's file list; worth a one-line fix.
- `audienceCard('ADMIN')` builds the digest-notice list on each call (several queries). Today runs it for ADMINs only, once per load.
- The guide version is bumped to **2.44**. The parallel build also bumps it, so planning resolves the number.

## Clean-up
```sh
git worktree remove ../taxscan-push-worktrees/today-screen
dropdb taxscan_push_build_today-screen; dropdb taxscan_push_build_today-screen_shadow
git branch -D build/today-screen; git push origin --delete build/today-screen   # the second only if planning pushed it
```
