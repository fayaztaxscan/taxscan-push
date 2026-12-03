# Brief: soft prompt: second chance after an ignored browser prompt, "times asked", alerts-button entry

- **Date / name:** 2026-12-03-prompt-second-chance  →  branch `build/prompt-second-chance`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). The card copy/look part goes to `ui-developer`.

## Goal
Three changes to the reader-facing soft prompt (`public/taxscan-push.js`) and its tracking, each behind
`/api/config`. (1) A reader who tapped **Allow** on our card but then closed or ignored the browser's own prompt
(`PROMPT_IGNORED`) is asked again after **1 day** instead of 7, with a "finish turning on alerts" line. (2) Every prompt
event carries a coarse **times-asked** count (`1` / `2` / `3+`) for this browser, with no id. (3) A public SDK entry
point for the coming on-site "Get alerts" button opens our card at once (ignoring the 7-day wait), tracked as its own
trigger.

## Why (owner's words)
> 3 Dec 2026, "go with recommendation" on the audience review `docs/audience/2026-12-03-subscriber-growth.md`:
> rec 1 (second chance after 1 day for ignored browser prompts; 3 weeks before/after; stop if blocks > 20% of Allow taps
> or grants/day don't rise by ≥ 1), rec 2 (coarse times-asked count), rec 3 (alerts button: own funnel label, no 7-day
> wait), rec 4 (keep the 7-day wait otherwise), rec 5 (volume trial) NOT now.
> Evidence: 4 Nov–2 Dec, 287 Allow taps → 109 granted; 141 (49%) closed or ignored the browser prompt.

## Scope
**In:**
1. **Second chance** (flag `SOFT_PROMPT_SECOND_CHANCE`, served as `/api/config.promptSecondChance`, default off):
   - On `PROMPT_IGNORED` only (not BLOCKED, not our own No / × / Esc): store the dismissal with `until = now + 1 day` and
     `kind: 'ignored'` instead of `cfg.dismissDays`. Do this ONCE per browser: a second ignore falls back to the normal
     7 days (keep a small `secondChanceUsed` marker in the same storage).
   - The next card shown to that browser says above the buttons: "You tapped Allow last time but the browser didn't
     finish. One more tap turns alerts on." (final wording: ui-developer, ≤ 2 short lines, plain; the existing approved
     headline and volume copy stay unchanged). Its events carry `chance: 'second'`.
   - Flag off: behaviour exactly as today (7 days for every dismissal).
2. **Times asked** (no flag, always on): a per-browser counter in localStorage incremented on each `PROMPT_SHOWN`. Every
   prompt event's meta gets `asked: '1' | '2' | '3+'` (the count at the time of that card). No id, no timestamp list.
   Missing or unreadable storage = `'1'`.
3. **Alerts-button entry**: `window.TaxscanPush.openAlerts()` (keep the existing debug calls). It shows OUR soft card
   (never the native prompt directly; that hard rule stands), ignores the dismissal wait, and tracks
   `trigger: 'button'`. A reader whose permission is already `granted` gets nothing shown (resolves `'already_on'`);
   `denied` resolves `'blocked'` and shows nothing (the CMS page will explain how to unblock). Returns a Promise with
   `'shown' | 'already_on' | 'blocked' | 'unsupported'`. Document the call in `docs/` for the CMS (short section in the
   SDK doc or README).
4. **Tracking allow-list** (`src/routes/api.ts` ≈ 93): add `trigger` value `'button'`, new optional `chance:
   z.enum(['second'])`, new optional `asked: z.enum(['1','2','3+'])`. Unknown values still rejected (strict, as now).
5. **Funnel SQL** `scripts/sql/soft-prompt-funnel.sql`: add `asked` and `chance` breakdowns and the `button` trigger
   row; fill in the "SOFT_PROMPT_REAL_SCROLL switch date" placeholder: 2026-11-03T13:24:51Z.
6. Guide: one short paragraph on the second chance and the button entry, + version bump.

**Out (do not build):**
- No change to the 7-day wait for our own No / × / Esc, to quiet hours, push volume or the prompt's headline/volume copy.
- No native prompt without our card first.
- No browser id or fingerprint of any kind.
- No CMS page/button (the CMS builds that; we only provide `openAlerts()`).

## Acceptance tests
Each one must PASS in the REPORT.
1. Flag on: Allow → browser `default` → stored wait = 1 day with `kind:'ignored'`; the card returns after 1 day with
   the second-chance line and `chance:'second'` on its events; a second ignore → 7 days; BLOCKED → never shown again (as
   now).
2. Flag off: every dismissal is 7 days; no second-chance line; no `chance` field.
3. Our No / × / Esc → 7 days, flag on or off.
4. `asked` is `1`, `2`, then `3+` on the 1st/2nd/≥3rd cards for one browser; present on SHOWN, DECLINED, ALLOW_CLICKED,
   ACCEPTED, BLOCKED, IGNORED.
5. `openAlerts()`: shows the card inside a 7-day wait with `trigger:'button'`; granted → `'already_on'`, nothing shown;
   denied → `'blocked'`; no Notification/serviceWorker support → `'unsupported'`.
6. `/api/track` accepts the new values and rejects `trigger:'other'`, `asked:'4'`, `chance:'first'` with 400.
7. Existing SDK tests (variant, real-scroll, triggers, iZooto cleanup) pass unchanged.
8. Card checked in a real browser at 390 px and 1280 px with the second-chance line (screenshots), using the
   preview-without-polluting-prod approach (memory: soft-prompt preview rules).

## Files
- `public/taxscan-push.js`, `src/routes/api.ts` (config field + track schema), `src/lib/env.ts` (flag),
  `scripts/sql/soft-prompt-funnel.sql`, guide, the SDK/README doc section.
- Tests: the existing SDK test files (find `__taxscanPushTest__` users) + track route tests; new cases there.

## Constraints
- Flag: `SOFT_PROMPT_SECOND_CHANCE` default off (rec 1). Rec 2 and rec 3 need no flag (data-only / unused until the CMS
  calls it).
- Migrations: none (meta is JSON).
- Full suite: no. Area tests: SDK + track + config tests (`src/__tests__/*prompt*`, `*track*`, `*sdk*`, `*config*` as they
  exist).
- Docs: guide + SDK call doc.
- **How the SDK reaches taxscan.in:** check whether taxscan.in loads `taxscan-push.js` from push.taxscan.in or keeps a
  COPY (it keeps a copy of `sw.js`). If it's a copy, say so in the REPORT: the CMS must re-copy after release.
- Must not: send any new identifier, change `sw.js`, or change behaviour for already-subscribed browsers.

## Context the builder needs
- Dismissal storage: `loadDismissed` / `setDismissed` (`txn_push_dismissed`, `{until}`), ≈ line 114. Browser-step
  outcome ≈ line 400. `maybeShow` ≈ 546. Public object `window.TaxscanPush` ≈ 662.
- Config fields today: `promptVariant`, `promptRealScroll` (`src/routes/api.ts` ≈ 335).
- Judging (planning, not you): 3 weeks before vs after switch-on, grants/day + blocks/Allow taps from the funnel SQL.
