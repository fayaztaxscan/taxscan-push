# Brief: Reports → Audience tab (subscriber trends)

- **Date / name:** 2026-12-03-reports-audience  →  branch `build/reports-audience`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). The screen goes to `ui-developer`.
- **Design (approved by the owner 3 Dec):** `docs/design/2026-12-03-audience-and-today.md` §2 (wireframes §2.1, gained/lost
  chart §2.2, chart choices §2.3, elements + server contract §2.4) and §3. Build §2 as drawn. This brief fixes the details
  and corrects the design where the shipped snapshot table differs from it.

## Goal
A new **Audience** tab on Reports answers "is our push audience growing or shrinking, and why?":
- a headline (active subscribers + change vs the previous period);
- the active line;
- gained vs lost on one axis (gains up by source, losses down, net dot);
- prompt grants per day with the prompt-version dates marked;
- a week-by-week table with exact figures and a Δ;
- a share image.

Exact figures come from `SubscriberDailySnapshot` (live since 3 Dec). Every earlier day is a reconstruction and is
drawn and labelled as an estimate.

## Why (owner's words)
> 3 Dec 2026: "Can we relook at Push subscribers dashboard? It is not really helping in understanding any trends." Then
> "go with recommendation" (trends → Reports → Audience; Today becomes the landing page) and "Yes to all" (snapshot first;
> headline = active + net change, all sources in the bar, soft prompt named as "new people").

## Scope
**In:**
1. **`GET /api/reports/audience`** (`requireBearerOrUser()`, like the other report routes in `src/routes/api.ts`), with a
   60 s cache like `/api/reports`:
   - `?mode=weeks|months`: the last 12 periods since go-live (≤ 18), the current period flagged `partial`.
   - `?from&to`: ≤ 400 days, compared against the equally long span before it. Validate like
     `customSurfacesWindow` and refuse with 400.
   - Response: `{ columns[{label,start,end,partial,estimate}], compare:{current,base}, rows, grantsDaily[],
     promptVersions[], snapshotFrom, dataThrough }`. **The client uses the server's `compare`**, never its own column
     inference (the Surfaces inversion lesson).
2. **Data rules** (one service, e.g. `src/services/audienceReport.ts`):
   - **Snapshot days** (`listSnapshots()` in `src/services/subscriberSnapshot.ts`, the single reader): use the stored
     values. A null `active` (late row) counts as no data, never 0.
   - **Days before `SUBSCRIBER_SNAPSHOT_FROM`** (reconstruction, `estimate: true`):
     - gains = `SUBSCRIBED` events by `meta.source`, IST day (kept by event retention since 1 Jun);
     - lost = `Subscriber` EXPIRED by `updatedAt` day;
     - unsubscribed = `UNSUBSCRIBED` events;
     - active at a day's end = rows created by then minus rows expired by then.
     Counts and groupBy only; never a per-subscriber loop.
   - **Corrections to the design:** the table has separate columns (`gainedRecapture`, `gainedSoftPrompt`,
     `gainedRotation`, `gainedOther`, `lost`, `unsubscribed`), not a Json blob plus `expired`.
     - **`unsubscribed` is a SUBSET of `lost`** (build REPORT subscriber-daily-snapshot item 1). Losses are drawn and
       tabled as "Unsubscribed" plus "Dropped by the browser" (= lost − unsubscribed), never lost + unsubscribed.
   - Gain names on screen: soft prompt = **"New people (prompt)"** (the darkest slice); recapture = "Returning browsers";
     rotation = "Address renewed"; other = "Other".
   - Grants per day = `PROMPT_ACCEPTED` events by IST day.
     - Prompt versions are fixed in code: v1 until 2026-10-22T10:43:51Z, v2 from then, real-scroll from
       2026-11-03T13:24:51Z, plus second chance from its switch-on time if `SOFT_PROMPT_SECOND_CHANCE` is on.
     - The band before 15 Oct is labelled "not measured".
   - Click rate per period via `campaignStats()` over campaigns pushed in that period (the single rolled + live
     implementation; no new per-campaign Event query).
3. **Audience tab in Reports** per design §2.1–2.3. Put it in its own component; `Reports.vue` is already ~2,000 lines.
   - The gained/lost box must not clip inside its `overflow:hidden` frame.
   - The estimate span is dashed + hatched, and the caveats line goes once under the chart (design §2.4, last
     paragraph).
   - "—" = no data, distinct from 0.
   - Phone rules are the existing heat-table ones (sticky row labels).
4. **Share image** via the existing `ShareCard.vue` model (design §2.4): hero = active, delta vs previous period,
   "Gained N · Lost N", two top-3/5 lists.
5. Guide: an Audience section + version bump. Check the printed pages.

**Out (do not build):**
- Nothing on Today (separate brief), and no change to `/api/metrics`.
- No change to the snapshot job, its table or event retention.
- No new alerts or emails. No coverage-email section (later, if the owner asks).

## Acceptance tests
1. A fixture with snapshot days plus earlier event-only days → snapshot days use the stored values; earlier days are
   `estimate:true`; columns straddling the switch are marked partly estimated.
2. Losses: a day with lost=5, unsubscribed=2 shows "Dropped by the browser 3" and "Unsubscribed 2"; the total lost is 5.
3. A null `active` → that point is no data ("—" / gap), never 0. The headline uses the last non-null active.
4. `compare` is correct in weeks, months and custom mode (current vs base never inverted: test it).
5. Custom range > 400 days or `from > to` → 400. The cache returns the same body within 60 s.
6. Click rate equals `campaignStats()` for the same campaigns; a source scan shows no new per-campaign Event query.
7. Real browser at 1366 px and in a 390 px same-origin iframe: weeks, months and a custom range, plus the share image
   (screenshots). No clipping of the gained/lost box.

## Files
- `src/services/audienceReport.ts` (new), route in `src/routes/api.ts` beside `/reports/surfaces`.
- `admin/src/components/ReportsAudience.vue` (new; any chart sub-components beside it), a tab entry in
  `admin/src/views/Reports.vue`, `ShareCard.vue` use.
- Guide HTML + version.
- Tests: `src/__tests__/audienceReport.test.ts` (new), plus the reports route tests.

## Constraints
- Flag: none (a read-only report tab). Rollback = revert.
- Migrations: none.
- Full suite: no. Area tests: `reports*`, `subscriberSnapshot*`, `metrics*` (campaignStats), and the new tests. The CI run
  on develop is the Release check.
- Must not: write to any table, call an outside service on the request path, or add a second stats/snapshot reader.

## Context the builder needs
- DB times are UTC with no zone; use IST day bounds as in the snapshot service.
- On prod, the 21 Oct mass expiry (237 in a day) is real, not a bug; it should be visible as a red spike.
- Most "gained" is the same browsers re-registering. Rotation can count a browser in both gained and lost for a few days;
  these cancel in the net. That is why the headline is active + net change.
- Verify the UI in a real browser: tests once passed while deltas rendered inverted. One automation browser at a time on
  this Mac (`pgrep -fl "chrom|playwright"` before starting one).
