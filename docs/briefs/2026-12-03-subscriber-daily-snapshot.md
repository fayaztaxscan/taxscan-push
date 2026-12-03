# Brief: daily subscriber snapshot (exact history for the Audience tab)

- **Date / name:** 2026-12-03-subscriber-daily-snapshot  →  branch `build/subscriber-daily-snapshot`, base `origin/develop`
- **Standing rules:** `docs/briefs/BUILD-SESSION.md` (read first)

## Goal
Every night at 00:05 IST one row is written for the IST day that just ended: active subscribers at the end of that day,
subscriptions gained that day by source, and subscriptions lost that day. The coming Reports → Audience tab
(`docs/design/2026-12-03-audience-and-today.md` §7) reads exact figures from this table from go-live on, and estimates only
before it.

## Why (owner's words)
> 3 Dec 2026, "Yes to all" to the design question: "Start the daily snapshot ahead of the screens? Yes — every day it
> isn't running stays an estimate forever."

## Scope
**In:**
1. Model `SubscriberDailySnapshot` (additive migration): `day` (date, IST calendar day, unique per portal), `portal`,
   `active` (Int: `Subscriber` ACTIVE count for the portal when the job runs), `gainedRecapture`, `gainedSoftPrompt`,
   `gainedRotation` (source `pushsubscriptionchange`), `gainedOther` (any other or missing source) (Int, from
   `SUBSCRIBED` events whose `createdAt` falls in that IST day), `lost` (Int: `Subscriber` rows with status EXPIRED and
   `updatedAt` in that IST day), `unsubscribed` (Int: `UNSUBSCRIBED` events that day), `takenAt` (DateTime),
   `createdAt`.
2. `src/services/subscriberSnapshot.ts`: `takeSnapshot(portal, day, now)` computes and **upserts** the row (re-running
   the same day replaces it, so it is idempotent). `active` is only exact when taken within 2 h after the day ends: if
   `now` is later than `day end + 2 h`, write the row with `active` = null (make the column nullable) and log
   `active_late`. Gains and losses are always computed.
3. Cron at **00:05 IST** (node-cron, `env.rss.tz`, same pattern as the other jobs) for the previous IST day. Single-flight
   lock. One log line per run:
   `[snapshot] day=YYYY-MM-DD active=N gained=r/s/p/o lost=N unsub=N ms=N`. On failure, one `safeErrorLog` line and no
   partial row.
4. Catch-up: at boot (after a 60 s delay) and in each nightly run, fill any missing day of the last 7 that is after
   `SUBSCRIBER_SNAPSHOT_FROM`. Days after the first are filled with `active` = null under rule 2.
5. Flag **`SUBSCRIBER_SNAPSHOT_ENABLED`** (default off) and `SUBSCRIBER_SNAPSHOT_FROM` (ISO date; days before it are
   never written). One boot line: on (from date) / off.
6. **Backup:** add `SubscriberDailySnapshot` to `BACKUP_TABLES` (`src/services/backup.ts`), because the exact history
   can't be rebuilt. Keep v1 and v2 backup files restorable. If adding a table needs a format bump, do the smallest
   compatible change and say so; restore must accept files without the table. Update `docs/BACKUPS.md`.
7. Read helper `listSnapshots(portal, from, to)` for the coming Audience brief (no endpoint yet).

**Out (do not build):**
- No screen and no endpoint (the Audience tab brief comes later).
- No change to `Subscriber`, `Event`, event retention or `/api/metrics`.
- No backfill of past days. The Audience tab estimates those from events.

## Acceptance tests
Each one must PASS in the REPORT.
1. A fixture day with known subscribes (3 sources plus one with no source), 2 expiries and 1 unsubscribe produces the
   exact counts, and boundaries are IST: an event at 23:59 IST counts to that day, one at 00:00 IST to the next.
2. Running twice for the same day leaves one row with the latest values.
3. Taken more than 2 h after the day ended gives `active` = null and the other counts are filled.
4. Catch-up fills missing days in the last 7 and never writes a day before `SUBSCRIBER_SNAPSHOT_FROM`.
5. Flag off: no cron registered and no rows written; boot line says off.
6. Backup includes the table; a v2 file without it still restores (existing backup tests plus one new).
7. Another portal's subscribers never count.

## Files
- `prisma/schema.prisma` + migration `…_subscriber_daily_snapshot`.
- `src/services/subscriberSnapshot.ts` (new), boot wiring where the other crons start, `src/lib/env.ts` (2 vars).
- `src/services/backup.ts`, `docs/BACKUPS.md`.
- Tests: `src/__tests__/subscriberSnapshot.test.ts` (new), plus the backup test files.

## Constraints
- Flag: `SUBSCRIBER_SNAPSHOT_ENABLED` default off; `SUBSCRIBER_SNAPSHOT_FROM` required to switch on.
- Migrations: additive only.
- Full suite: **yes**, because it touches the schema, config/env and the backup.
- Docs that ship with it: `docs/BACKUPS.md`. No guide change (nothing visible yet).
- Must not: query per subscriber in a loop (use counts and groupBy), or touch the send path.

## Context the builder needs
- DB times are UTC with no zone. IST day bounds = `istDayBounds()` pattern (`src/services/whatsapp/queue.ts`), or the
  shared IST helper if one exists.
- `SUBSCRIBED` events carry `meta.source`. Expiry sets `status: 'EXPIRED'` in `src/lib/push.ts` (404/410), and
  `updatedAt` moves then.
- Switch-on after deploy: `SUBSCRIBER_SNAPSHOT_FROM` = the deploy day, then the flag. The first exact row is the next night's.
