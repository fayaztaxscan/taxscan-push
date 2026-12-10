# REPORT: graceful-shutdown — a release no longer cuts an answer or a send in half

- **Branch:** `build/graceful-shutdown` (base `origin/develop` 69dafba). **Code commit:** `0424d52`.
- No flag (it acts only on a signal). **No migration. No new dependency.**
- **Full suite run (the brief's rule: boot + every scheduler):** `Test Suites: 148 passed, 148 total` · `Tests: 3814 passed, 3814 total` · 180 s.

## What was wrong, confirmed
1. `src/index.ts` had no SIGTERM handler: Node exits at once, mid-response.
2. The image ran `CMD ["npm","start"]` = npm → `sh -c "prisma migrate deploy && node dist/index.js"` → node. Dash does not `exec` the last command of a `&&` list, so SIGTERM stopped at npm / sh and node only ever died to SIGKILL. **Switching CMD to exec form was necessary, not optional.**

## What changed
- **`src/lib/lifecycle.ts` (new)** — the registry. `scheduleCron` / `scheduleInterval` / `scheduleTimeout` wrap `cron.schedule` / `setInterval` / delayed `setTimeout`: same arguments, same returned task/timer, nothing changes while the app runs. After the signal a run that would start does nothing; a run already going is tracked (the promise the callback returns). `requestTracker()` counts requests in flight (and adds `Connection: close` once shutting down). `refuseWhileShuttingDown` = 503 `shutting_down`.
- **`src/lib/shutdown.ts` (new)** — `createShutdown` / `installShutdown` / `parseShutdownGraceMs`. Sequence: log `[shutdown] signal=<s> in_flight=<requests> ticks=<job runs>` → stop every scheduler + `server.close()` + `closeIdleConnections()` → wait (50 ms polls, closing idle keep-alive sockets each look) for requests and ticks up to `SHUTDOWN_GRACE_MS` → `closeAllConnections()` for what is left → `prisma.$disconnect()` (3 s cap) → `[shutdown] done ms=<n> cut=<requests> ticks=<job runs still going>` → exit 0. **Second signal: exit 1 at once** (my choice: a forced exit is not a clean one; say if you want 0).
- **`src/index.ts`** — keeps the `http.Server`, registers the handler right after `listen` (before the schedulers start, so a signal during boot is handled), boot line `[shutdown] armed grace_ms=25000 …`. **`src/lib/env.ts`**: `env.shutdownGraceMs` (`SHUTDOWN_GRACE_MS`, whole ms 0–120000, else 25000).
- **`src/app.ts`** — `requestTracker()` is the first middleware. **`src/routes/health.ts`** — `/healthz` is 503 `{status:'shutting_down'}` + `Connection: close` once shutting down.
- **Send path, no new claim after the signal:** the pacer (`reason: 'shutting_down'`, checked before it selects — the morning backfill makes a clone row — and again right before the atomic claim), the sweeper (stops before each claim; the rest stay SCHEDULED), the audience writer (stops between members; they stay due), and the three human doors (Compose `/send`, Queue `/queue/:id/push`, Review `/review/:id/push`) via `refuseWhileShuttingDown` after auth. A claim already held is finished (a test proves the pacer tick that is mid-send when the signal lands still ends SENT).
- **Dockerfile** — `CMD ["sh", "scripts/docker-start.sh"]`. **`scripts/docker-start.sh` (new):** `set -e; ./node_modules/.bin/prisma migrate deploy; exec node dist/index.js` → node is PID 1 and gets the signal. `npm start` is unchanged for local use. (A literal `CMD ["node","dist/index.js"]` would have dropped the start-time `prisma migrate deploy`; this keeps it, with node running directly after `exec`.)
- **Docs:** README "Releases and shutdown" (what each log line means), `.env.example` (`SHUTDOWN_GRACE_MS`).

## Every `cron.schedule`, `setInterval` and delayed timer — accounted for
24 `cron.schedule` call sites (up to 27 running tasks with everything switched on: the audience starter makes 4), 1 `setInterval`, 5 delayed boot `setTimeout`s. **All now go through lifecycle.** A source-scan test fails on any bare `cron.schedule(` / `setInterval(` / job-style `setTimeout(` outside `lifecycle.ts`.

| Site | Was | Now |
|---|---|---|
| `sweepers/auditRetention.ts:90`, `digestRetention.ts:199`, `eventRetention.ts:229` | cron | `scheduleCron` (async callbacks already returned their promise) |
| `services/poller.ts:359` | cron | `scheduleCron` |
| `services/sweeper.ts:93` | cron | `scheduleCron` + no claim after signal |
| `services/pacer.ts:474` | cron | `scheduleCron` + two guards in `runPacerTick` |
| `services/reconciler.ts:88`, `:118` | cron ×2 | `scheduleCron` |
| `services/reportScheduler.ts:194`, `:204` | cron ×2 (`void`) | `scheduleCron`, promise returned |
| `services/gaReads.ts:273` + `:276` | cron (`void`) + 15 s boot pass | `scheduleCron` / `scheduleTimeout`, promise returned |
| `services/searchSurfaces.ts:347` + `:351` | cron (`void`) + 45 s boot pass | same |
| `services/subscriberSnapshot.ts:256` + `:259` | cron (`void`) + boot catch-up | same (its `stop()` still clears the boot timer) |
| `services/readsReport.ts:479` + `:482` | cron (`void`) + 30 s boot pass | same |
| `services/backup.ts:427` | cron (`void`) | `scheduleCron`, promise returned |
| `services/cmsViews/sync.ts:160` | cron (`void`), injectable `schedule` defaulted to `cron.schedule` | default is now `scheduleCron` (param type `typeof scheduleCron`) |
| `services/sso/statusJob.ts:103` | cron | `scheduleCron` |
| `services/digest/scheduler.ts:499` | starter → cron (`void ticker.tick()`) | starter uses `scheduleCron`; callback returns `ticker.tick()` |
| `services/audience/boot.ts:34` | starter → 4 crons (pull ×2, writer, drift; `void`) | starter uses `scheduleCron`, callbacks return their promise; `cronPull`'s "full load busy, wait 60 s and retry" loop ends on shutdown |
| `services/linkedin/worker.ts:681`, `facebook/worker.ts:575`, `telegram/worker.ts:413`, `whatsapp/nudge.ts:152` | cron (async) | `scheduleCron` |
| `services/linkedin/token.ts:508` + 2-min boot pass | cron (`void`) + timeout | `scheduleCron` / `scheduleTimeout` |
| `services/metrics.ts:295` | `setInterval` (the warmer) | `scheduleInterval` (still `unref`ed; `__resetHeavyAggregates` still clears it) |

**Left as raw timers on purpose (the scan allows only these shapes):** `AbortController` timeouts on outbound calls, `await new Promise(r => setTimeout(r, ms))` pauses *inside* a running job, and the request-scoped list deadline in `whatsapp/deadline.ts`.

## Behaviour notes (read these)
- **`void x()` → `return x()` at 14 cron callbacks** (reports, GA, Search Console, snapshot, backup, reads report, token, CMS views, digest tick, audience ×4). Needed so the shutdown can *wait* for them. Side effect: if one of those ever rejected, node-cron now logs it instead of leaving an unhandled rejection. Their bodies were not changed.
- **Not interrupted on purpose:** an audience **pull** running at the signal is awaited up to the grace and then cut. Ending a *full* pull early would raise a false `truncated_load` alert, and a pull is crash-safe by design (same as SIGKILL today). Social workers / digest steps / syncs are likewise awaited to the grace, not aborted midway.
- The metrics warmer's first pass at boot (`void run()`) is not tracked (a SIGTERM in the first seconds after boot could make it log one "refresh failed (serving previous values)" line).
- A request still open at the grace is cut — the client sees a closed connection (as for every deploy before; now only after 25 s, and counted in `cut=`).
- During a drain the three send doors answer 503 `shutting_down` to a straggler on a kept-alive socket; other writes (subscribe, track, digest approve …) are still served. Railway routes new traffic to the new container before SIGTERM, so this is a rare window.

## Tests (verbatim)
- `npx tsc -p tsconfig.json --noEmit`: clean. `npm run lint`: clean.
- New file `src/__tests__/gracefulShutdown.test.ts` (+ fixture `src/__tests__/fixtures/shutdownChild.ts`): `Tests: 24 passed, 24 total` — alone ×4 (3 extra runs for flakiness, all 24/24) and inside the full suite.
- **Full suite:** `Test Suites: 148 passed, 148 total`, `Tests: 3814 passed, 3814 total`.

## Acceptance
1. **PASS** — real-signal child process (real `lifecycle` + `shutdown` around a stub app): the 2 s slow request completes with its **full 200,000-byte body**; a new connection → `ECONNREFUSED`; log `signal=SIGTERM in_flight=1 ticks=0` … `done … cut=0 ticks=0`; `disconnected` before `done`; exit code **0**. `/healthz` 503 while draining is asserted on the real router (`Connection: close`) — over the network the listener is already closed, so it is not observable there.
2. **PASS** — `SHUTDOWN_GRACE_MS=400`, a request that never answers: client socket closed, `cut=1` logged, exit still 0 within seconds. Plus the in-process "tick still running at the grace → `ticks=1`, exit 0".
3. **PASS** — registry tests (stopped once each; a callback that fires anyway does nothing; a scheduler registered after the signal is stopped at once; interval/timeout never fire after) + the source scan (table above). The **real `src/index.ts`** was also booted as a child: `[shutdown] armed grace_ms=5000`, `/healthz` 200, SIGTERM → `signal=SIGTERM in_flight=0 …` → `done … cut=0` → exit 0 → connection refused.
4. **PASS** — pacer: control run claims (`claimedAt` stamped, SENT); after the signal `runPacerTick` returns `shutting_down`, row stays DRAFT, `claimedAt` null, no events. Pacer tick running at the signal finishes its send (SENT). Sweeper: a due SCHEDULED campaign stays SCHEDULED, nothing sent. A cron tick running at the signal is awaited (exit only after it settles).
5. **PASS** — second SIGTERM: exit code 1 in < 3 s, `second signal` logged, no `done` line.
6. **PASS** — tsc, lint, full suite.
- **Mutation checks (each reverted):** scheduleCron without its "stopping" guard → 2 tests fail; pacer guards neutralised → the pacer test fails (`Expected "shutting_down"  Received "sent"`); sweeper guard neutralised → fails (`swept` 1 vs 0); `exec` removed from the start script → fails (`pid` is not the started process).
- Start script test: stub `prisma` + stub `dist/index.js` in a temp dir — migrate runs first, then node **is** the started process (`pid=` equals the spawned pid, i.e. the shell was replaced), SIGTERM reaches it, exit 0. The Dockerfile `CMD` line is asserted to be exactly `CMD ["sh", "scripts/docker-start.sh"]`.

## NOT verified
- **No real `docker build` / `docker run`** — the Docker daemon is not running on this Mac. The start-script behaviour is proven with stubs; the Dockerfile line by text. First proof on a real deploy: the new container's log shows `[shutdown] armed …`; at the *next* release the old container's log shows `[shutdown] signal=SIGTERM …` and `[shutdown] done … cut=0 ticks=0` (`railway logs` of the previous deployment).
- **Railway's actual SIGTERM→SIGKILL wait** and whether Railway's proxy honours `/healthz` 503 mid-drain (it should not matter: it stops routing before SIGTERM).

## Railway settings — for planning / owner (the builder does not touch Railway)
1. **`RAILWAY_DEPLOYMENT_DRAINING_SECONDS` = `30`** (the wait between SIGTERM and SIGKILL; the grace is 25 s).
2. **Check the service has NO "Custom Start Command"** (Service → Settings → Deploy). A custom start command overrides the Dockerfile `CMD`, runs through a shell again, and would bring the swallowed-signal problem back. If one is set, clear it or set it to `sh scripts/docker-start.sh`.
3. `SHUTDOWN_GRACE_MS` needs no setting (default 25000).

## Deviations
- The brief says "switch CMD to exec form running node directly"; **node runs directly after `exec`**, but through a two-line start script because `prisma migrate deploy` must still run before it (a bare `CMD ["node", …]` would silently stop applying migrations on deploy).
- Extra log field `ticks=<n>` on the two `[shutdown]` lines (counts only), beside the brief's `in_flight` / `cut`.

## Suggested follow-ups (not built)
- Track the metrics warmer's boot pass.
- If a cut ever shows (`cut>0` or `ticks>0` in a release), the log line says which kind; a per-job name in the registry would say *which* tick (left out: counts-only logging rule).

## Clean-up (planner, from the main checkout, after the merge)
```
git worktree remove ../taxscan-push-worktrees/graceful-shutdown
dropdb taxscan_push_build_graceful-shutdown
dropdb taxscan_push_build_graceful-shutdown_shadow
git branch -D build/graceful-shutdown
git push origin --delete build/graceful-shutdown
```
(The lists-speed-test-flake clean-up you asked for is done: tip verified in `origin/develop`, worktree removed, both DBs dropped, local and remote branch deleted.)

## Agents run
None.
