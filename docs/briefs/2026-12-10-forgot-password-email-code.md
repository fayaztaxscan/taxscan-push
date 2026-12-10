# Brief: "Forgot password?" reset link + "Email me a code" sign-in for Taxscan Reach staff

- **Date / name:** 2026-12-10-forgot-password-email-code  →  branch `build/forgot-password-email-code`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first). UI items go to the `ui-developer` agent.

## Goal
Staff (ADMIN/PUBLISHER) can (1) reset a forgotten password themselves from a link emailed to them, and (2) sign in without a
password by entering a 6-digit code emailed to them. Both ship OFF behind their own flags.

## Why (owner, 10 Dec 2026)
> "Need a forgot password option and OTP login option for Taxscan Reach." Owner chose the planning recommendations ("Yes"):
> reset link by email (30 min, single use, signs out other sessions); OTP = an **alternative sign-in** ("Email me a code"), not a
> second factor; delivered by **email** through the existing ElasticEmail sender (no SMS/WhatsApp provider).
> Context: "Sign in with Taxscan CMS" (PR #128) is built but `SSO_MODE=off` until the CMS Desk has SSO; these are the fallback.

## Scope
**In:**
1. **Forgot password** (flag `AUTH_FORGOT_PASSWORD_ENABLED`, default off):
   - Login page link "Forgot password?" → page with an email field → `POST /api/auth/forgot-password {email}`.
   - **Always** answers 200 `{ ok: true }` with the same body and similar timing whether or not the email is a user (no account
     enumeration); for an ACTIVE user, creates a reset token and emails a link `APP_BASE_URL/admin/reset-password?token=…`.
   - Token: 32 random bytes (base64url), stored **only as SHA-256 hash**, `expiresAt` = +30 min, single use, one live token per user
     (a new request invalidates older ones).
   - `GET /api/auth/reset-password/check?token=` → valid / expired / used (no user details); `POST /api/auth/reset-password
     {token, password}` → applies the existing password policy (same validator as change-password / accept-invite), sets the hash,
     clears `passwordResetRequired`, marks the token used, **deletes all the user's sessions**, then creates a fresh session +
     cookie (same helpers as `/login`: `createSession`, `setSessionCookie` in `src/lib/auth.ts`) and lands on `/today`.
2. **Email me a code** (flag `AUTH_EMAIL_CODE_ENABLED`, default off):
   - Login page: a second option "Email me a code instead" → email field → `POST /api/auth/email-code {email}` (same
     non-enumerating 200) → code entry screen (6 digits, numeric keypad on phones, paste-friendly, "Send a new code").
   - Code: 6 digits from `crypto.randomInt`, stored as a hash (HMAC-SHA256 with the session secret or a per-row salt), valid
     **10 min**, single use, **max 5 wrong tries per code** then it is dead; a new code invalidates the previous one.
   - `POST /api/auth/email-code/verify {email, code}` → on success: same session creation as `/login` (cookie, audit
     `LOGIN_SUCCESS` with `method: 'email_code'`), honours `passwordResetRequired` exactly like `/login` does (the SPA's first-login
     funnel), refuses inactive users. Wrong/expired → one generic message "That code didn't work. Check it or send a new one."
3. **Limits (both doors):** per email ≤ 5 sends / hour and per client IP ≤ 20 sends / hour (`requestClientIp`, never `req.ip`);
   verify attempts per IP ≤ 30 / 10 min; over the limit → 429 with a plain message; limits never reveal whether the email exists.
4. **Respect existing modes:** `SSO_MODE=sso_only` closes both doors exactly as it closes `/login` (403 `sso_required`); with SSO
   on and `user.cmsActive === false` refuse like `/login` does. `/api/auth/methods` reports `forgotPassword` / `emailCode` booleans
   so the SPA shows only what is on.
5. **Emails** (`src/lib/email.ts`, sender name from env = "Taxscan Reach"): plain, short, both HTML + text:
   - Reset: subject "Reset your Taxscan Reach password"; the link; "valid for 30 minutes"; "If you didn't ask, ignore this — your
     password stays the same."
   - Code: subject "Your Taxscan Reach sign-in code: 123456" (code in the subject for phones), body with the code, "valid for 10
     minutes", same ignore line. Never log the code, token, link or address (redact like the invite path).
   - If email is not configured (`isEmailConfigured()` false) the doors answer 503 `email_unavailable` with a plain message, and
     the boot line says so.
6. **Audit** (new `AuditAction` values): `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET_COMPLETED`, `LOGIN_CODE_SENT`,
   `LOGIN_CODE_FAILED` (with reason: wrong / expired / used / locked), and `LOGIN_SUCCESS` with `method`. Metadata = user id when
   known, never the code/token/address. Activity screen filter + plain summaries for the new actions.
7. **Storage:** additive migration — `PasswordResetToken` (id, userId FK cascade, tokenHash unique, expiresAt, usedAt, createdAt)
   and `LoginCode` (id, userId FK cascade, codeHash, expiresAt, usedAt, failedAttempts, createdAt). A sweeper (or the existing
   audit sweeper tick) deletes rows older than 7 days. Not in the R2 backup.
8. **Boot lines:** `[auth] forgot password on|off`, `[auth] email code on|off` (+ `email unavailable` when relevant).
9. **Guide:** a short "Signing in" section (password, emailed code, forgot password; what to do if the email doesn't arrive: check
   spam, ask an admin to reset); version bump.

**Out:** SMS/WhatsApp codes; TOTP/authenticator apps; two-factor; changing the CMS SSO flow; changing invite or admin-reset flows.

## Acceptance tests
1. Forgot: unknown email, inactive user and active user all get the identical 200 body; only the active user gets an email
   (mock sender); token stored hashed; second request invalidates the first.
2. Reset: valid token sets the password (policy enforced), clears `passwordResetRequired`, deletes every old session (assert),
   creates a new cookie; reused / expired / unknown token refused with a plain message; check endpoint reveals nothing else.
3. Code: send → 6-digit code emailed (mock), stored hashed; verify OK creates a session + `LOGIN_SUCCESS method=email_code`;
   5 wrong tries kill the code; expired/used refused; a new code invalidates the old one; inactive user refused.
4. Limits: the 6th send in an hour for one email → 429; IP limit; verify limit; none of them leaks existence.
5. `SSO_MODE=sso_only` → both doors 403 `sso_required`; flags off → 404 and the links hidden (`/api/auth/methods`).
6. No code, token, link or email address in any log line or audit metadata (log-capture test like the redaction tests).
7. UI at desktop and 360 px: login with both options, forgot page, reset page (valid / expired), code entry (wrong / expired /
   locked / resent); screenshots in `docs/briefs/2026-12-10-forgot-password-email-code.shots/`.
8. tsc, lint, new + touched tests, **full suite** (auth + schema).

## Constraints
- Flags: `AUTH_FORGOT_PASSWORD_ENABLED`, `AUTH_EMAIL_CODE_ENABLED`, both default off. Migrations additive.
- Reuse the existing session/cookie helpers and password validator — no second definition (CLAUDE.md: the cookie helpers in
  `src/lib/auth.ts` are the single definition).
- Constant-ish response time on the request doors (do the DB lookup + a dummy hash for unknown emails).
- Errors through `safeErrorLog`; never a Prisma message.

## Context the builder needs
- `src/routes/auth.ts` (`/login`, `/change-password`, `/accept-invite`, `/methods`, the login limiter), `src/lib/auth.ts`,
  `src/lib/email.ts` (invite email = the pattern), `src/services/sso/messages.ts`, `admin/src/views/Login.vue`,
  `AcceptInvite.vue` (password form + policy), `Activity.vue` (audit filter).
- Memory trap: ElasticEmail fails silently when its plan lapses — if a send returns an error, log it (redacted) and still answer
  the generic 200; the boot/health line is how planning notices.

## Follow-up 1 (owner, 10 Dec): "Show password" on every password field
> Owner: "Also need an option to see the password in the login page."

Same branch, same REPORT. UI only → ui-developer. **No flag** (ships on with the release, independent of the two auth flags).
- A show/hide toggle (eye button inside the field, right edge) on every password input: Login, the new Reset-password page,
  AcceptInvite (both fields), Change password (current + new + confirm), and any first-login password screen.
- Button: `type="button"`, `aria-label` "Show password" / "Hide password", `aria-pressed`, 44×44 px touch target on phones,
  keyboard reachable; toggling keeps focus and caret position; the field flips `type` password ↔ text only.
- Shown text reverts to hidden after a successful submit and when the page is left; never stored; `autocomplete` attributes
  unchanged (`current-password` / `new-password`) so password managers keep working.
- One shared component (e.g. `PasswordInput.vue`) used everywhere — no copies.
- Acceptance 9: toggle works with mouse, keyboard and touch on Login + Reset + AcceptInvite + Change password; screenshots of
  the Login field hidden/shown at desktop and 360 px.
