# Report: prompt second chance, times asked, `TaxscanPush.openAlerts()`

Brief: `docs/briefs/2026-12-03-prompt-second-chance.md`. Branch: `build/prompt-second-chance`, base `1e35bd8` (develop has since moved to `4b73404` and then `faa0833`; the only files we both touched are `.env.example` and `src/lib/env.ts`, in different places, so it should merge without conflict). **Code commit: `2c17d22`**.

## Files changed

- `public/taxscan-push.js` — the whole feature (see "What it does"). Pure rules are separate functions (`ignoreWait`, `cardChanceFor`, `askedLabel`, `bumpAsked`, `openAlertsOutcome`) exposed through the existing test hook; the storage reads/writes around them are tiny and wrapped in try/catch. `.txnpush-second` CSS rule and the two-line note are new; nothing else in the card changed.
- `src/routes/api.ts` — `/api/track` meta allow-list: `trigger` gains `'button'`; new optional `chance: enum['second']`, `asked: enum['1','2','3+']` (still `.strict()`); `/api/config` gains `promptSecondChance`.
- `src/lib/env.ts` — `env.softPrompt.secondChance` = `SOFT_PROMPT_SECOND_CHANCE === 'true'` (exact string; default off).
- `.env.example` — the new flag, default `false`.
- `scripts/sql/soft-prompt-funnel.sql` — new section 5 (times asked) and 6 (second chance vs the rest), a `button` row shows up in section 3 by itself, the comment header now explains `asked` / `chance` / `button`, and the real-scroll placeholder is filled in: `2026-11-03T13:24:51Z (2026-11-03 18:54:51 IST)`.
- `docs/Taxscan-Push-Admin-Guide.html` — one paragraph under the Dashboard "lower sections" list; version 2.43 → **2.44** (both places).
- `README.md` — soft-prompt rules gain the second-chance and times-asked bullets; new section **"A 'Get alerts' button: `TaxscanPush.openAlerts()`"** with the result table, for the CMS.
- `src/__tests__/softPrompt.test.ts` — 12 new tests (see Test results). I also changed the existing `loadSdk()` helper (it can now load the SDK without `Notification` / `serviceWorker`, and a `loadSdkSandbox()` variant returns `window.TaxscanPush`); no existing test was edited.
- `docs/briefs/2026-12-03-prompt-second-chance.shots/` — `verify.mjs` (the re-runnable real-browser script), `verify-output.txt`, `verify-results.json`, 13 PNGs.

## What it does (so the record can state it)

- **Second chance** (`SOFT_PROMPT_SECOND_CHANCE`, served as `/api/config.promptSecondChance`): after Allow on our card, if the browser's own prompt resolves `default` (`PROMPT_IGNORED`), the dismissal is `{until: now+1 day, kind:'ignored'}` and the marker `txn_push_second_chance` = `pending`. The next **automatic** card (second-page / dwell / scroll / manual) shows the note and every event of it carries `chance:'second'`; the marker becomes `used` the moment that card is *shown*. A second ignore, our own No / × / Esc and a browser Block keep 7 days. Flag off: nothing is written, nothing changes.
- **Times asked**: `txn_push_asked` (one integer), bumped on each `PROMPT_SHOWN`; every prompt event carries `asked` `'1'|'2'|'3+'`; unreadable/corrupt/unwritable storage reads as `'1'`. No flag, as the brief says.
- **`TaxscanPush.openAlerts()`** → `'shown' | 'already_on' | 'blocked' | 'unsupported'`; opens our card, ignores the dismissal wait, trigger `'button'`, never calls the native prompt itself. `granted` → `already_on` and no card; `denied` → `blocked` and no card.

## Migrations

None.

## Flags / env added

`SOFT_PROMPT_SECOND_CHANCE` — default off (`false`). To switch on: `railway variable set SOFT_PROMPT_SECOND_CHANCE=true` (the planning session's step; the SDK picks it up from `/api/config`, no CMS change). The **`asked` counter and `openAlerts()` go live on deploy with no flag**, as the brief specifies; only the 1-day wait and the note sit behind the flag.

## Test results (verbatim)

- `npx tsc -p tsconfig.json --noEmit` → exit 0
- `npm run lint` → `eslint "src/**/*.ts"`, exit 0
- New + existing SDK/track/config file: `npx jest src/__tests__/softPrompt.test.ts` → `Tests:       27 passed, 27 total` (15 existing, 12 new)
- Area tests (every test file that touches `/api/track`, `/api/config`, the SDK, or env parsing — `asset-headers admin-serving api admin clientIp cutover eventRetention httpErrors softPrompt security staffPush`, `--maxWorkers=2`): `Test Suites: 11 passed, 11 total` / `Tests:       170 passed, 170 total`
- Real-browser script `docs/briefs/2026-12-03-prompt-second-chance.shots/verify.mjs`: `==== 66/66 checks passed ====` (run twice: once by `ui-developer`, once by me on the final SDK file as a baseline)
- Full suite: **not run** (brief: no; CI is the Release check).

**Do the new tests catch faults? I broke the code on purpose and they did.**
- 29 compiling mutants, each a real one-line change, run against `softPrompt.test.ts`: **all 29 killed.** `ignoreWait` (1→7 days, `kind` dropped, next state wrong, a second ignore getting 1 day, flag check removed); `cardChanceFor` (button uses it up, flag check removed, applies after `used`, never marked `used`); `askedLabel` (3→"3", 2→"1"); `bumpAsked` (+2, corrupt→2, unreadable storage→2, stores n+1); `openAlertsOutcome` (granted/denied swapped, busy ignored); the `unsupported` answer; track allow-list (button removed, `other` / `first` / any-string / `'3'` allowed, `3+` removed); `/api/config` (always false, wrong source); env parse (default on, any value on).
- **One weakness found by reading, before the run, and fixed:** my first config test compared the response with `process.env.SOFT_PROMPT_SECOND_CHANCE === 'true'`, and with the flag unset in the test env a config that always answered `false` would have passed. It now flips `env.softPrompt.secondChance` both ways and parses the env var through `jest.isolateModules` ("1", "TRUE", "" stay off).
- The glue that jest cannot reach (the dismissal call in the Allow handler, `asked` on every event, the `'button'` trigger) is covered only by `verify.mjs`. Three mutants of that glue (`setDismissed()` without the 1-day wait; `asked` always `'1'`; the button card reporting `'manual'`) were **all caught by the script** (it exited 1 with 1, 12 and 5 failed checks).

## Acceptance tests

| # | Brief's check | Result |
| --- | --- | --- |
| 1 | Flag on: ignore → 1 day, `kind:'ignored'`; next card shows the note, events carry `chance:'second'`; a second ignore → 7 days, no note | **PASS** — script 1a–1e (1.000 day; marker `pending` → `used`; every event of the card `chance:'second'`, `asked:'2'`; second ignore 7.000 days, no `kind`; a third ignore also 7) |
| 2 | Flag off: exactly today's behaviour | **PASS** — 7.000 days, no `kind`, no marker written, no note, no `chance` key; committed vs new SDK: card markup byte-identical, 390x844 screenshot pixel-identical (203,775 bytes each), same events and order, same initial focus; the only new localStorage key is `txn_push_asked` |
| 3 | No / × / Esc → 7 days; browser Block → 7 days | **PASS** — `DECLINED` how=no/close/escape and `BLOCKED`: 7.000 days, marker unchanged; with permission truly denied, 0 cards after the wait expired |
| 4 | `asked` 1 / 2 / 3+ on SHOWN, DECLINED, ALLOW_CLICKED, ACCEPTED, BLOCKED, IGNORED; unreadable storage = `'1'` | **PASS** — all six types, cards 1→`'1'`, 2→`'2'`, 3 and 4→`'3+'`; with `getItem`/`setItem` throwing on every call the card still shows, events carry `'1'`, 0 page errors |
| 5 | `openAlerts()` results | **PASS** — `shown` (during a 7-day wait, trigger `button`, no note, marker stays `pending`), `already_on`, `blocked`, `unsupported` (no `Notification`, no `serviceWorker`, failed registration); two quick calls → `['shown','shown']`, ONE card, ONE `PROMPT_SHOWN` |
| 6 | `/api/track` still 400s on out-of-set values | **PASS** — jest: `trigger:'other'`/`'Button'`, `asked:'4'`/`'0'`/`1`/`'3'`/`''`, `chance:'first'`/`'third'`/`true`/`''`, `how:'button'` all 400; the new values give 204 and are stored |
| 7 | Existing SDK tests unchanged | **PASS** — all 15 existing tests in `softPrompt.test.ts` and all of `cutover.test.ts` pass untouched (only the loader helper grew an optional argument) |
| 8 | Real-browser check at 390 and 1280 with screenshots | **PASS with limits** — see "Not verified". 13 PNGs in the `.shots` folder: v2 and v1 card with the note at 390 / 360 / 1280, no-note cards, button-opened cards, old-vs-new SDK with the flag off |

## Agents run

- `ui-developer` (one, foreground, ~20 min, nothing else running beside it): reviewed the note's copy and look; wrote and ran the real-browser script (headless Chromium via `playwright-core`, local backend started by the script on port 3000, flag on then off, every non-localhost request aborted — 0 attempted); ran the funnel SQL on its local events (sections 5 and 6 showed the expected rows, no SQL error) and deleted its rows. It edited only the `.txnpush-second` CSS rule, the note string, and the `.shots` folder. It found **no logic bug**.
- I ran the mutation runs and the baseline/glue-mutant browser runs myself, one program at a time, under `nice`.

## Deviations / decisions the brief left open

1. **The card copy is not the brief's suggestion.** Final: `Finish turning on alerts.` / `Tap the button, then choose Allow.` (two lines via `<br>`). The suggested "You tapped Allow last time but the browser didn't finish. One more tap turns alerts on." wrapped to 3 lines at 360 px, understated the job (after our button the reader still has to tap Allow in the browser), and said "last time", which is wrong when the card returns days later. The new line fits both card variants (v2's button reads "Turn on alerts", v1's "Allow notifications"). CSS: weight 600→500, `line-height:1.4`; contrast 14.05:1.
2. **The site's own button never uses the second chance up and never shows the note** (`cardChanceFor(…, 'button')`): that reader asked for the card themselves, so the marker stays `pending` and the next automatic card still carries the note. The brief did not say; tell me if you want the opposite.
3. **The marker is its own key** (`txn_push_second_chance`: `pending` / `used`), not a field inside the dismissal entry, because `loadDismissed()` deletes the entry when it expires — the second ignore would otherwise be unrememberable. The brief called it `secondChanceUsed`.
4. **`TaxscanPush` now exists in browsers that cannot run push** (only `openAlerts`, answering `'unsupported'`), so a site button never throws. `init()` is now started through a small `boot()` so `openAlerts()` can wait for the worker registration and `/api/config`.
5. `promptLanding` is now also set in `init()` (it used to be set only when a prompt was armed), so a button-opened card tags `landing` correctly. For the normal flow the value is identical; it can only differ on the `showPromptNow()` debug path.
6. **In the v1 card the note sits between "Pick the topics you care about" and the topic chips.** That is "above the buttons" as the brief says, but it slightly interrupts the topic instruction; it could move below the chips (a one-line markup change). v2 has no chips, so it reads naturally there.

## Not verified

- The real native permission UI: `Notification` was stubbed in the page. That an ignored prompt resolves `'default'` rests on the existing `PROMPT_IGNORED` data, not on this build. Also not tested: Safari / Firefox, a real phone, 320 px, Roboto/Segoe fonts (the longer line is 34 characters, about 220 px at 13 px, in 272 px at 360 px wide), and taxscan.in's own CSS (only the local demo page).
- A real subscription after `ACCEPTED`: headless Chromium has no push service, so `/api/subscribe` was never reached; the events and `asked` were verified.
- v1 card screenshots rewrite `/api/config` to `promptVariant:'v1'` in the browser; no server was run with `SOFT_PROMPT_V2` off.

## Worth remembering

- **Where taxscan.in gets the SDK (asked by the brief):** from `https://push.taxscan.in/taxscan-push.js` (README embed, KNOWN_ISSUES #1). There is **no copy** of it on taxscan.in: `https://www.taxscan.in/taxscan-push.js` is a 404. (`sw.js` is the file the CMS keeps a copy of, and this build does not touch it.) So **the CMS has nothing to re-copy.** I did not open the live page in a browser to look at its script tag; this rests on the record plus that 404.
- **Release timing:** the origin sends `Cache-Control: public, max-age=300, stale-while-revalidate=86400`, but the live response (through Cloudflare) is `max-age=14400` with `cf-cache-status: HIT`. A reader's browser may therefore keep the old SDK for up to ~4 hours after a deploy, plus the edge's own age. Something at Cloudflare overrides the origin's TTL; the record says 5 minutes.
- **`asked` starts at '1' for every browser on the first card after release, including ones that saw cards before**, and a browser that cannot keep its counter is always '1'. So early `asked=1` rows are inflated; compare `asked` only after a few weeks, and read `1` as "first, or cannot tell". Events from SDK copies cached before release show as `—` in sections 5 and 6.
- **`openAlerts()` answers `'shown'` when the browser's own prompt is open** (opened from our card) without adding a card; the README says so. In theory, if a browser never settled `requestPermission()`, the site's button would answer `'shown'` and do nothing for the rest of that page view. I did not add code for it (not in the brief); a `permissionPendingSince` timestamp treating it as busy for ~60 s would close it if you want it.
- Two builds will bump the guide version (this one is 2.44); you said you would resolve that line at merge.
- To re-run the browser check: `nice -n 10 node docs/briefs/2026-12-03-prompt-second-chance.shots/verify.mjs` (about 2.5 min; it starts and stops its own local backend, refuses to run if something already answers on the port, and leaves `PROMPT_*` rows in the local DB: `delete from "Event" where type::text like 'PROMPT_%';`).
- The funnel SQL's section 6 is only meaningful once `SOFT_PROMPT_SECOND_CHANCE` is on; with it off every row is `chance = —`.

## Clean-up (planning session, after merge)

```sh
git worktree remove ../taxscan-push-worktrees/prompt-second-chance
dropdb taxscan_push_build_prompt-second-chance; dropdb taxscan_push_build_prompt-second-chance_shadow
git branch -D build/prompt-second-chance; git push origin --delete build/prompt-second-chance
```
