# REPORT: sdk-auto-prompt-off (2026-12-03)

No separate brief file: the planner's prompt was the brief. Its goal, copied:

> `window.TAXSCAN_PUSH_CONFIG.autoPrompt` (boolean, default true) in `public/taxscan-push.js`. With `autoPrompt: false` the
> SDK never arms the automatic soft card (`armSoftPrompt` in `init()`) on that page; everything else is unchanged:
> `TaxscanPush.openAlerts()` still opens the card (trigger 'button', its result values as today), and an already-granted
> browser still runs the silent recapture/upkeep path. Absent or any value other than `false` = today's behaviour exactly.
> Why: the CMS will load our SDK for PAYING subscribers (who must never get an unsolicited prompt; owner ruling 29 Sep)
> when they ask for alerts via the coming taxscan.in/alerts page, setting autoPrompt:false on every page load for them.

- Branch: `build/sdk-auto-prompt-off` (local only, not pushed, per the planner's instructions)
- Code commit: `7211a5b`

## Files changed
- `public/taxscan-push.js`: `autoPrompt: true` in defaults; `init()` arms only when `perm === 'default' && cfg.autoPrompt !== false`;
  the test hook also exposes `boot` (test-only, inert in production); header comment names the key.
- `README.md`: one paragraph under "A 'Get alerts' button": what `autoPrompt: false` does, set on every page load, only exact `false`
  counts, older SDK ignores it.
- `src/__tests__/softPrompt.test.ts`: `bootSdk()` sandbox (stub DOM, recorded listeners/timers/fetches) that runs the real boot + 5 tests.

## Migrations / flags / env
None. No server change, no guide change, no flag.

## Tests
- tsc: clean (`npx tsc -p tsconfig.json --noEmit`, no output)
- lint: clean (`eslint "src/**/*.ts"`, no output)
- New + softPrompt file: `Tests: 32 passed, 32 total`
- Area (softPrompt, cutover, asset-headers, api, security — the SDK + /api/track + /api/config files):
  `Test Suites: 5 passed, 5 total` / `Tests: 87 passed, 87 total`
- Full suite: not run (no shared foundation touched).
- Mutation check: with the guard removed, 2 of the 5 new tests fail (the two that assert no arming), so they bite.

## Acceptance
- autoPrompt:false → no scroll listener, no timers, no PROMPT_SHOWN, nothing appended: PASS
- autoPrompt:false → openAlerts() resolves 'shown', card appended, PROMPT_SHOWN with trigger 'button': PASS
- granted + autoPrompt:false → recapture subscribe + POST /api/subscribe source 'recapture', openAlerts() = 'already_on': PASS
- default (absent) and 'false' / 0 / null → arms as before; existing tests untouched and passing: PASS

## Agents run
None (a one-line SDK change; no subagent).

## Deviations
- Not pushed (planner's instruction overrides §5.3).
- No real-browser check: the change is one condition in `init()`, and the sandbox runs the real boot path. The new card is the
  existing card, unchanged.

## Worth remembering
- Before this, no test ran `init()`: the test hook returned before boot. `__taxscanPushTest__.boot` + `bootSdk()` in
  softPrompt.test.ts now let a test drive the real boot (worker register → /api/config → arm/recapture) with a stub DOM.
- `autoPrompt: false` does not suppress `showPromptNow()` (debug) either; only the automatic arming.

## Clean-up
```sh
git worktree remove ../taxscan-push-worktrees/sdk-auto-prompt-off
dropdb taxscan_push_build_sdk-auto-prompt-off; dropdb taxscan_push_build_sdk-auto-prompt-off_shadow
git branch -D build/sdk-auto-prompt-off
```
