# Security audit & posture

> **Two audits on record.** The **pre-go-live re-audit (2026-06-09)** below is
> the current state — it covers the user-management stack (Phases 1–8) that
> landed *after* the original pass. The **Task 10d audit (2026-06-02)** further
> down is retained for history but is partially superseded (e.g. it audits
> `ADMIN_PASSWORD`, which was retired in Phase 5; its "0 vulnerabilities" line
> was stale until the 2026-06-09 bcrypt bump restored it).

---

## Pre-go-live re-audit — 2026-06-09

Multi-agent audit (8 dimensions, every finding adversarially verified) of the
post-Task-10d surface: cookie-session auth, user management, audit-log
immutability, email invites, CSRF, and the live-dispatch path. **No critical or
high findings.** 28 raw findings → 24 confirmed, 4 false positives. Verified
clean by the audit: 256-bit session/invite tokens stored only as SHA-256 hashes,
fail-closed startup check, correct cookie flags (HttpOnly/Secure-in-prod/SameSite/
signed), CORP override correctly scoped to the two SDK routes, no SQLi/XSS sink,
no SSRF (feed URLs are env-only), secrets not committed.

### Fixed before go-live (the 4 mediums)

| ID | Finding | Fix | Test |
|----|---------|-----|------|
| **M1** | Push click-URL allowlist (`isAllowedPushUrl`) was only wired into the `/api/send` zod schema — the **RSS poller / sweeper dispatch path bypassed it**, and that path carries ~all traffic once `SEND_MODE=live`. | Enforce in `dispatchCampaign` (reject before persisting) **and** `executeCampaign` (covers the sweeper). New `DisallowedPushUrlError`; audit row logs host only. | `send.test.ts` "rejects an off-allowlist click URL" |
| **M2** | `passwordResetRequired` was enforced **only in the Vue router** — a temp/reset password worked as a permanent full-access credential via the API (curl). | Server-side gate in `requireUser`: a reset-required session may only hit change-password / logout / me; `403 password_change_required` elsewhere. Bearer/service path unaffected. | `auth.test.ts` "passwordResetRequired server-side enforcement (M2)" |
| **M3** | Per-email login lockout (5 fails/15 min, no IP scoping, pre-password-check) let an attacker **lock any known admin out** (targeted DoS) and blocked the real owner even with the right password. | Verify-password-**first**: a correct credential always authenticates; removed the weaponizable per-email 423 lockout; generic 401 on all failures. Brute-force bounded by the per-IP login limiter + bcrypt cost. | `auth.test.ts` "verify-first: a correct password still logs in after repeated failures" |
| **M4** | `bcrypt@5.1.1` pulled `@mapbox/node-pre-gyp → tar` with 3 high-severity advisories (build/CI-host supply-chain; not request-time reachable). Contradicted the old "0 vulnerabilities". | Bumped `bcrypt` → `^6.0.0` (patched chain; 35 transitive pkgs removed). `npm audit` = **0** (prod + dev). | full suite (hash/compare paths) + `npm audit` |

Full suite after fixes: **198/198 green** (`jest --runInBand`); `tsc --noEmit` + eslint clean.

### Deferred to a hardening backlog (decided 2026-06-09 — none block go-live)

**Low (12):** no absolute session lifetime cap (sliding idle expiry — 8h when this
audit ran, 7 days since 2026-06-19; the cookie half of it only started sliding with
PR #50 on 2026-08-06, so re-read this item at the current TTL) · last-active-admin
guard is non-transactional (TOCTOU) · `/api/users/picker` leaks full roster+roles to
PUBLISHER · CSRF rests solely on SameSite=Lax (safe today — no GET mutators) · login
timing user-enumeration (bcrypt skipped for unknown email) · invite endpoints
unthrottled · `allow_purge` trigger authorizes any DELETE in its txn · `recordAudit`
swallows write failures silently · unbounded `subscribe` topics/portal · CSP disabled
app-wide · invite response reflects raw ElasticEmail error body · change-password
unthrottled / allows same-password reuse.

**Info / accept-as-designed:** audit log readable by PUBLISHER (deliberate
transparency, documented in `audit.ts` header) · immutability trigger disable-able
by a DB owner + TRUNCATE uncovered (requires DB creds) · login limiter counts
successes.

**Operator follow-ups (not code):** rotate the Railway DB password if it was ever
shared outside `.env` (still flagged from Task 10d) · the privacy-policy disclosure
items below remain the operator's responsibility.

---

## Task 10d audit (2026-06-02) — historical

Snapshot of the Task 10d audit. Each item lists what was checked, the
outcome, and where the fix lives in the codebase. **Partially superseded** —
see the 2026-06-09 re-audit above (notably: `ADMIN_PASSWORD` was retired in
Phase 5, so item 4's password-login details no longer apply; item 8's "0
vulnerabilities" was restored by the bcrypt 6 bump).

| # | Area | Status |
|---|---|---|
| 1 | Secrets in source / git history | **PASS** |
| 2 | HTTP hardening (helmet + CORS + body size) | **PASS — helmet added in this audit** |
| 3 | Rate limiting (public + admin login) | **PASS — added in this audit** |
| 4 | Auth (bearer, timing-safe, brute-force) | **PASS — brute-force backoff added** |
| 5 | Input / output (zod, URL allowlist, XSS) | **PASS — URL allowlist added** |
| 6 | Injection (Prisma everywhere) | **PASS** |
| 7 | Logging / PII | **PASS — endpoint tails redacted** |
| 8 | Dependencies (`npm audit`) | **PASS — 0 vulnerabilities** |
| 9 | Transport (DB SSL, HTTPS-only) | **PASS — production HTTPS redirect added** |

---

## 1. Secrets

**Checked**: `git grep` for `VAPID_PRIVATE_KEY=`, `ADMIN_TOKEN=`, `ADMIN_PASSWORD=`, real Postgres URLs across tracked files and the full `git log -p --all` history.

**Findings**:
- `.env` is git-ignored (`.gitignore` line: `.env`, `.env.local`). ✓
- `.env.example` only contains placeholder values (`postgresql://user:password@host:port/database?sslmode=require` etc.). ✓
- No actual secrets in any commit on `main`, `develop`, or in the reflog. ✓

**Rotation note**: the Railway DB password was pasted in the operator's chat session during development. **Rotate it now** in Railway → Postgres service → Connect → reset password, then update `DATABASE_URL` in the deployed `.env`. Any secret that leaves the operator's machine in plain text should be considered exposed.

## 2. HTTP hardening

**helmet** (`src/app.ts`) — installed in this audit. Default config minus CSP. Sets `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: no-referrer`, and the rest of helmet's safe defaults. CSP is intentionally disabled because the demo `public/index.html` uses inline scripts and styles; tightening that is a follow-up.

**CORS** (`src/lib/cors.ts`) — the gate is correct: when `ALLOWED_ORIGINS` is set, requests with a foreign `Origin` header get no `Access-Control-Allow-Origin` response header and the browser blocks them. When the env var is empty, CORS is open (dev default). Verified by test `security: CORS not open when ALLOWED_ORIGINS is set` in `src/__tests__/security.test.ts`.

**Body size** — `express.json({ limit: '64kb' })` in `src/app.ts`. **Correction (2026-10-23):** until then an
oversized JSON body actually returned **500 `internal_error`** on every route, and the catch-all error handler
logged the whole error object — body-parser's errors carry the raw request body (and on Node ≥ 20 a JSON syntax
error's message quotes it), so reader data could reach the logs. The last handler is now `appErrorHandler`
(`src/lib/httpErrors.ts`): body-parser errors answer their own 4xx — **413** `payload_too_large`, **400**
`invalid_json`, **415** for an unsupported charset/encoding — and log one line (type, status, method, path), never
the body or the message; any other error is a 500 logged as name, message, type, status and stack only
(`safeErrorLog`), never the object. Tests: `src/__tests__/httpErrors.test.ts`.

## 3. Rate limiting

**Public endpoints** (`/api/subscribe`, `/api/unsubscribe`, `/api/track`, `/api/config`) — shared per-IP bucket, default **60 req/min** (`RATE_LIMIT_PUBLIC_PER_MIN`). Beyond the cap each request gets `429 {error:"rate_limited"}` with standard `RateLimit-*` headers.

**Admin login** (`/api/auth/login`) — separate bucket, default **5 req/min** (`RATE_LIMIT_LOGIN_PER_MIN`). Independent of the public bucket so a flooded subscribe endpoint can't help an attacker by exhausting the admin slot.

Implementation: `src/lib/rateLimit.ts` factories; wired in `createApiRouter`. `createApp({rateLimit:{publicPerMin, loginPerMin}})` accepts overrides for tests. Stores are in-memory; if we scale beyond a single instance, switch to a Redis store (`rate-limit-redis`).

**Whose address is "the client" (30 Oct 2026).** `req.ip` is NOT used for limits or audit rows. Production has Cloudflare and then two Railway hops in front of the app, so under `trust proxy 1` `req.ip` is Railway's inner hop, shared by every reader and every editor. `requestClientIp(req)` (`src/lib/clientIp.ts`, also the CMS webhook fence's rule) reads `X-Forwarded-For` positionally: of its last two entries, `CF-Connecting-IP` is believed only when one of them is a Cloudflare address; otherwise the client is the second-from-last entry (the caller Railway's edge saw), so a forged `CF-Connecting-IP` or forged left-hand entries change nothing. The limiters key on it (IPv6 grouped by /56; an unreadable client shares one `unknown` bucket, so it fails towards limiting) and every `recordAudit` call stores it. With no `X-Forwarded-For` at all the address is the socket's outside production and `null` in production. `trust proxy 1` is unchanged (the HTTPS redirect needs it); express-rate-limit's `xForwardedForHeader` validation is switched off because reading the header ourselves is the point.

Tests: `security: rate limiting` — bursts to `/api/subscribe` and `/api/auth/login` at tiny caps both produce 429s.

## 4. Auth

- **`requireBearer`** (`src/lib/auth.ts`) — `crypto.timingSafeEqual` after a length pre-check. Empty `Authorization` header, malformed bearer, length mismatch all return 401. Missing `ADMIN_TOKEN` in env also returns 401 (fail-closed). ✓
- **`/api/auth/login`** — same `timingSafeEqual` for `ADMIN_PASSWORD`. Empty / unconfigured admin password returns `503 admin_unconfigured`. ✓
- Brute-force backoff — added in this audit via the per-IP login limiter (item 3). After 5 wrong attempts/minute, `429`. Genuine attackers can rotate IPs; the cap makes naive brute-force infeasible.
- Admin endpoints behind `requireBearer`: `/api/send`, `/api/campaigns`, `/api/metrics`, `/api/admin/subscribers`, `/api/admin/subscribers/:id/test-segment` (these two: bearer or an ADMIN session; the list returns an `endpointHint` — push host + last 6 chars — never the endpoint itself). Verified by existing tests (`admin.test.ts` "requires the bearer token" cases).

## 4a. "Sign in with Taxscan CMS" (3 Dec 2026, brief `2026-12-03-cms-sso`; behind `SSO_MODE`, default `off`)

A second sign-in door for the admin SPA: Push is an OpenID Connect **relying party** of the Taxscan CMS (contract "CMS OIDC v1", Push = §16). The CMS decides *who is an active staff member with two-step sign-in*; **Push still decides who may use Push and with which role** — the CMS sends no role.

**The switch** — `SSO_MODE` = `off` (default) | `both` | `sso_only`; with `SSO_ISSUER`, `SSO_CLIENT_ID`, `SSO_CLIENT_SECRET` (Railway only) and, optionally, `SSO_REDIRECT_URI` / `SSO_POST_LOGOUT_URI` (defaults `https://push.taxscan.in/api/auth/sso/callback` and `…/admin/login`; they must equal the CMS's registered values exactly). Any mode other than `off` with a missing or malformed value stays **off** and the one boot line names the variable, never its value (`[sso] off (SSO_MODE=both was asked for, but SSO_CLIENT_SECRET not set)`). **`off` is today's behaviour exactly**: every `/api/auth/sso/*` path is a 404, no CMS button, nothing is contacted. `both` = the password form and the CMS button both work. `sso_only` = the password form answers 403 `sso_required`; the bearer `ADMIN_TOKEN` (cron / curl) is untouched, and moving `SSO_MODE` back to `both` in Railway is the **break-glass** if the CMS is down.

**How it is verified** (no new dependency — `node:crypto` only, as the GA service-account JWT already does): authorization-code flow with PKCE (S256), `state` + `nonce`, and the RFC 9207 `iss` check on the callback; the code is exchanged server-side with `client_secret_basic`. The ID token must pass every check of the contract, every time: header `alg` exactly `RS256` (decided by us, checked before any key is looked up), a known `kid`, RSA ≥ 2048 bits, signature, `iss` exact, `aud` = our client id and **no other audience**, `exp` / `iat` / `auth_time` with ≤ 60 s skew, `nonce` equal to this attempt's, `sub` a decimal string, `active === true`, `amr` includes `otp` (two-step), `email_verified === true`. Discovery and the JWKS are read server-side (never the browser), cached ≤ 1 h; an unknown `kid` re-fetches the keys once and at most once a minute. Provider calls never follow redirects, are size-capped and time out at 8 s; anything that is not a CMS answer (an HTML 5xx, a timeout, a 404 on discovery) shows "Sign in with Taxscan CMS is not available right now" and keeps the password door, with no retry loop.

**What is stored** — `User`: `cmsIss`, `cmsSub` (unique together; THE link key), `cmsEmail` (what the CMS last reported, shown on Account, never a key, never logged), `cmsLinkedAt`, `cmsActive`, `cmsCheckedAt`. `UserSession.via` (`password` | `sso`). `SsoLoginAttempt` (`state`, `nonce`, PKCE verifier, purpose; the browser holds only a random id in an HttpOnly, SameSite=Lax, signed cookie scoped to `/api/auth/sso`; **single use**, 10-minute expiry, swept). Audit actions `SSO_LOGIN`, `SSO_LOGIN_REFUSED` (a reason code only), `SSO_LINKED`, `SSO_UNLINKED`, `SSO_STATUS_DEACTIVATED`. **Never stored or logged:** a token, an authorization code, the client secret (also added to `logSecrets()` so `safeErrorLog` masks it), the CMS e-mail address.

**Linking is always an explicit act on (`iss`, `sub`)** — never by e-mail alone, never auto-created. A person links from Account while signed in (the callback must finish in the same session that started it), or accepts an invite with the CMS (the CMS address, lower-cased and verified, must equal the invited address). A CMS account already linked to another Push user is refused. An unlinked CMS sign-in is refused with a plain sentence. An ADMIN can unlink (audited).

**Deactivation** — every ~10 minutes (only while SSO is on) one `POST {issuer}/status` per ≤ 100 linked users that have a live session (at most one call every 3.1 s, under the CMS's 20/min limit). `active:false` ends **all** that user's sessions (password ones too), marks `cmsActive=false`, audits `SSO_STATUS_DEACTIVATED`, and closes the password door for them until an ADMIN unlinks (or the CMS itself signs them in again). **A failure to read is never an answer about a person**: a 503, 429, timeout, network error or a body that is not the array asked for changes nothing and is retried next tick. Single-flight; no request at all when nobody qualifies.

**Logout** — a session opened by the CMS ends in Push first and then the SPA is sent to `{issuer}/session/end?client_id=…&post_logout_redirect_uri=…&state=…` (the contract's no-hint form); a CMS that cannot be reached only means a plain Push logout. A password session logs out exactly as before.

**What it does not weaken** — `requireUser`, the cookie helpers (`src/lib/auth.ts` stays the single definition), the 7-day sliding TTL, the forced-password-change gate, the rate limiters and `requestClientIp` (never `req.ip`) are unchanged; no URL sent to the CMS is built from `Host` / `X-Forwarded-*`. Tests: `src/__tests__/ssoVerify.test.ts`, `ssoConfig.test.ts`, `ssoSignIn.test.ts`, `ssoStatus.test.ts` (an in-process fake provider, `ssoFakeCms.ts`). Not part of the build: the production switch-on (owner's decision, one week after Taxscan Desk's sign-in).

## 5. Input & output validation

- **zod on every endpoint**: `SubscribeSchema`, `UnsubscribeSchema`, `TrackSchema`, `SendSchema`, `LoginSchema`, `TargetSchema`. Malformed payloads return `400 invalid_request` with `issues`. ✓
- **Subscription-key length validation** (`src/routes/api.ts`) — `p256dh` must base64url-decode to 65 bytes; `auth` to 16 bytes. Bad keys never enter the DB as ACTIVE. ✓
- **Push URL allowlist** — new in this audit. `SendSchema.url` refines to `isAllowedPushUrl(url)`. `ALLOWED_PUSH_HOSTS` env var (default `taxscan.in,www.taxscan.in`) gates which hosts a click URL may point at. Stops a compromised admin or a malformed payload from redirecting subscribers to a phishing host. Tested in `security.test.ts`.
- **XSS in admin SPA** — `git grep "v-html"` across `admin/src/` returns nothing. All server data is rendered via `{{ }}` interpolation, which Vue escapes. ✓

## 6. Injection

`git grep '$queryRaw\\|\$executeRaw'` across `src/`, `scripts/`, and `admin/src/` returns no matches. All DB access goes through Prisma's typed query API; no string-built SQL anywhere. ✓

## 7. Logging / PII

Reviewed every `console.log/warn/error` template string. The fixes:

- `scripts/cleanup-bad-keys.ts` and `scripts/import-izooto.ts` were logging the last 40 chars of subscription endpoints on errors. Endpoints uniquely identify a subscriber and are sensitive (acting like a delivery API key for that user). **Both call sites now log only the subscriber id (cuid) or a redaction notice.**

What we never log: VAPID private key, `ADMIN_TOKEN`, `ADMIN_PASSWORD`, `DATABASE_URL`, `p256dh`, `auth`. Prisma's startup log shows the host:port but no credentials. The structured RSS log line records `feed=<url>` (deliberate — public RSS URL is not PII).

## 8. Dependencies

`npm audit` (production + dev): **0 vulnerabilities**.

`package-lock.json` is committed and not in `.gitignore` (verified). ✓

Re-run before each deploy:
```bash
npm audit
```

## 9. Transport

- **DB**: `DATABASE_URL` documented to include `?sslmode=require` in production. Railway also terminates TLS at the proxy, so the connection is encrypted regardless.
- **HTTPS-only in production**: `src/app.ts` now adds an HTTPS redirect when `NODE_ENV=production`. `app.set('trust proxy', 1)` lets Express read `X-Forwarded-Proto` from the reverse proxy; requests with `X-Forwarded-Proto: http` get a 301 to the HTTPS URL. helmet's HSTS header (180 days, includeSubDomains) sets the client-side enforcement.
- Dev and test always leave the redirect inactive — `NODE_ENV !== 'production'`.

---

## Tests added in this audit

`src/__tests__/security.test.ts`:

- helmet sets the standard hardening headers on `/healthz`.
- 429 after a public-rate-limit burst on `/api/subscribe`.
- 429 after a login-rate-limit burst on `/api/auth/login`.
- CORS — no `Access-Control-Allow-Origin` for a foreign origin when `ALLOWED_ORIGINS` is set.
- `/api/send` rejects a payload whose `url` host isn't in `ALLOWED_PUSH_HOSTS`.
- `/api/send` accepts `https://www.taxscan.in/...` (sanity).

Full suite: **94/94 passing** after the audit.

---

## Manual / compliance items (operator-side, NOT code)

Carry these forward independently before `SEND_MODE=live`:

- **Rotate the Railway DB password.** Pasted in chat → assume exposed.
- **Privacy policy** on taxscan.in must disclose:
  - That push subscriptions, topic preferences, and user agent are collected.
  - Why (article notifications).
  - How to withdraw (browser notification controls + the unsubscribe path).
- **Soft-prompt consent flow** — already non-dark-pattern (explicit Allow / No thanks / × close, all equivalent dismiss; 7-day cooldown). Keep it that way.
- **Data minimization** — the schema stores only endpoint, keys, topics, userAgent, status, timestamps. No identifying claims (name, email, IP-at-subscribe). ✓
- **Retention policy** — define (in writing) when to delete long-EXPIRED subscribers and how long to keep Events. Suggested starter:
  - EXPIRED subscribers older than 180 days → hard delete (events SetNull'd automatically).
  - Events older than 365 days → archive or hard delete depending on legal counsel.
- **Right to withdraw** — `/api/unsubscribe` works; the demo page's Unsubscribe button calls it. Verified via live curl earlier.
- **Regulatory scope** — India's DPDP Act, 2023 is primary. EU/UK readers add GDPR / UK-GDPR. Confirm with counsel before go-live.

> This audit gates Section 12 (go-live). Both the code-level acceptance (this file) AND the manual checklist above must be cleared before flipping `SEND_MODE=live`.
