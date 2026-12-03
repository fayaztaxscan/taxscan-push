# Report: Reports → Audience tab

Brief: `docs/briefs/2026-12-03-reports-audience.md` (design `docs/design/2026-12-03-audience-and-today.md` §2–§3).
Branch: `build/reports-audience`. Code commit **`0792d0f`**, on top of `origin/develop` **`e670cac`** (this branch was rebased onto it before pushing; it was first built on `ad7b547`). No migration, no flag, no new dependency.

## Files changed

Server
- `src/services/audienceReport.ts` (new) — the whole data rule in one place: columns (weeks / months / a custom range), day figures (stored snapshot where one exists, a reconstruction before it), the roll-up per column, the rows, the headline, the prompt versions, the 60 s cache. Reads the snapshot only through `listSnapshots()`, click rate and delivery only through `campaignStats()`.
- `src/routes/api.ts` — `GET /api/reports/audience` (`requireBearerOrUser()`), 37 lines, next to `/backup-status`.
- `src/__tests__/audienceReport.test.ts` (new, 63 tests).

Admin
- `admin/src/components/ReportsAudience.vue` (new) — the whole tab (own fetch through `useApi`, the Weeks | Months | Custom… switch, states, headline, charts, caveats, table, footnote, share card).
- `admin/src/components/AudienceLineChart.vue`, `AudienceFlowChart.vue`, `AudienceGrantsChart.vue` (new) — hand-written SVG, no chart library; `AudienceTip.vue` (fixed-position tooltip clamped to the viewport), `AudienceStickyAxis.vue` (pins the y-axis on phones while a chart scrolls sideways).
- `admin/src/composables/audienceView.ts` (new) — the pure logic: `rowChange`, `fmtChange`, `changeTone`, `buildModel`, `headlineView`, axes, estimate spans, `buildShareCard`. **Every "vs previous" figure goes through `rowChange(row, payload.compare)` and nothing else.**
- `admin/src/composables/useShareImage.ts` (new) — Download / Copy / Share.
- `admin/src/views/Reports.vue` — **+11 / −5, nothing else**: imports the component; `Period` gains `'audience'`; `load()` returns at once for it; a sixth tab button; the weekly `.report-actions` block gets `v-if="period !== 'audience'"`; `<ReportsAudience v-if="period === 'audience'" />` before the existing v-if chain (whose first `v-if` became `v-else-if`); the phone `.seg` grid goes from 5 to 6 columns.
- `src/__tests__/audienceView.test.ts` (new, 29 tests) — the admin logic is tested here, where the repo already tests admin composables.

Docs
- `docs/Taxscan-Push-Admin-Guide.html` — new subsection **"The Audience tab — how many people receive our notifications"** (under Surfaces), one FAQ ("why is Dropped by the browser so much bigger than Unsubscribed?"), the Reports tab table now lists six tabs, the Today "where did the numbers go" box now points at Audience, the test-email note, the contents line. **Version 2.45 → 2.46** (both places; develop was already 2.45 when I rebased, the one conflict was in the Today box and keeps both paragraphs).
- `docs/briefs/2026-12-03-reports-audience.shots/` — 8 key PNGs and `seed.mjs` (see Test results; trimmed from 36 PNGs in follow-up 1).

## Migrations

None.

## Flags / env

None added. The second-chance marker reads `env.softPrompt.secondChance` (`SOFT_PROMPT_SECOND_CHANCE`, which develop now has).

## What it does (so the record can state it)

- `GET /api/reports/audience`: `?mode=weeks|months` (default weeks; the last 12 periods since the first subscriber, at most 18) or `?from&to` (≤ 400 days, validated by `customSurfacesWindow` through `rangePeriods`; 400 `bad_range`; an unknown mode is 400 `bad_mode`). In-process cache 60 s (`REPORTS_CACHE_TTL_MS`, 0 under test), keyed by portal + IST day + mode / range, so a day change never serves yesterday's body. A portal with no subscriber answers `{ready:false, message:"Audience figures aren't ready yet."}`.
- Response: `{ready, mode, columns[{key,label,start,end,days,partial,estimate,partlyEstimate}], compare{current,base}, headline, rows[], grantsDaily[], promptVersions[], snapshotFrom, dataFrom, dataThrough, generatedAt}`. **`compare` is indexes into `columns`; the client never infers current / base.** Weeks and months run oldest → newest; a custom range returns exactly two columns, chosen span first and the equally long span before it second (`compare` `{0,1}`), and the screen shows them in time order.
- A day with a `SubscriberDailySnapshot` row is exact (stored values, `active: null` stays null); every other day is reconstructed from events and rows and is an `estimate`. A column is `estimate` if any covered day is, `partlyEstimate` if it mixes both. Counts and `groupBy` only: no per-subscriber loop, no write, no outside call.
- Rows: Active subscribers (last non-null day of the period, with its day), Gained (New people (prompt) / Returning browsers / Address renewed / Other), Lost (Unsubscribed / Dropped by the browser), Net change, Notifications sent, Click rate, Delivery. "No covered day" and "no sends" are `null` ("—"), never 0.
- Prompt grants per IST day (`PROMPT_ACCEPTED`), `null` before 15 Oct ("not measured"); versions v1 (15 Oct), v2 (22 Oct), Real scroll (3 Nov), and **Second chance** when `env.softPrompt.secondChance` is on and a card with `chance:'second'` has actually been shown (the version starts at the first such card).

## Test results

Commands (no full suite, as the brief says): `tsc -p tsconfig.json --noEmit` 0; `npm run lint` 0; `cd admin && npm run build` (vue-tsc + vite) OK; area tests at `--maxWorkers=2`:

```
Test Suites: 10 passed, 10 total
Tests:       253 passed, 253 total
```
(files: `audienceReport` 63, `audienceView` 29, `reports`, `readsReport`, `reportScheduler`, `subscriberSnapshot`, `surfacesReport`, `metrics`, `metricsRecentCampaigns`, `softPrompt`). Run on the rebased tree.

**Acceptance**
1. Snapshot days use the stored values, earlier days `estimate:true`, the straddling week `partlyEstimate` — **PASS** (`acceptance 1` ×3 in `audienceReport.test.ts`; one of the fixture's events disagrees with its stored row on purpose, and the stored row must win).
2. lost 5 / unsubscribed 2 → "Dropped by the browser 3", "Unsubscribed 2", total 5 — **PASS** (a one-day range, and the 23 Nov week: 11 = 4 + 7; the clamp never goes negative).
3. A null `active` is "—", never 0; the headline uses the last non-null active — **PASS** (the late 2 Dec row: cell null, headline `active:null, change:null`; the week shows 1 Dec's figure with its day).
4. `compare` correct in weeks, months and custom, never inverted — **PASS** (server: `comparePair` for all modes, the weeks answer and a range answer agree on the same week, +4 not −4; admin: `rowChange` tested in both column orders and the Δ sign confirmed in the browser in Weeks, Months and Custom both ways).
5. A custom range > 400 days or from > to is 400; the cache returns the same body within 60 s — **PASS** (route tests for over-long, reversed, malformed, future, missing `to`; `generatedAt` identical at +59 s, fresh at +61 s, even after the data changed; one entry per mode/range; rolls over at midnight).
6. Click rate equals `campaignStats()` for the same campaigns; no new per-campaign Event query — **PASS** (rolled-up campaign included; a source-scan test: no `'SENT'/'CLICKED'/'FAILED'`, no `rolled*`, no `campaignId`, no `subscriberDailySnapshot`, no write, no `fetch`/`http`).
7. Real browser, 1366 px and a 390 px same-origin iframe: weeks, months, custom, share image, no clipping — **PASS** (ui-developer, headless Chromium; 36 screenshots were taken and 8 are kept in `…reports-audience.shots/` after follow-up 1; I looked at weeks desktop + phone, custom ("fall") desktop and the share cards myself). Also 768 / 1024 px, a true 390 px touch-emulated page, 320 / 360 px tabs, empty / quiet / error states, a PUBLISHER login, and 9 tooltip positions at the extremes — all inside the viewport. Not verified: the real iOS / Android share sheet, the clipboard copy, and Safari (headless Chromium only).

**Mutation checks of my own tests:** 33 mutants of the service and route (overlay, compare, week / month boundaries, reconstruction, buckets, split, net, null handling, headline, versions, IST offsets, portal filters, cache key / expiry, second-chance, route validation): 33 killed after two fixes (one survivor, an off-by-one in the `partial` flag, led to two boundary tests; four invalid mutants were rewritten). The two second-chance mutants were re-run after the switch to `env`. For the admin logic, 7 mutants of `rowChange` / `displayOrder` / `buildShareCard`: all killed; one survivor (the percent Δ taken between the figures as shown) led to a new test where the rounded and unrounded readings disagree.

**Leftovers:** the build DB is empty (0 subscribers / events / campaigns / snapshots); the tests clean up their own rows in a unique portal, so they don't touch the shared counts that broke CI earlier.

## Agents run

One `ui-developer` (about 42 minutes; Reports.vue changes, the component, charts, the share card, `audienceView.test.ts`, the seed script, the browser checks and screenshots). No other agent. One browser at a time; the Chrome helpers on this Mac belong to the user's own Chrome.

## Deviations / judgement calls

1. **Custom range = two columns** (chosen span + the equally long span before it, as Surfaces does), not a weekly series; the grants chart in custom mode shows the chosen span only. The brief's "compare against the equally long span before" read that way.
2. **Data runs through yesterday IST** (`dataThrough`), so the current week / month is always `partial` and today is never in a figure. Snapshot rows dated after `now` are ignored.
3. **Months** show only months since the first subscriber (Jun–Dec 2026 on prod = 7 columns), weeks show 12.
4. **Headline** uses the `compare.current` column (the last complete period), plus a "since {first column}" line (null in custom mode, and "no count before …" when the first column starts at the first subscriber).
5. Two rows beyond the brief's list: **Notifications sent** (`pushes`) and **Delivery**, from the same `campaignStats()` call; and `asOf` on the Active row.
6. `lostUnsubscribed = min(unsubscribed, lost)`, `lostDropped = max(0, lost − unsubscribed)`, so the two always add up to Lost (an unsubscribe event can outnumber a day's expired rows).
7. **Second-chance marker is data-derived** (the first `PROMPT_SHOWN` with `meta.chance='second'` since 3 Dec), not a stored switch-on time — nothing stores one. The record says the flag went ON at 11:35:54Z on 3 Dec; the line appears on the chart as soon as a card has been shown.
8. **Prompt grants are site-wide** (`PROMPT_ACCEPTED` events have no portal).
9. UI: the **phone table is a sticky-label sideways-scrolling matrix**, not `class="stack"` cards (a 12-column time series cannot become one card per row); the gained / lost box and the table open scrolled to the newest column; below ~1100 px the charts and the table scroll as one block (minimum column 62 px); `.heat` / `.seg` styles and the share logic are **duplicated in the new component** rather than widening Reports.vue; the share card shows Gained and Lost as two secondary items (no "·"); a percent Δ is taken between the figures as shown ("▲ 0.1 pts", never "flat" for 7.3% → 7.4%); Click rate and Delivery Δ colour follows direction (up = good).
10. `audienceView.test.ts` lives in `src/__tests__` (admin logic is tested there already); it imports the admin composable.

## Worth remembering

- **On prod, until the nightly snapshot has run for a while, every column is an estimate** (hatched, "estimate" badge on the headline): the first snapshot row is 4 Dec 00:05 IST. The "exact from …" label will say 4 Dec. I had no prod access, so the real figures (the 21 Oct mass expiry as a red spike, the active line) are **not checked against prod**; the local seed reproduces the shape.
- The reconstruction reads SUBSCRIBED / UNSUBSCRIBED / PROMPT_ACCEPTED, which `eventRetention` never purges (~45k rows), plus Subscriber counts by day — cheap; Click rate goes through `campaignStats()` so rolled-up campaigns count.
- The server writes the earlier span of a one-day range as "Previous 1 days"; the client tidies it to "Previous 1 day". The server label could be fixed too (not done: out of scope).
- **PR #126 (`autoPrompt:false`)**: the version markers do not know whether the CMS has turned the automatic card off; if it does, the grants chart still draws its "Real scroll" average over days when no automatic card was shown. A marker for that would need a stored switch-on time (none exists).
- After re-seeding a DB wait 60 s, or the cache serves the old body.
- `seed.mjs` (`full|quiet|empty|delete|users|summary`) refuses a non-localhost `DATABASE_URL` and seeds relative to the real today. `delete` can't remove the two local test users (the audit log is append-only): they stay in the local build DB as deactivated rows; `seed.mjs users` reactivates them. They die with the DB (`dropdb` below).
- The shots folder was 6.8 MB (36 PNGs) and is now 1.8 MB (8 PNGs, follow-up 1).

## Follow-up 1 (planner request, same branch)

- **Share card:** "Where this week's gains came from" now lists **all four sources in the legend's fixed order — New people (prompt), Returning browsers, Address renewed, Other** — never trimmed to the top 3 and never re-sorted by size; a zero reads **0**, a source with no figure at all reads "—". The figures still come from `compare.current` (so a custom range reads the chosen span, not the last column). The server's `rows[].label` wins; each source also has a plain fallback name so a payload without source rows still shows four named rows. Change is in `admin/src/composables/audienceView.ts` (`buildShareCard`, `GAIN_SERIES.name`); nothing else.
- **Tests:** `audienceView.test.ts` 29 → 35. The existing weeks test now expects the four rows in order (12 / 90 / 15 / 3); six new tests: New people first even when smallest, all zeros show as 0 (none dropped), fixed order whatever the sizes, a null figure reads "—" and is still listed, a payload with no source rows still lists four plain names, custom range reads index 0. Mutation-checked: 6 mutants (the old top-3 sort + slice, zeros dropped, all four but sorted by size, reads `compare.base`, fallback name removed, null shown as 0) — all killed.
- **Screenshots:** `share-card-weeks.png` regenerated from the current code (four rows: 18 / 101 / 28 / 21, New people first). The folder is trimmed to 8 PNGs + `seed.mjs`: weeks / months / custom desktop, phone weeks, share card, one tooltip (tall loss column), empty, error (1.8 MB). The other 28 were removed; the old custom / months share cards went with them (they showed the top-3 list).
- **Guide:** the share-image sentence in the Audience section now says all four sources, New people first, zeros as 0. Still v2.46 (same unreleased feature).
- **Checks:** `tsc` 0, lint 0, `audienceView` 35 passed; the same ten area suites re-run: `Test Suites: 10 passed, 10 total` / `Tests: 259 passed, 259 total`; the admin build passes.

## Clean-up (planning session, after merge)

```sh
git worktree remove ../taxscan-push-worktrees/reports-audience
dropdb taxscan_push_build_reports-audience; dropdb taxscan_push_build_reports-audience_shadow
git branch -D build/reports-audience; git push origin --delete build/reports-audience
```
