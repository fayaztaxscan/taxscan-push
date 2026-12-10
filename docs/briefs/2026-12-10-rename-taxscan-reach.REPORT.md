# REPORT: rename-taxscan-reach (+ Follow-up 1)

- **Branch:** `build/rename-taxscan-reach` (base `origin/develop` 0251b1b; Follow-up 1 read from daafcfb)
- **Code commit:** `2aeb14e` — screenshots ride in this report commit.

## Files changed
- `admin/public/manifest.webmanifest` — `name`, `short_name`, `description` → Taxscan Reach; `start_url`, `scope`, icons untouched, no `id`.
- `admin/index.html` — `<title>Taxscan Reach — Admin</title>`, `apple-mobile-web-app-title` = Taxscan Reach.
- `admin/src/components/NavBar.vue` — brand.
- `admin/src/views/Login.vue` — h1 "Taxscan Reach admin".
- `admin/src/views/AcceptInvite.vue` — "You're joining Taxscan Reach".
- `admin/src/views/Guide.vue` — iframe title.
- `admin/src/components/StaffPushCard.vue`, `WhatsAppNudgeCard.vue` — Home Screen hints.
- `admin/src/views/Reports.vue` — 3 share-card footers + the report footer.
- `admin/src/components/ReportsAudience.vue` — report title; `admin/src/composables/audienceView.ts` — Audience share footer.
- `src/lib/email.ts` — invite subject, HTML, text.
- `src/lib/env.ts` — `EMAIL_FROM_NAME` default → Taxscan Reach; `.env.example` likewise.
- `src/services/reports.ts` — coverage email lines; `src/services/digest/alerts.ts` — digest alert footer.
- `src/services/{facebook,telegram,linkedin}/worker.ts`, `linkedin/token.ts`, `social/pageAlerts.ts` — social alert email text.
- `public/index.html` — demo page title.
- `docs/Taxscan-Push-Admin-Guide.html` — every Taxscan Push → Taxscan Reach; v2.48, dated 10 Dec, one-line change note under the cover meta; new box "The Home Screen name" in section 9 (Android picks it up in a day or two; iPhone: delete icon, re-add from Safari, switch digest alerts back on). Follow-up 1 names in the menu description (§2), Today table, screens table, §11 headings/text.
- **Follow-up 1:** `admin/src/composables/useNavSections.ts` (tabs "WhatsApp Channel", "WhatsApp Premium Group"); `WhatsApp.vue` heading; `WhatsAppPremium.vue` heading + 404 text "The WhatsApp Premium Group list is switched off."; `Campaigns.vue` Channels help text + the 4 tooltips on the WA mark (the mark glyph itself stays `WA ✓/–/…`); `src/services/today.ts` labels ("Open WhatsApp Channel", "Open WhatsApp Premium Group", line text "WhatsApp Channel posts … · WhatsApp Premium Group stories waiting").
- Tests: new `src/__tests__/appName.test.ts`; `linkedinAcademy.test.ts` and `today.test.ts` updated to the new wording.

## Migrations / flags
None. No env names changed (only the default value of `EMAIL_FROM_NAME`).

## Test results (verbatim)
- tsc: `npx tsc -p tsconfig.json --noEmit` — no output (exit 0)
- lint: `eslint "src/**/*.ts"` — no findings
- build:admin (ui-developer, after Follow-up 1): `✓ built in 2.80s`
- new test: `appName.test.ts` — `Tests: 3 passed, 3 total`
- area tests: `today.test.ts` — `Tests: 15 passed, 15 total`; `adminLoginFeatures.test.ts` + `audienceView.test.ts` — `Tests: 45 passed, 45 total`
- **full suite (ran: `src/lib/env.ts` = config/env, and the brief says Full suite: yes)**, on a freshly re-created build DB:
  `Test Suites: 136 passed, 136 total` / `Tests: 3414 passed, 3414 total`

## Acceptance tests
1. **PASS.** `grep -rn "Taxscan Push" admin/ src/ public/ .env.example docs/Taxscan-Push-Admin-Guide.html` (no node_modules/dist) finds only:
   - `src/__tests__/appName.test.ts:2,10,20` — test header comment, test name, and the `not.toContain('Taxscan Push')` assertion itself.
   - `public/admin/sw-staff.js:1` — file header comment; never shown to a person (notification text comes from the payload).
2. **PASS.** Served manifest saved as `.shots/manifest-served.json`: name/short_name "Taxscan Reach", same `start_url` `/admin/digests`, `scope` `/admin/`, icons, no `id`. Diff:
   ```
   -  "name": "Taxscan Push",
   -  "short_name": "Taxscan Push",
   -  "description": "Taxscan Push admin. Added to the Home Screen, …",
   +  "name": "Taxscan Reach",
   +  "short_name": "Taxscan Reach",
   +  "description": "Taxscan Reach admin. Added to the Home Screen, …",
   ```
   Note: it is served at **`/admin/manifest.webmanifest`** (static `admin/dist`, `src/app.ts:169`); `/manifest.webmanifest` 404s — the brief's path was off, the file is the same.
3. **PASS.** `appName.test.ts`: invite subject/HTML/text say Taxscan Reach and never Taxscan Push; `env.email.fromName` = "Taxscan Reach" with `EMAIL_FROM_NAME` unset; an explicit value still wins.
4. **PASS.** `navbar-{desktop,375}.png`, `login-{desktop,375}.png`, `accept-invite-{desktop,375}.png`. Tab title is not in a headless shot; `document.title` read "Taxscan Reach — Admin" on every page at both widths.
5. **PASS.** `reports-share-card-weekly.png`, `reports-weekly-footer.png` ("Taxscan Reach · coverage report · …"), `reports-share-card-audience.png` ("Taxscan Reach · push audience · …"). Share cards live off-screen; a shot-only style moved them into view. The PNG export (html-to-image) itself was not exercised.
6. **PASS.** `guide-version.png` (Version 2.48), `guide-home-screen-name.png`.
7. **PASS.** See test results.
8. **PASS (Follow-up 1).** `menu-social-desktop.png`, `menu-social-1024.png`, `menu-social-375.png`, `menu-social-375-premium-current.png`, `menu-social-375-open.png`, `whatsapp-channel-heading.png`, `whatsapp-premium-heading.png`, `today-whatsapp-row.png`. No admin test asserted the old labels; `today.test.ts` did and was updated.
   **Fit:** fits at 1280 and 1024. At 375 px the tab row needs 398 px, so "WhatsApp Premium Group" is cut at the right edge until swiped (the row is already a sideways-scroll box and auto-scrolls the current tab into view, second 375 shot). In prod Social also carries LinkedIn/Facebook/Telegram, so it scrolled at 375 before this change too. No CSS changed.

## Agents run
- `ui-developer` (one at a time): admin SPA text, manifest, build/lint, real-browser check (headless Chromium via admin's playwright, 1280 + 375 px real viewports, local server on the build DB, SEND_MODE=dry, mock sender) and all screenshots; then the Follow-up 1 admin part.

## Deviations
- The guide's change note is one line in the cover meta (the guide has no change log); it names only the new name, per "update completely".
- Today's `thing` text and its line say "WhatsApp Channel …" (capital C) for consistency with the new tab name.

## Worth remembering
- Staff WhatsApp nudge notification is still titled "WhatsApp: N posts waiting" (server text, asserted by `whatsappNudge`/`whatsappAllPushes` tests) — out of this brief; candidate if the owner wants the Channel name there too.
- Comments in `router.ts` / `WhatsAppPremium.vue` / `src/routes/whatsapp.ts` still say "Premium group" (never shown).

## Switch-on notes (planning / owner, after deploy)
- Railway `EMAIL_FROM_NAME` is set to "Taxscan Push" in prod and overrides the new default → owner sets it to **Taxscan Reach** (`railway variable set EMAIL_FROM_NAME="Taxscan Reach" -s taxscan-push`, then redeploy).
- iPhone/iPad Home Screen icons keep the old name until re-added (guide §9 explains); Android updates by itself.

## Clean-up
```sh
git worktree remove ../taxscan-push-worktrees/rename-taxscan-reach
dropdb taxscan_push_build_rename-taxscan-reach; dropdb taxscan_push_build_rename-taxscan-reach_shadow
git branch -D build/rename-taxscan-reach; git push origin --delete build/rename-taxscan-reach
```
