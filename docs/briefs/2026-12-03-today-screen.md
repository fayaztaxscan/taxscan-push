# Brief: "Today" landing screen (replaces the Dashboard)

- **Date / name:** 2026-12-03-today-screen  →  branch `build/today-screen`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). The screen goes to `ui-developer`.
- **Design (approved by the owner 3 Dec):** `docs/design/2026-12-03-audience-and-today.md` §1 (wireframes §1.2,
  elements §1.3, roles §1.4, moving off the Dashboard §1.5). Build §1 as drawn; this brief only fixes the details.

## Goal
Opening the admin lands on **Today**. It shows "Needs you" rows (one sentence and one button each) for anything that
needs a person now, then "So far today" (one line each: pushes + clicks, digest, social posts). When nothing needs
anyone it shows the calm line "Nothing needs you right now. Checked HH:MM IST." The old Dashboard is retired.

## Why (owner's words)
> 3 Dec 2026: "Can we relook at Push subscribers dashboard? It is not really helping in understanding any trends. Now I
> am not sure if that should be the landing page also." Then "go with recommendation" (landing = Today, trends →
> Reports → Audience, remove the old Dashboard once both are live) and "Yes to all" (failures ADMIN-only on Today).

## Scope
**In:**
1. **`GET /api/today`** (cookie session ADMIN or PUBLISHER; bearer allowed like other admin reads). It calls the
   existing services server-side and returns `{ attention: Row[], today: {...}, checks: {<name>: 'ok'|'failed'},
   checkedAt }`. Each check runs in its own try/catch: a failure becomes `checks.<name>='failed'` plus one navy row
   "Couldn't check <thing>. Open <screen>.", never a 500 for the whole call. **Postgres only on the request path**: no
   Mailercloud, LinkedIn, Facebook, Telegram, GA or CMS call. Rows per design §1.3:
   - Digest (awaiting approval / failed / skipped today): from the digest status service (`today`, `attention`).
   - Review queue count > 0.
   - Social pages failing / held (all staff); paused = a muted line, button only for ADMIN (§1.4); use the pages'
     existing status logic (`src/services/social/pageStatus.ts`), never a second copy.
   - WhatsApp channel rows to do today; **Premium group** to-do count (it exists now: `src/services/whatsapp/premium.ts`,
     flag `WHATSAPP_PREMIUM_ENABLED`), shown as the design's merged WhatsApp row.
   - ADMIN only: backup failed or older than 50 h; report email failed; audience writer refused / sync breaker.
   - A row's channel flag off → no row.
   - `today`: pushes sent today + clicks today via `campaignStats()` (the single rolled + live implementation; no
     per-campaign Event query anywhere else), digest sent counts today, social posts today per channel/page (POSTED
     count by IST day).
2. **`Today.vue`** at `/today` per the wireframes (desktop + ≤ 720 px phone). Colour edge: red = a person must act,
   amber = clears by itself, navy = work waiting (§1.2). Refresh on load, on the Refresh button and when the tab regains
   focus; **no polling**. The calm line is never shown while any check failed.
3. **Routing + menu:** `/` and `/dashboard` redirect to `/today`; the PUBLISHER fallbacks in `admin/src/router.ts` point
   at `today`; the top-row section "Dashboard" becomes "Today" (`useNavSections`), keeping the menu-sections pattern.
4. **Retire the Dashboard screen:** remove `Dashboard.vue` and any component only it uses (`MetricCard`, `FunnelStat`,
   `SparkLine`: check for other users first). **Keep `/api/metrics`** (other callers / the warmer); list in the REPORT
   who still calls it.
5. Guide: landing page section rewritten for Today; version bump. Check the printed pages.

**Out (do not build):**
- Reports → Audience (its own brief after the subscriber snapshot merges).
- No new alerts or emails. Today only shows what exists.
- No polling, no push notifications from Today.

## Acceptance tests
1. All quiet → `attention` empty, every check ok → calm line shown with the time.
2. One of each row kind (fixtures) → each appears once with the right colour, sentence and button target; a PUBLISHER
   doesn't see backup / report-email / audience rows; a paused page shows to a PUBLISHER without a button.
3. One service throws → that check `failed`, its navy "Couldn't check…" row, the rest intact, HTTP 200, no calm line.
4. Today's numbers: pushes + clicks equal `campaignStats()` for today's campaigns; social counts equal POSTED rows by IST
   day; quiet hours before the first push → "No pushes yet today (quiet hours until 07:00)".
5. A source scan / test shows `/api/today` makes no outbound HTTP call.
6. `/` and `/dashboard` land on `/today`; the menu shows "Today"; Dashboard.vue is gone; tsc + `build:admin` pass.
7. Real browser at 1366 px and in a 390 px same-origin iframe, as ADMIN and as PUBLISHER, with an all-quiet state and a
   state with every row kind (screenshots).

## Files
- `src/routes/today.ts` (new) + mount in `src/app.ts`; `src/services/today.ts` (new, gathers the checks).
- `admin/src/views/Today.vue` (new), `admin/src/router.ts`, `admin/src/composables/useNavSections.ts`, NavBar if needed;
  remove `admin/src/views/Dashboard.vue` (+ unused components).
- Guide HTML + version.
- Tests: `src/__tests__/today.test.ts` (new), admin e2e nav spec.

## Constraints
- Flag: none. It replaces a screen; rollback = revert. (Say if you see a reason for one.)
- Migrations: none.
- Full suite: **yes**, because it touches routing for every user and the shared metrics path.
- Must not: add a second implementation of any status (digest, pages, backup), query Event per campaign, or call an
  outside service on the request path.

## Context the builder needs
- Existing endpoints the design names (§1.3) show where each status lives. Reuse their service functions, not HTTP.
- Memory traps: `campaignStats()` is the single stats implementation; DB times are UTC (IST day bounds as in
  `src/services/whatsapp/queue.ts`); verify UI in a real browser, because tests passed once while deltas rendered inverted.
