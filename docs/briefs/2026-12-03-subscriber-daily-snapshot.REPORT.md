# Report: daily subscriber snapshot

- **Brief:** `docs/briefs/2026-12-03-subscriber-daily-snapshot.md`
- **Branch:** `build/subscriber-daily-snapshot`, base `origin/develop` `9a8f053` (the `github-ci` merge; develop has since moved on with a record-only commit `1e35bd8`)
- **Code commit:** `9462d92` `feat(audience): daily subscriber snapshot at 00:05 IST, in the backup (brief 2026-12-03-subscriber-daily-snapshot)`
- **Built:** 3 Dec 2026. All seven acceptance tests PASS. Full suite green on the first run.
- **Full suite: yes** (schema + migration, config/env, backup, as the brief says). Run locally: my branch is not a CI trigger and `workflow_dispatch` needs `ci.yml` on `main`.

## Files changed
- `prisma/schema.prisma` + `prisma/migrations/20261203095242_subscriber_daily_snapshot/migration.sql`: model `SubscriberDailySnapshot`.
- `src/services/subscriberSnapshot.ts` (new): `takeSnapshot`, `catchUp`, `catchUpDays`, `runNightly`, `listSnapshots`, `runSingleFlight`, `startSubscriberSnapshot`, `addDays`.
- `src/lib/env.ts`: `parseSubscriberSnapshotEnv` (pure, like the Telegram one) and `env.subscriberSnapshot`. `.env.example`: both variables, documented.
- `src/index.ts`: `startSubscriberSnapshot()` after `startBackupCron()`.
- `src/services/backup.ts`: `SubscriberDailySnapshot` in `BACKUP_TABLES` (right after `EventRollup`) + its delegate.
- `scripts/restore-backup.ts`: the same table in `RESTORABLE` and an upsert on the natural key (portal + day).
- `docs/BACKUPS.md`: table row, a paragraph in the R2 layer, the restore key.
- Tests: `src/__tests__/subscriberSnapshot.test.ts` (new, 20 tests), `src/__tests__/backup.test.ts` (+3 tests, 10 → 13).
- Not touched, as the brief said: `Subscriber`, `Event`, event retention, `/api/metrics`, the send path, any screen or endpoint, the guide.

## Migration
`20261203095242_subscriber_daily_snapshot`, **additive**: one `CREATE TABLE "SubscriberDailySnapshot"` (`id`, `portal`, `day` DATE, `active` INTEGER **nullable**, `gainedRecapture/SoftPrompt/Rotation/Other`, `lost`, `unsubscribed` all `NOT NULL DEFAULT 0`, `takenAt`, `createdAt`) and one unique index on `(portal, day)`. No existing table is altered.

## Flags / env added
- `SUBSCRIBER_SNAPSHOT_ENABLED` (default **off**) and `SUBSCRIBER_SNAPSHOT_FROM` (`YYYY-MM-DD`, a real calendar date; required to switch on). Anything else, including the flag on with FROM missing or malformed, leaves it off with a boot line that names the variable and never crashes: `[snapshot] off: SUBSCRIBER_SNAPSHOT_FROM is not set` (the same shape as the Telegram switch).
- On: `[snapshot] on (from <date>, portal taxscan, nightly 00:05 IST, catch-up of the last 7 days)`.

## Test results (verbatim)
- `npx tsc -p tsconfig.json --noEmit`: exit 0. `npm run lint`: exit 0. `npm run build:admin`: exit 0 (needed by the `adminLoginFeatures` test in the full suite). The restore script (outside tsconfig) type-checks clean with `tsc --strict` on its own.
- New tests: `Tests: 20 passed, 20 total` (`subscriberSnapshot.test.ts`).
- Backup tests: `Tests: 13 passed, 13 total` (`backup.test.ts`: the 10 existing, unchanged, plus 3 new).
- **Full suite**, one run: `Test Suites: 127 passed, 127 total` / `Tests:       3103 passed, 3103 total` / `Time:        209.578 s`, exit 0. (3,080 before + 23 new.) No flaky-list test failed.

**Do the new tests catch faults? I broke the code on purpose and they did.** 17 compiling mutants of the service, all killed: end boundary inclusive, start boundary exclusive, portal dropped on each of four queries (gains, lost, unsubscribed, active), the 2 h rule removed, the 2 h rule off by one (`>=`), catch-up overwriting an existing row, FROM ignored, FROM exclusive, recapture/rotation columns swapped, soft-prompt/other swapped, `other` losing one event (two variants), `lost` ignoring the day's end, the nightly run not taking yesterday. Two mutants of the restore script (table missing from the restore list, upsert keyed on `id`) are killed by the restore tests too. **This found a weakness in my first fixture:** its buckets were 1/2/1/2, so a swapped column passed. The fixture now has four different sizes (soft 2, recapture 3, rotation 1, other 4) and the swapped-column mutants die. (Some of my first mutants did not compile, or were no-ops at the fixture's size: I redid them until each one was a real, compiling change.)

## Acceptance tests
1. **PASS.** A fixture day (2 Dec IST) with the three named sources plus `import`, an unknown source and no source, 2 retired endpoints + 1 unsubscriber, gives exactly `active 12, soft-prompt 2, recapture 3, rotation 1, other 4, lost 3, unsubscribed 1`. IST boundaries: an event at 00:00:00.000 IST on D counts to D, one at 23:59 IST counts to D, one at 00:00 IST on D+1 counts to D+1 only, one at 23:59:59.999 IST on D−1 to D−1 only; the same for expiries by `updatedAt`. The log line is exactly `[snapshot] day=2026-12-02 active=12 gained=3/2/1/4 lost=3 unsub=1 ms=N` (order r/s/p/o).
2. **PASS.** Taking the same day twice leaves one row with the latest values (a late event raises the counts, `takenAt` moves, same id).
3. **PASS.** `now` more than 2 h after the day ends: `active` is null, all other counts filled, log `[snapshot] active_late day=… taken N h after the day ended, active not recorded`. Exactly 2 h after is still exact; 2 h and 1 s is null.
4. **PASS.** With the clock fixed at 10:30 IST on 4 Dec: the last 7 completed days, never before FROM (FROM itself is written; FROM = today writes nothing), only the MISSING ones (an existing row with `active` 42 is untouched), filled days have `active` null. The nightly run takes yesterday with an exact `active`, then fills older gaps; a second run replaces yesterday only.
5. **PASS.** Flag off (also the real default in tests): `cron.schedule` is never called, no timer, no rows written, one boot line `[snapshot] off: …`. Flag on: `cron.schedule` is called once with `'5 0 * * *'` and `{ timezone: 'Asia/Kolkata' }`, and the boot catch-up (here 10 ms instead of 60 s) fills the missing days. FROM validation: `04/12/2026`, `2026-13-45`, `2026-02-30`, a date-time and `tomorrow` are all refused.
6. **PASS.** The export carries the table (header `tables` names it; a row appears as `{"_table":"SubscriberDailySnapshot","day":"2026-12-02T00:00:00.000Z",…}`). **`scripts/restore-backup.ts` is now run for real by the tests** (it had no automated test before): a v2 file without the table restores (exit 0, nothing "skipped", no snapshot rows); a file with two snapshot rows restores them, again on a re-run, and over a row the nightly job already wrote for the same portal + day under another id (updated, no unique-index collision).
7. **PASS.** A second portal's subscribers, expiries and unsubscribes never reach the first portal's counts (and the reverse); an event whose subscriber row is gone (`subscriberId` null) counts nowhere.

Also tested, from the brief's wording: single flight (a second call while one is running is skipped with a log line, then the next one runs); a failing count writes **no partial row** and a retry succeeds; a failing run writes exactly one `[snapshot] <label> failed` line; a day that has not ended, or is not a real date, is refused; `listSnapshots` returns one portal, both ends inclusive, oldest first, day as `YYYY-MM-DD`.

## Agents run
None (no UI).

## Deviations / decisions the brief left open
1. **FROM is inclusive** (`day >= FROM`). The brief says "never before" and "the first exact row is the next night's", which only works if the deploy day itself is written at 00:05 the next night.
2. **Counts, no raw SQL and no `groupBy`.** `meta.source` is a JSON value, which `groupBy` cannot group by; the typed JSON-path filter does the three named sources and `other = total − three` (so `import`, a source we have not met, and no source are all "other"). I avoided raw SQL because a `Date` parameter in `$queryRaw` against a `timestamp` column compares through the session time zone, which is the trap on a laptop whose Postgres is not UTC. Seven small `count` queries per day, no loop over subscribers.
3. **An Event has no portal.** Gains and unsubscribes take the portal of the `Subscriber` the event points at. An event whose subscriber row was deleted (`subscriberId` set to null) cannot be attributed, so it is not counted.
4. **The cron snapshots `env.rss.portal` (`taxscan`)**, the portal every other job uses. The two-variable limit in the brief left no room for a portal setting; the functions take a `portal` argument, so a second portal is a one-line change later.
5. **No backup format bump.** The header stays `version: 2` (an existing test pins it). Nothing reads the version, the restore reads rows by `_table`, and the header's `tables` list names the new table, so v1 and v2 files restore as before. If you would rather bump it for the record, it is one number and that test.
6. **`takeSnapshot` refuses a day that has not ended** (a row for an unfinished day would mislead). Not in the brief; one line.
7. **The restore matches on (portal, day), not on `id`**, because a rebuilt database may already hold that day from the nightly job under another id.
8. **The first failing day stops a run** (one log line, rows already written stay complete, nothing partial), rather than trying the other days against a database that is probably down.
9. I exported `runSingleFlight`, `catchUp`, `catchUpDays`, `runNightly` and `addDays` so the tests could reach them; they are small, pure or injectable.

## Worth remembering
1. **`unsubscribed` is a subset of `lost`.** `/api/unsubscribe` sets the row to EXPIRED **and** logs UNSUBSCRIBED, so one reader who unsubscribes is in both. The Audience tab should show "expired by the push service" as `lost − unsubscribed`, or it double-counts. The fixture models this (lost 3 = 2 retired + 1 unsubscriber, unsubscribed 1).
2. **`lost` reads `Subscriber.updatedAt`**, which moves on ANY update. An EXPIRED row touched later by something else (a clean-up script) counts for that later day, and a reader who re-subscribes (EXPIRED → ACTIVE) stops counting as lost for a day already closed. Small, and the row is taken 5 minutes after the day ends; but a catch-up row for a day several days back is exposed to it.
3. **A late MANUAL re-run of a day would overwrite an exact `active` with null** (rule 2 applied literally: "re-running replaces"). Nothing automatic does this (the nightly run only ever takes yesterday, minutes after it ends; the catch-up never touches an existing row) and there is no endpoint or script to re-run a day. Worth keeping in mind if a "recompute" button is ever built for the Audience tab.
4. **Switch-on recipe** (from the brief): set `SUBSCRIBER_SNAPSHOT_FROM` = the deploy day (IST date), then `SUBSCRIBER_SNAPSHOT_ENABLED=true`, then redeploy for the variables to apply (the boot line should read `[snapshot] on (from …)`). The first exact row is written at the next 00:05 IST and covers the deploy day. The boot catch-up after the switch-on writes nothing (no completed day is on or after FROM).
5. **What I could not observe:** node-cron really firing at 00:05 IST. The tests prove the registration (`'5 0 * * *'`, `Asia/Kolkata`), and the nightly work with an injected clock, not a real 00:05. The first real confirmation is the `[snapshot] day=…` line after the first midnight in production.
6. **Cost.** I seeded 1.5M `Event` rows (production is about 1.8M) into my build DB: `takeSnapshot` took 154 ms cold and 17–22 ms warm. The seeds are deleted and the tables vacuumed.
7. **Gains can be recomputed from events later; `active` and `lost` cannot.** SUBSCRIBED / UNSUBSCRIBED events are never purged by the retention sweeper (it says so in its header), so the Audience tab's estimate for the days before this job can still count gains, but there is no way to know the `active` of a past day: that is exactly what this table starts recording.
8. `day` is a `DATE`: Prisma reads it back as a Date at UTC midnight. Use the `YYYY-MM-DD` strings `listSnapshots` returns rather than that Date.
9. The base includes `ci.yml`. For the planner's record: the two push-triggered CI runs on `develop` are green (run `47079822727` on `9a8f053`: 126 suites, 3,080 tests, about 2 min), so the final trigger works as committed (the one gap I listed in the `github-ci` report).

## Clean-up (planning session, after merge)
```sh
git worktree remove ../taxscan-push-worktrees/subscriber-daily-snapshot
dropdb taxscan_push_build_subscriber-daily-snapshot; dropdb taxscan_push_build_subscriber-daily-snapshot_shadow
git branch -D build/subscriber-daily-snapshot; git push origin --delete build/subscriber-daily-snapshot
```
