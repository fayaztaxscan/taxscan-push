# REPORT: forgot-password-email-code — "Forgot password?", "Email me a code", and "Show password" (Follow-up 1)

- **Branch:** `build/forgot-password-email-code` (base `origin/develop` a700fc0). **Code commit:** `bf60463`. The 55 screenshots ride in this report commit (`docs/briefs/2026-12-10-forgot-password-email-code.shots/`).
- **Full suite ran** (the brief asks for it; both the schema/migration and auth were touched).
- **Not built (out of scope, as instructed):** SMS/WhatsApp codes, TOTP, two-factor, any change to the CMS SSO flow, invite flow or admin reset.
- Follow-up 1 (Show password on every password field, no flag) is in the same branch and the same code commit.

## What was built
1. **Forgot password** (`AUTH_FORGOT_PASSWORD_ENABLED`, default off) — `POST /api/auth/forgot-password {email}`, `GET /api/auth/reset-password/check?token=`, `POST /api/auth/reset-password {token, password}` (`src/routes/emailAuth.ts`).
   - The request door answers **200 `{ok:true}` with the same body and about the same delay** for an unknown address, a closed account and an active one (every request door takes at least 300 ms; the e-mail is started before the answer and finished after it, so the provider's latency cannot tell the cases apart; the stranger path does the same hashing work). Only an ACTIVE user (and, with SSO on, one the CMS has not deactivated) is mailed.
   - Token = 32 random bytes (base64url); **only its SHA-256 is stored**; valid 30 min; single use; **one live token per user** (a new request deletes the unused ones, so the old link stops working).
   - Reset: the shared `passwordIssue` rule (a refused password leaves the link usable), then ONE transaction consumes the token (atomic `usedAt` guard — two requests with the same link at once: one gets in), sets the hash, clears `passwordResetRequired` and **deletes every session of that user**; then `createSession` + `setSessionCookie` (the same helpers `/login` uses) open a fresh session. The SPA lands on `/today`.
   - The check endpoint answers only `{status:'valid'|'expired'|'used'|'invalid'}`.
2. **Email me a code** (`AUTH_EMAIL_CODE_ENABLED`, default off) — `POST /api/auth/email-code {email}` (same non-enumerating 200), `POST /api/auth/email-code/verify {email, code}`.
   - Code = 6 digits from `crypto.randomInt`; **stored as HMAC-SHA256(session secret, user id + code)**; valid 10 min; single use (atomic); **5 wrong tries kill it** (counted atomically, so concurrent guesses cannot buy extra tries; the right code after the fifth wrong one is refused); a new code deletes the previous unused one.
   - Success = same session creation as `/login`, audit `LOGIN_SUCCESS {method:'email_code'}`, response body identical to `/login`'s (so `passwordResetRequired` sends the SPA into the first-login funnel); inactive users refused; with SSO on and `cmsActive === false` → 403 `cms_deactivated` like `/login`.
   - Wrong, expired, used, locked, malformed and unknown-address all answer the **one** message "That code didn't work. Check it or send a new one." (401). The server accepts "123 456" / "123-456".
3. **Limits (both doors, in memory):** per address ≤ 5 sends/hour (counted on a digest of the address, **whether or not it exists**), per client ≤ 20 sends/hour (`clientKey` = `requestClientIp`, never `req.ip`; each door counts its own), code and link checks ≤ 30 per client per 10 min → 429 `{error:'rate_limited', message:'Too many tries. Please wait a while and try again.'}`. A restart forgets the counts.
4. **Modes:** `SSO_MODE=sso_only` → all five endpoints 403 `sso_required` (the same body `/login` gives); a flag off → 404. `GET /api/auth/methods` now carries `forgotPassword` / `emailCode` (true only when the flag is on AND the mode is not `sso_only`).
5. **E-mails** (`src/lib/email.ts`, sender name from env = "Taxscan Reach"): reset — subject "Reset your Taxscan Reach password", the link, "valid for 30 minutes", "If you didn't ask for this, ignore this email — your password stays the same."; code — subject "Your Taxscan Reach sign-in code: 123456", the code in the body, "valid for 10 minutes", the same ignore line. HTML + text.
   - No sender configured → **503 `email_unavailable`** with a plain message on both doors; the boot line says so.
   - A provider error is logged `[auth] reset|code email not sent: <redacted, ≤200 chars>` (never the address, token, code or link), the person still gets the generic 200, and the audit row says `sent:false`; the Activity screen shows "(the email could not be sent)". That is where the lapsed-ElasticEmail-plan trap becomes visible.
6. **Audit:** `PASSWORD_RESET_REQUESTED {sent}`, `PASSWORD_RESET_COMPLETED`, `LOGIN_CODE_SENT {sent}`, `LOGIN_CODE_FAILED {reason: wrong|expired|used|locked}` (+ `tries` on a wrong one), `LOGIN_SUCCESS {method: 'email_code'|'reset_link'}`. User id (and IP in the existing column) only — **never the code, token, link or address** (the new `LOGIN_SUCCESS` rows also leave out the `email` the password door still puts there). Activity: the four actions are in the filter, with plain sentences.
7. **Storage:** additive migration — `PasswordResetToken`, `LoginCode` (FK cascade), four `AuditAction` values. Rows older than 7 days are deleted on the existing audit sweeper's 03:00 IST tick (`sweepAuthTokens`). Not in the R2 backup.
8. **Boot lines:** `[auth] forgot password on|off`, `[auth] email code on|off`, with `(email unavailable: no sender configured)` or `(… APP_BASE_URL not set)` when a door that is on cannot send.
9. **Guide:** section 2 "Signing in — your options" (password + the eye, emailed code, forgot password; what to do when the email does not arrive: spam folder, exact address, 5 an hour, ask an administrator for a reset), version 2.52 → **2.53**.
10. **Admin (ui-developer):** `Login.vue` gets "Forgot password?" and "Email me a code instead" under the form (only for what is on, absent under `sso_only`); new screens `/forgot-password`, `/reset-password`, `/email-code` (public routes; the code entry is one real input drawn as six slots, numeric keypad, `autocomplete="one-time-code"`, paste-friendly — anything pasted is cleaned to its digits; "Send a new code", "Use a different email"); `Activity.vue` sentences. **Follow-up 1:** one shared `PasswordInput.vue` (eye button inside the field, `type="button"`, `aria-label` Show/Hide password, `aria-pressed`, 44×44 on phones, Tab/Space/Enter, caret and selection kept, only `type` flips, hidden again after submit / on leaving the page, never stored, `autocomplete` as passed) used on Login, Reset (2), AcceptInvite (2), ChangePassword (3); a source-scan test fails if any admin file renders a raw `type="password"` outside it.

## Files changed
- `prisma/schema.prisma`, `prisma/migrations/20261210121807_forgot_password_email_code/migration.sql` — the two tables, four audit values.
- `src/lib/env.ts` — `env.auth.forgotPasswordEnabled` / `emailCodeEnabled`.
- `src/lib/emailAuth.ts` (new) — token/code minting + hashing, the in-memory window counter, boot lines, the 7-day sweep.
- `src/routes/emailAuth.ts` (new) — the five endpoints.
- `src/routes/auth.ts` — `/methods` carries the two switches.
- `src/lib/email.ts` — `buildPasswordResetEmail`, `buildLoginCodeEmail`.
- `src/app.ts` — mounts the router (`emailAuth` test options; the existing `emailSender` is shared). `src/index.ts` — boot lines. `src/sweepers/auditRetention.ts` — calls the sweep on its tick.
- `docs/Taxscan-Push-Admin-Guide.html` — section 2, v2.53.
- `admin/src/components/PasswordInput.vue`, `composables/passwordToggle.ts`, `composables/emailSignIn.ts`, `composables/auditSummary.ts`, `views/ForgotPassword.vue`, `views/ResetPassword.vue`, `views/EmailCode.vue` (all new); `composables/ssoView.ts`, `composables/useAuth.ts`, `router.ts`, `styles/app.css`, `views/Login.vue`, `AcceptInvite.vue`, `ChangePassword.vue`, `Activity.vue` (changed).
- Tests: `src/__tests__/emailSignIn.test.ts` (new, 35), `emailSignInView.test.ts` (new, 89); `ssoSignIn.test.ts` (one assertion updated: the `/methods` answer for mode off is now `{sso:'off', forgotPassword:false, emailCode:false}`).

## Migrations
`20261210121807_forgot_password_email_code` — **additive**: `ALTER TYPE "AuditAction" ADD VALUE` ×4, `CREATE TABLE "PasswordResetToken"` and `"LoginCode"` (+ indexes, FK to `User` ON DELETE CASCADE). No DROP / UPDATE.

## Flags / env
- `AUTH_FORGOT_PASSWORD_ENABLED` (default **off**), `AUTH_EMAIL_CODE_ENABLED` (default **off**). The Show-password toggle has no flag (ships on with the release).
- No new env otherwise. The two doors need what invites already need: `ELASTICEMAIL_API_KEY`, `EMAIL_FROM` (+ `EMAIL_FROM_NAME`) and, for the reset LINK in production, **`APP_BASE_URL`** (see Deviations 1).

## Test results (verbatim)
- Full suite:
  ```
  Test Suites: 147 passed, 147 total
  Tests:       3788 passed, 3788 total
  Snapshots:   0 total
  ```
- `npx tsc -p tsconfig.json --noEmit`: clean. `npm run lint`: clean. `cd admin && npx vue-tsc --noEmit`: clean. `npx vite build`: built (chunk-size advisory only).
- New files alone: `emailSignIn.test.ts` — `Tests: 35 passed, 35 total`; `emailSignInView.test.ts` — 89 passed (ui-developer's run, also inside the full suite above).
- Auth area (auth, invites, sessions, ssoConfig, ssoSignIn, ssoStatus, ssoVerify, auditRetention): `Tests: 177 passed` before the one `/methods` assertion was updated, then `ssoSignIn.test.ts` alone `Tests: 68 passed, 68 total`; all inside the full run.
- Mutation checks (tests fail when the behaviour is removed): not deleting the user's sessions on reset → the reset test fails; removing the "locked after 5 wrong tries" check → the lock test fails; a stray raw `type="password"` input → the source-scan test fails.

## Acceptance tests
1. **PASS** — forgot: unknown, closed and active addresses all get `{ok:true}`; only the active one is mailed (stub sender); the token row holds the SHA-256, the raw token is nowhere in the table; a second request retires the first link (check says `invalid`, the second `valid`; one unused row).
2. **PASS** — reset: policy enforced (weak password → 400 and the link still `valid`), `passwordResetRequired` cleared, two pre-existing sessions deleted (their cookies → 401 on `/me`), one new session and a working cookie, the new password works at `/login` and the old one does not; reuse → 404 "This link isn't valid any more. Ask for a new one." and check says `used`; 31 minutes later → 410 "This link has expired. Ask for a new one."; unknown/missing token → `invalid`; the check body is exactly `{status}`; two simultaneous uses → one 200 and one 404.
3. **PASS** — code: 6 digits in the subject and the body, only the HMAC stored, verify creates a session and `LOGIN_SUCCESS {method:'email_code'}`; five wrong tries kill the code (the right one after that is refused, the row shows 5 tries, audit has 5 `wrong` + `locked`); expired (10 min + 1 s) and used refused; a new code retires the old one; a closed account gets no code and a code issued before the account was closed no longer works; `passwordResetRequired` honoured (response says so, `/me` says so, the server gate still 403s other routes); SSO on + CMS-deactivated → no code, and an earlier code meets 403 `cms_deactivated`.
4. **PASS** — limits: the 6th send in an hour is a 429 for a real address AND for a stranger, same body, both doors; the client limit (3 in the test) is cross-address and per door; code/link checks limited per client (stranger and real address alike, same shape); the window slides. None of the limit answers differs by existence.
5. **PASS** — `sso_only`: all five endpoints 403 `sso_required` with `/login`'s own body, nothing sent, `/methods` false/false; flags off: all five 404 and `/methods` hides each link independently.
6. **PASS** — a full run of both doors (provider failure, wrong tries, a lock, reuse, a stranger) with every `console.*` captured plus the audit rows' metadata: none of the addresses, tokens, links, codes or passwords appears; every new audit row carries a user id; a source scan shows the only log call in the router is the redacted "email not sent" one.
7. **PASS** — real Chromium at 1280 and 360 px (ui-developer, WebKit as a cross-check): login with both options; forgot page + confirmation; reset valid / weak / expired / used; code entry empty / typed / wrong / locked / expired / resent / rate-limited; both flags off (links hidden, pages say "not available here"); the 503 message; Activity rows. The harness (outside the repo) ran the real app on a clone database with the stub sender. 55 screenshots in `docs/briefs/2026-12-10-forgot-password-email-code.shots/`.
8. **PASS** — tsc, lint, vue-tsc, vite build, new + touched tests, **full suite** (above).
9. **PASS** (Follow-up 1) — the toggle works with mouse, keyboard (Tab, Space, Enter) and touch (tap at 360 px) on Login, Reset, AcceptInvite and ChangePassword; `aria-pressed` / label flip, the caret and a selection survive, Enter in the field still submits while Enter on the eye does not, text goes back to hidden after a submit and on leaving, nothing in localStorage / sessionStorage / cookies; 44×44 at 360 px, 52 px right padding. Screenshots of the Login field hidden/shown at desktop and 360 px, plus Reset, AcceptInvite, ChangePassword.

## Agents run
- **`ui-developer`** (one at a time): the three screens, the Login links, Activity, `PasswordInput`, its pure tests, the browser check (Chromium + WebKit) and the screenshots. It found and fixed a Chrome caret-restore timing problem in the toggle and a clipping problem in the six-slot code field.
- No other agents. The backend, its tests, the guide section and the full suite were done by the builder session.

## Deviations from the brief
1. **The reset link is never built from the request's `Host` header in production.** The invite path falls back to the request origin when `APP_BASE_URL` is unset; for a RESET link that would let anyone who can send `Host: evil.example` get a victim an e-mail with a valid token on the attacker's site. So: `APP_BASE_URL` if set; otherwise the request origin only outside production; **in production with no `APP_BASE_URL`, `/forgot-password` answers 503 `email_unavailable`** and the boot line says `(email unavailable: APP_BASE_URL not set)`. The code e-mail has no link, so it does not need it. (Prod already has `APP_BASE_URL` for invites, as far as I can tell from the code — please confirm.)
2. **The e-mail is started before the answer and finished after it; the audit row is written after the send** (so it can say `sent:true|false`). Reason: the brief asks for similar timing; waiting for ElasticEmail would make a real address visibly slower. Tests wait for that work through a test hook (`emailAuth.onBackground`).
3. **Audit rows only for a known, active user.** An unknown or closed address writes nothing (a row would make the audit trail an existence oracle for anyone who reads it and adds noise under probing). Likewise nothing is written for a code check by a stranger or by someone with no code.
4. **`LOGIN_SUCCESS` also gets `{method:'reset_link'}`** for the sign-in that follows a reset (the brief names `email_code`; every session start should leave a sign-in row).
5. **Limits are in memory** (one process, short windows): a deploy forgets the counts. Per-address counts are kept on a digest, never the address.
6. **Sweeper** runs on the audit sweeper's tick (as the brief allows), so `AUDIT_LOG_SWEEPER_ENABLED=false` would also stop it (harmless: rows are tiny, nothing reads old ones).
7. **Existing test changed:** `ssoSignIn.test.ts` pinned the exact `/methods` body for mode off; it now includes the two switches.
8. **ui-developer notes:** `SsoMethods` carries the two switches as optional keys (present only when `true`), so `ssoView.test.ts` stays untouched; the Activity sentence helper lives in `composables/auditSummary.ts` so it is testable; extras kept: a "Use a different email" link on the forgot confirmation and the code step, a "Try again" link on the reset page when the link check itself fails, `?next` carried from Login into `/email-code`. A keyboard toggle keeps focus on the eye (a pointer press keeps it in the input).
9. **The 400 `invalid_request` of the two request doors carries `issues` but no `message`**; the SPA supplies "Enter a valid email address.". If you want one wording source, add a `message` there.

## Worth remembering
- **ElasticEmail fails silently when its plan lapses** — now visible in two places: the log line `[auth] reset|code email not sent: …` and an Activity row "(the email could not be sent)". The person still sees the generic confirmation (by design).
- `/api/auth/methods` is the SPA's single source: with `SSO_MODE=sso_only` both switches read false even if the flags are on.
- A signed-in visitor can still open `/forgot-password`, `/reset-password`, `/email-code` (public routes, only `/login` bounces a signed-in visitor). Left alone.
- Per address, an attacker can burn the 5-an-hour quota to stop a colleague's reset e-mail for that hour (the price of counting non-existent addresses too, as the brief asks). The administrator reset still works.
- Local-test traps: this Mac's psql session timezone is Asia/Kolkata, so `now() - interval '1 hour'` written into a UTC `timestamp` column stays in the future (use `(now() at time zone 'utc')`); the server slides the session cookie on any in-flight authed request, so clearing cookies in a script can be undone — wait ~1.5 s after leaving the page.
- Password managers: an extension icon (1Password and similar) may overlap the eye at the field's right edge; the padding clears only our own button.

## Not verified
- A real e-mail through ElasticEmail (no real key by rule): the sender seam is stubbed; the real sender is the unchanged invite path.
- Real iOS / Android keyboards, the numeric keypad and `one-time-code` autofill; password-manager icons.
- The timing equalisation is tested as a response floor (≥ 190 ms with a 200 ms setting for known and unknown addresses, on both doors), not as a statistical timing comparison.
- Production: `APP_BASE_URL`, the e-mail sender and the first real send.

## Switch-on notes (for the planner)
1. Merge and release: the migration runs on deploy; **both auth flags stay off**, so nothing changes except the Show-password eye and the guide.
2. Before `AUTH_FORGOT_PASSWORD_ENABLED=true`: confirm `APP_BASE_URL` (the https push.taxscan.in origin), `ELASTICEMAIL_API_KEY`, `EMAIL_FROM` are set, and read the boot line (`[auth] forgot password on`, no "email unavailable"). Try it on your own address, then check Activity (Admin ▾) for `PASSWORD_RESET_REQUESTED sent`.
3. `AUTH_EMAIL_CODE_ENABLED=true` needs only the e-mail sender. Both are independent of `SSO_MODE`; `sso_only` closes them.

## Clean-up (for the planner; run from the main checkout)
```
git worktree remove ../taxscan-push-worktrees/forgot-password-email-code
dropdb taxscan_push_build_forgot-password-email-code
dropdb taxscan_push_build_forgot-password-email-code_shadow
git branch -D build/forgot-password-email-code      # after the merge
git push origin --delete build/forgot-password-email-code
```
(The scratch database `fpec_ui_clone` is already dropped; the browser-check harness lives outside the repo.)
