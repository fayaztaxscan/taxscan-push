# Brief: graceful shutdown — a release never cuts an answer or a send in half

- **Date / name:** 2026-12-10-graceful-shutdown  →  branch `build/graceful-shutdown`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first).

## Goal
When Railway stops the old container during a release, it stops taking new requests, finishes the ones in flight, lets a running
push fan-out / digest step reach a safe point, stops its timers, closes Prisma, and exits — within a bounded time.

## Why (owner, 10 Dec 2026)
> Owner: Social tabs "taking a while to load" → planning found: right after deploy 31083c5f (19:35 IST) `GET /api/whatsapp/premium`
> returned 200 and 51,959 of 67,833 bytes, then hung to curl's 40 s limit; three tries a minute later took 0.4 s; no slow-list log
> line (the server built it fast). Both stalls seen today were right after a release. `src/index.ts` has no SIGTERM handler
> (`app.listen` at line 72, no `server.close`), so Node exits at once on SIGTERM, mid-response; through Cloudflare the client hangs.
> Owner: "go with recommendation" (graceful shutdown + Railway waits for it).

## Scope
**In:**
1. `src/index.ts`: keep the `http.Server` from `listen`; one `shutdown(signal)` on SIGTERM and SIGINT (idempotent; a second signal
   = exit now):
   - log `[shutdown] signal=SIGTERM in_flight=<n>`;
   - `server.close()` (stop accepting); set `keepAliveTimeout`-style idle sockets to close (`server.closeIdleConnections()`, and
     after the grace `closeAllConnections()`); a request arriving on a kept-alive socket while closing gets `Connection: close`;
   - `/healthz` answers 503 once shutting down (so nothing routes new traffic to it);
   - stop every scheduler: each `start*` that creates a `node-cron` task / `setInterval` must return a stop handle (or register in a
     small `lifecycle` registry) — **no new tick starts after the signal**; ticks already running are awaited up to the grace;
   - the send path: an in-flight `dispatchCampaign` fan-out is allowed to finish (it already records deliveries in batches and has
     claim recovery — `recoverStrandedClaims` — as the backstop if the grace runs out); do NOT start a new claim after the signal;
   - digest scheduler, social posters (LinkedIn/Facebook/Telegram), audience writer, CMS pulls, backups, GA/Search Console syncs:
     no new step after the signal; a running HTTP call to a provider may finish within the grace;
   - after everything settles or the grace (`SHUTDOWN_GRACE_MS`, default **25 000**) passes: `prisma.$disconnect()`, log
     `[shutdown] done ms=<n> cut=<n>` (cut = requests still open at the deadline), `process.exit(0)`.
2. In-flight request counter (tiny middleware) for the log line and for waiting.
3. **Railway setting (planning/owner does it, not the builder — say the exact value in the REPORT):** `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`
   = 30 (time Railway waits between SIGTERM and SIGKILL), so the 25 s grace fits. Code must also behave sanely when SIGKILL comes earlier.
4. Docs: a short "Releases and shutdown" note in `docs/BACKUPS.md`-style place or README ops section (what the log lines mean).

**Out:** changing what each job does; compression (Cloudflare already compresses for browsers); zero-downtime overlap tuning beyond
the draining setting.

## Acceptance tests
1. Integration: start the app on a test port, begin a slow request (route stub that answers after 2 s, test-only), send SIGTERM
   (or call `shutdown()` directly) → the slow request completes with its full body; a new connection is refused; `/healthz` 503
   while draining; process exit code 0 (use a child process for the real-signal test).
2. A request still open at the grace deadline is cut, `cut=1` logged, exit still happens (short grace in test).
3. After the signal no cron/interval callback runs (fake timers or registry assertion across every scheduler — list them in the
   REPORT; grep `cron.schedule` and `setInterval` and account for each one).
4. A pacer/sweeper tick running at the signal is awaited; no new claim is made after it (`claimedAt` not stamped).
5. Second SIGTERM → immediate exit.
6. tsc, lint, **full suite** (touches the boot path and every scheduler).

## Constraints
- No flag (it only acts on shutdown). No migration. No new dependency.
- Logs carry counts only.
- Don't change normal-run behaviour of any scheduler; the stop handle is the only addition.

## Context the builder needs
- `src/index.ts` (boot: listen + all `start*` calls), `src/services/pacer.ts`, `sweeper.ts`, `send.ts` (claim + `recoverStrandedClaims`),
  `src/services/digest/` scheduler tick, `src/services/social/` workers, backup, gaReads, searchSurfaces, audience sync, metrics warmer.
- Railway sends SIGTERM to the old container after the new one is healthy; prod container runs `node` directly (Dockerfile CMD) —
  confirm the signal reaches node (not a shell wrapper that swallows it); if CMD uses `sh -c`/npm, switch to exec form and say so.
