# REPORT: lists-speed-test-flake — the list deadline and the 503 now agree

- **Branch:** `build/lists-speed-test-flake` (base `origin/develop` cbf2fbb). **Code commit:** `6356caa`.
- **Verdict: it was a product-code inconsistency, not just a test problem** — so the code is fixed, and a deterministic test proves it. No flag, no migration, no other behaviour change.

## The real cause
`runList` (`src/services/whatsapp/deadline.ts`) raced the work against a **timer** (`setTimeout(…, ms)` → reject `ListSlowError`), but the deadline object it hands to the work computed `expired` and `check()` from the **wall clock** (`Date.now() - t0 >= ms`). Those are two different clocks: Node can fire a timer a millisecond before `Date.now() - t0` reaches `ms` (timer granularity, a busy CI runner). For that instant the route had already answered **503 `list_slow`** while the deadline still said "not expired", so the work could have started another round for nobody. In CI 48551120789 the test read `seen.expired` right after the rejection and got `false`.

## The fix (product code, one helper)
- The timer callback now sets a `timedOut` mark **in the same step that rejects**; `expired` and `check()` read `timedOut || clock-says-so` (still `>=`). The 503 and "stop starting new work" can no longer disagree.
- `runList` takes an optional `now` clock (default `Date.now`) in its options, so a test can hand in its own. Nothing in the routes passes it.

## Files changed
- `src/services/whatsapp/deadline.ts` — the `timedOut` mark, the optional clock.
- `src/__tests__/whatsappListsSpeed.test.ts` — two new unit tests, one widened margin (below).

## Tests added / changed
- **New (acceptance 2):** "the deadline agrees with the rejection even when the timer fires BEFORE the clock reaches the limit" — injected clock stuck at limit − 1 ms; before the timer fires `expired` is `false` and `check()` does not throw (the clock still decides); after the real timer rejects, `expired === true` and `check()` throws `ListSlowError`, while the clock never moved. **Mutation check:** with the `timedOut ||` part removed, exactly this test fails (`Expected: true  Received: false` — the CI failure); restored afterwards.
- **New:** "with no timer involved the clock alone decides, and exactly at the limit counts as expired" (limit − 1 → not expired, limit → expired and `check()` throws).
- **Widened:** the five "every database round takes longer than the limit" cases used a 700 ms slow round and a `< 650` ms bound (a 300 ms limit; 350 ms of room for a stalled runner). Now a 1,000 ms slow round and a `< 800` ms bound (500 ms of room; the point — answered at the limit, not after the slow round — still stands with a 200 ms gap to the slow round), and the `afterEach` sleep went 900 → 1,100 ms to let the longer round run out.
- Reviewed and left as they are (no race, reasoned through): the Premium "work STOPS" test (the stop is decided by `check()`, which now follows the timer AND the clock; it bounds queries started after the answer to ≤ 3 and waits 1.5 s), the in-time case (`async () => 7` settles in a microtask, before any timer), the 60 ms / 30 ms/80 ms `runList` cases (both outcomes reject with `ListSlowError`; the first timer in the list fires first even if the loop stalls), and the slow-log tests (the "ms > threshold" lines are logged only when above it by construction; a fast list stays silent unless one request stalls > 2 s).

## Test results (verbatim)
- **30 consecutive runs** of the file, `--runInBand`, under `nice`, one program at a time: `CONSECUTIVE_PASSES=30/30` — every run `Tests:       25 passed, 25 total`.
- `npx tsc -p tsconfig.json --noEmit`: clean. `npm run lint`: clean.
- whatsapp area (15 files: reportsWhatsApp, reportsWhatsAppView, socialComposeSkip, useApiRetries, whatsappAdsStageBView, whatsappAllPushes, whatsappDevices, whatsappDevicesView, whatsappListSlowView, whatsappListsSpeed, whatsappNudge, whatsappPostText, whatsappPremium, whatsappPromos, whatsappQueue): 14 suites `Tests: 361 passed, 361 total` in one run, plus `useApiRetries.test.ts` alone `Tests: 9 passed, 9 total` (it imports `admin/src`, so it needs `cd admin && npm ci` in a fresh worktree; the first batch run failed to compile it only because I had not installed the admin dependencies yet).
- **No full suite** (brief: only if product code outside this helper changes; it did not).

## Acceptance tests
1. **PASS** — 30/30 consecutive passes (above).
2. **PASS** — the injected-clock unit test (above), shown to fail without the fix.
3. **PASS** — tsc, lint, the whatsapp area tests.

## Known-flaky list (brief item 5)
**No line to add.** The cause was in the product code and is removed; the new test needs no real timing. The file still has a handful of wall-clock bounds (the 300 ms limit vs 1,000 ms round, the 120 ms rounds, the 2 s slow-log threshold) with 500 ms or more of room, and 30/30 runs passed here, but a loaded CI runner is not this Mac: if one of those ever fails, it is the next thing to look at (the cheapest next step would be to pass a clock through the routers' test options, next to `listDeadlineMs`, as `runList` now accepts one).

## Agents run
None.

## Deviations
None. (The brief's "30/80 ms case" is the `deadlineMs: 30` / `sleep(80)` case; it needed no change.)

## Also done on the planner's request
The merged **forgot-password-email-code** build is cleaned up: its tip was first checked to be in `origin/develop`; then the worktree was removed, the databases `taxscan_push_build_forgot-password-email-code` and `…_shadow` dropped, the local branch deleted and `origin/build/forgot-password-email-code` deleted. No `taxscan_push_build_*` database is left except this build's.

## Clean-up (for the planner; run from the main checkout)
```
git worktree remove ../taxscan-push-worktrees/lists-speed-test-flake
dropdb taxscan_push_build_lists-speed-test-flake
dropdb taxscan_push_build_lists-speed-test-flake_shadow
git branch -D build/lists-speed-test-flake      # after the merge
git push origin --delete build/lists-speed-test-flake
```
