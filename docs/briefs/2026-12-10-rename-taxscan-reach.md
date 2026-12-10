# Brief: Rename the app "Taxscan Push" → "Taxscan Reach"

- **Date / name:** 2026-12-10-rename-taxscan-reach  →  branch `build/rename-taxscan-reach`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). UI items go to the `ui-developer` agent.

## Goal
Every name a person sees (staff, email recipients, phone Home Screen) says **Taxscan Reach** instead of
"Taxscan Push". Nothing technical that readers or integrations depend on changes.

## Why (owner's words)
> 10 Dec 2026: "I want to change the name of this application like we updated dashboard and others last time. This is
> not a mere push application any more. And when users set it on mobile, I wanted that name to appear or update."
> Name: "Taxscan Reach". On a "(formerly Taxscan Push)" note: "Update completely" (no transition note anywhere).

## Scope
**In (user-visible text only):**
- `admin/public/manifest.webmanifest`: `name` and `short_name` = `Taxscan Reach`; `description` reworded with the new name.
  **Keep `start_url` (`/admin/digests`), `scope` and icons exactly as they are and do NOT add an `id` field**: the app's
  identity defaults to `start_url`; changing it makes Android treat the install as a different app instead of
  updating the name on the Home Screen.
- `admin/index.html`: `<title>` → `Taxscan Reach — Admin`; `apple-mobile-web-app-title` → `Taxscan Reach`.
- Admin SPA: NavBar brand, Login, AcceptInvite, Guide heading, StaffPushCard + WhatsAppNudgeCard Home Screen hints,
  Reports share/footer lines (`Reports.vue` ×4), `ReportsAudience.vue`, `composables/audienceView.ts`.
- Server-sent text: invite email (`src/lib/email.ts`: subject + HTML + text), `src/lib/env.ts` default
  `EMAIL_FROM_NAME` → `Taxscan Reach`, `.env.example`, coverage-report email lines (`src/services/reports.ts`),
  digest alert emails (`src/services/digest/alerts.ts`), social alert emails (facebook/linkedin/telegram workers,
  `linkedin/token.ts`, `social/pageAlerts.ts`).
- Admin guide `docs/Taxscan-Push-Admin-Guide.html`: every "Taxscan Push" → "Taxscan Reach"; version → **2.48** with a
  one-line change note; add a short note in the phone/Home Screen section: Android updates the name by itself within
  a day or two; on iPhone delete the icon and add it again from Safari, then switch the digest alerts back on (Digests card).
- `public/index.html` demo page title.
- Tests that assert the old wording (e.g. `src/__tests__/linkedinAcademy.test.ts` lines ~576/600) updated to the new wording.

**Out (do not change):**
- The domain `push.taxscan.in`, every URL/route/path, `public/taxscan-push.js`, `public/sw.js`, `/admin/sw-staff.js`
  behaviour, the guide's FILE name (`docs/Taxscan-Push-Admin-Guide.html` is served by path in `src/routes/api.ts`),
  cookie name `tx_push_session`, localStorage keys (`tsp.*`, `txn_push_*`), DB/table/enum names, env var NAMES,
  package names, repo name, log prefixes, UTM values, Mailercloud campaign names (`TS-DIGEST-…`).
- The **Push** menu section and words that describe push notifications as a feature ("push", "Push now", etc.).
- Reader-facing soft-prompt text on taxscan.in (it never says "Taxscan Push").
- The record files (CLAUDE.md, NEXT_STEP.md, KNOWN_ISSUES.md, memory) — planning updates them.
- Code comments may stay; change one only if it is shown to a person.

## Acceptance tests
Each one must PASS in the REPORT.
1. `grep -rn "Taxscan Push" admin/ src/ public/ .env.example docs/Taxscan-Push-Admin-Guide.html` (excluding
   node_modules/dist) finds only code comments, each listed in the REPORT with a reason.
2. Served `/manifest.webmanifest` has `name` + `short_name` "Taxscan Reach", the same `start_url`, `scope`, icons as
   before, and no `id` key (show the diff).
3. A test asserts the invite email subject/body say "Taxscan Reach" and `env.email.fromName` defaults to "Taxscan Reach"
   when `EMAIL_FROM_NAME` is unset.
4. Browser check (local): NavBar, tab title, Login and AcceptInvite show "Taxscan Reach" at desktop and ≤720 px;
   screenshots in `docs/briefs/2026-12-10-rename-taxscan-reach.shots/`.
5. Reports share card / image footer and Audience share card read "Taxscan Reach" (screenshot one).
6. Guide shows Version 2.48 and the Home Screen note.
7. tsc, lint, the touched area tests and the full suite pass.

## Files
- See Scope; plus tests that check wording.

## Constraints
- Flag: none (text-only rename; owner asked for a complete switch).
- Migrations: none.
- Full suite: yes — touches `src/lib/env.ts` (config/env).
- Docs that ship with it: admin guide v2.48.
- After deploy (planning/owner, not the build): Railway `EMAIL_FROM_NAME` is set to "Taxscan Push" in prod and
  overrides the default → owner sets it to "Taxscan Reach". Say so in the REPORT's switch-on notes.

## Context the builder needs
- The Dashboard → Today change (brief `2026-12-03-today-screen`) is the precedent for a UI-wide relabel.
- iOS reads `apple-mobile-web-app-title` at "Add to Home Screen" only; Android Chrome re-reads the manifest and updates
  `name`/`short_name` for an installed app whose identity (start_url / id) is unchanged.

## Follow-up 1 (owner, 10 Dec): clearer WhatsApp names
> "Under the menu Social (owner corrected from Push), the item 'Whatsapp' is actually Taxscan Channel in Whatsapp. The naming is confusing. Similarly,
> 'Premium group' is actually Whatsapp Premium Group."

Text only, same branch and REPORT:
- Menu (`admin/src/composables/useNavSections.ts`): `WhatsApp` → **WhatsApp Channel**; `Premium group` → **WhatsApp Premium Group**.
  Check the tab row still fits at desktop widths and on phones (≤720 px); screenshot both.
- Screen headings: `WhatsApp.vue` heading → "WhatsApp Channel" (Taxscan's WhatsApp channel); `WhatsAppPremium.vue` heading
  "WhatsApp · Premium group" → "WhatsApp Premium Group"; its 404 message wording to match.
- Today screen (`src/services/today.ts` ~162/275): labels "Premium group" / "Open Premium group" / "Open WhatsApp" →
  "WhatsApp Premium Group" / "Open WhatsApp Premium Group" / "Open WhatsApp Channel".
- Campaigns Channels mark (`Campaigns.vue` ~198) "WhatsApp" → "WhatsApp Channel" (that mark means the channel).
- Guide: same names wherever these two screens are named.
- Out: routes (`/whatsapp`, `/whatsapp-premium`), flags, UTMs (`whatsapp-channel`, `whatsapp-premium`), tables.
- Acceptance: 8. menu, both headings and Today show the new names (screenshots); tests asserting the old labels updated.
