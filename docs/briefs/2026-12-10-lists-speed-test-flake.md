# Brief: steady the whatsappListsSpeed time-limit test (CI flake)

- **Date / name:** 2026-12-10-lists-speed-test-flake  →  branch `build/lists-speed-test-flake`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first).

## Goal
`src/__tests__/whatsappListsSpeed.test.ts` passes every time on CI and locally, without weakening what it proves.

## Why
Release check CI 48551120789 on 0fda4aa (10 Dec) failed attempt 1 on
"3. the time limit … › runList: … deadline.check() and .expired follow the clock" at line ~392:
`expect(seen!.expired).toBe(true)` received `false` right after `runList` rejected with `ListSlowError`. Attempt 2 passed.
Owner: "yes" to fixing it.

## Likely cause (verify, don't assume)
`runList` rejects from a timer, while `deadline.expired` is (probably) computed as `Date.now() - start > deadlineMs`. Node timers can
fire a millisecond early relative to `Date.now()` on a busy CI runner, or the comparison is strict (`>`) where the timer fired at
exactly the limit — so the rejection and `expired` disagree for an instant.

## Scope
**In:**
1. Find the real cause in `runList` / the deadline helper (src/services/whatsapp or src/lib — wherever it lives).
2. If it is a product-code inconsistency (the deadline says "not expired" after it rejected for being expired): fix the code so
   **the deadline is marked expired in the same step that rejects** (e.g. the timer callback sets an `expired` flag first, and
   `expired`/`check()` read that flag OR the clock with `>=`). That is the right fix — the server's own "stop starting new work"
   check must agree with the 503.
3. Otherwise make the test robust (fake timers / an injected clock) without dropping any assertion.
4. Check the other timing tests in the same file (250 ms / 120 ms rounds, the `≤ 3` in-flight bound, the 30/80 ms case) for the
   same race; harden them the same way if needed.
5. Add `whatsappListsSpeed` to the known-flaky list in `docs/briefs/BUILD-SESSION.md` §4 **only if** it can't be made fully
   deterministic — say which in the REPORT. (BUILD-SESSION.md is planning's file: propose the line in the REPORT, don't edit it.)

**Out:** any behaviour change beyond making `expired`/`check()` agree with the rejection.

## Acceptance tests
1. The file passes 30 consecutive runs locally (`--runInBand`, one program at a time, under `nice`) — paste the count.
2. If product code changed: a unit test proving `expired === true` and `check()` throws immediately after the rejection, even
   when the timer fires 1 ms before `Date.now()` reaches the limit (inject the clock).
3. tsc, lint, the whatsapp* area tests. No full suite needed unless product code outside this helper changes.

## Constraints
- No flag, no migration. Tests-only unless the cause is the product inconsistency in (2).
