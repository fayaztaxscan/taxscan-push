/**
 * Daily subscriber snapshot (brief 2026-12-03-subscriber-daily-snapshot).
 *
 * WHY THIS EXISTS
 * A `Subscriber` row says what is true NOW. It cannot say how many people were subscribed at the end of last Tuesday: an
 * expired row keeps its `updatedAt` only until something else touches it, EXPIRED rows are left out of the off-platform
 * backup, and `Event` is bounded by the retention sweeper. So the exact history of the audience has to be written down
 * each day, while it is still true. Every day this job is not running is an estimate forever.
 *
 * WHAT IT WRITES
 * At 00:05 IST, ONE row per portal for the IST day that just ended (`SubscriberDailySnapshot`):
 *   - `active`          the portal's ACTIVE subscribers when the job runs. Exact only within 2 h after the day ends; later
 *                       (a catch-up, a restart) it is stored as null, never as a wrong number (log `active_late`).
 *   - `gained*`         SUBSCRIBED events whose createdAt is in that IST day, by meta.source: `recapture`, `soft-prompt`,
 *                       `pushsubscriptionchange` (a rotation), everything else or no source = other. A subscriber's portal is
 *                       the portal of the Subscriber row the event points at (an Event has no portal of its own).
 *   - `lost`            Subscriber rows with status EXPIRED whose updatedAt is in that IST day.
 *   - `unsubscribed`    UNSUBSCRIBED events that IST day. /api/unsubscribe ALSO expires the row, so this is a subset of `lost`.
 *
 * Re-running a day replaces its row (idempotent). The nightly run takes yesterday (always) and then fills any missing day
 * of the last 7 that is not before SUBSCRIBER_SNAPSHOT_FROM; a catch-up NEVER overwrites a row that exists. The same
 * catch-up runs 60 s after boot. One run at a time (single flight). A failure writes one safeErrorLog line and no partial
 * row: each day is ONE upsert, computed completely first.
 *
 * Counts only, never a loop over subscribers. Flag-gated (SUBSCRIBER_SNAPSHOT_ENABLED + SUBSCRIBER_SNAPSHOT_FROM, see
 * parseSubscriberSnapshotEnv in src/lib/env.ts). Nothing here touches the send path, `Subscriber` or `Event`.
 *
 * Known limits (also in the brief's REPORT): `lost` reads `updatedAt`, so an EXPIRED row touched again by anything else
 * (a clean-up script) moves to that later day, and a row that re-subscribes (back to ACTIVE) stops counting as lost for a
 * day that was already closed; both are small, and the row is taken minutes after the day ends.
 */

import { prisma } from '../lib/prisma';
import { env, type SubscriberSnapshotConfig } from '../lib/env';
import { safeErrorLog } from '../lib/httpErrors';
import { istDay, istDayBounds } from './whatsapp/queue';
import { scheduleCron, scheduleTimeout } from '../lib/lifecycle';

/** 00:05 IST, five minutes after the day ends (the cron runs in env.rss.tz). */
export const SNAPSHOT_CRON = '5 0 * * *';
/** `active` is exact only when the row is taken within this long after the IST day ended. */
export const ACTIVE_EXACT_WITHIN_MS = 2 * 60 * 60 * 1000;
/** How many completed days back the catch-up looks. */
export const CATCH_UP_DAYS = 7;
/** The boot catch-up waits, so it never competes with the rest of the start-up work. */
export const BOOT_CATCH_UP_DELAY_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

export type SnapshotRow = {
  portal: string;
  /** The IST calendar day, `YYYY-MM-DD`. */
  day: string;
  /** null = taken late, so not exact. */
  active: number | null;
  gainedRecapture: number;
  gainedSoftPrompt: number;
  gainedRotation: number;
  gainedOther: number;
  lost: number;
  unsubscribed: number;
  takenAt: Date;
};

/** `2026-12-02` + n days (n may be negative). Calendar arithmetic on the date string, so no zone can shift it. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function assertDay(day: string): void {
  if (!DAY_SHAPE.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00.000Z`)) || addDays(day, 0) !== day) {
    throw new Error(`snapshot day must be a real YYYY-MM-DD date, got "${day}"`);
  }
}

const asDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

function toRow(r: {
  portal: string;
  day: Date;
  active: number | null;
  gainedRecapture: number;
  gainedSoftPrompt: number;
  gainedRotation: number;
  gainedOther: number;
  lost: number;
  unsubscribed: number;
  takenAt: Date;
}): SnapshotRow {
  return {
    portal: r.portal,
    day: r.day.toISOString().slice(0, 10),
    active: r.active,
    gainedRecapture: r.gainedRecapture,
    gainedSoftPrompt: r.gainedSoftPrompt,
    gainedRotation: r.gainedRotation,
    gainedOther: r.gainedOther,
    lost: r.lost,
    unsubscribed: r.unsubscribed,
    takenAt: r.takenAt,
  };
}

/**
 * Computes the snapshot for one portal and one finished IST day and upserts it. Returns the stored row.
 * Throws for a day that is not a real date or has not ended yet (a row for an unfinished day would mislead).
 */
export async function takeSnapshot(portal: string, day: string, now: Date = new Date()): Promise<SnapshotRow> {
  assertDay(day);
  const { start, end } = istDayBounds(day);
  if (now.getTime() < end.getTime()) throw new Error(`snapshot day ${day} has not ended yet`);
  const startedAt = Date.now();
  const late = now.getTime() > end.getTime() + ACTIVE_EXACT_WITHIN_MS;

  const inDay = { gte: start, lt: end };
  // An Event has no portal: it belongs to the portal of the subscriber it points at. (An event whose subscriber row was
  // deleted has subscriberId null and cannot be attributed, so it is not counted.)
  const subscribed = { type: 'SUBSCRIBED' as const, createdAt: inDay, subscriber: { portal } };
  const bySource = (source: string) => prisma.event.count({ where: { ...subscribed, meta: { path: ['source'], equals: source } } });

  const [active, total, recapture, softPrompt, rotation, lost, unsubscribed] = await Promise.all([
    late ? Promise.resolve(null) : prisma.subscriber.count({ where: { portal, status: 'ACTIVE' } }),
    prisma.event.count({ where: subscribed }),
    bySource('recapture'),
    bySource('soft-prompt'),
    bySource('pushsubscriptionchange'),
    prisma.subscriber.count({ where: { portal, status: 'EXPIRED', updatedAt: inDay } }),
    prisma.event.count({ where: { type: 'UNSUBSCRIBED', createdAt: inDay, subscriber: { portal } } }),
  ]);
  // Every other source (`import`, a source we have not met) and a missing one.
  const other = total - recapture - softPrompt - rotation;

  const data = {
    active,
    gainedRecapture: recapture,
    gainedSoftPrompt: softPrompt,
    gainedRotation: rotation,
    gainedOther: other,
    lost,
    unsubscribed,
    takenAt: now,
  };
  const stored = await prisma.subscriberDailySnapshot.upsert({
    where: { portal_day: { portal, day: asDate(day) } },
    create: { portal, day: asDate(day), ...data },
    update: data,
  });

  if (late) {
    const hours = Math.round(((now.getTime() - end.getTime()) / (60 * 60 * 1000)) * 10) / 10;
    // eslint-disable-next-line no-console
    console.log(`[snapshot] active_late day=${day} taken ${hours} h after the day ended, active not recorded`);
  }
  // eslint-disable-next-line no-console
  console.log(
    `[snapshot] day=${day} active=${active ?? 'null'} gained=${recapture}/${softPrompt}/${rotation}/${other} lost=${lost} unsub=${unsubscribed} ms=${Date.now() - startedAt}`,
  );
  return toRow(stored);
}

/** The completed IST days a catch-up looks at, oldest first: the last 7 before today, none before `from`. */
export function catchUpDays(now: Date, from: string): string[] {
  const today = istDay(now);
  const days: string[] = [];
  for (let i = CATCH_UP_DAYS; i >= 1; i--) {
    const day = addDays(today, -i);
    if (day >= from) days.push(day);
  }
  return days;
}

/** Fills each missing day of the last 7 (never one before `from`, never one that already has a row). Returns the days written. */
export async function catchUp(portal: string, from: string, now: Date = new Date()): Promise<string[]> {
  const wanted = catchUpDays(now, from);
  if (wanted.length === 0) return [];
  const have = await prisma.subscriberDailySnapshot.findMany({
    where: { portal, day: { in: wanted.map(asDate) } },
    select: { day: true },
  });
  const haveDays = new Set(have.map((r) => r.day.toISOString().slice(0, 10)));
  const written: string[] = [];
  for (const day of wanted) {
    if (haveDays.has(day)) continue;
    await takeSnapshot(portal, day, now);
    written.push(day);
  }
  return written;
}

/** The nightly run: yesterday (always, unless it is before `from`), then the catch-up for any other missing day. */
export async function runNightly(portal: string, from: string, now: Date = new Date()): Promise<string[]> {
  const written: string[] = [];
  const yesterday = addDays(istDay(now), -1);
  if (yesterday >= from) {
    await takeSnapshot(portal, yesterday, now);
    written.push(yesterday);
  }
  written.push(...(await catchUp(portal, from, now)));
  return written;
}

/** Rows for `portal` from `from` to `to` (both `YYYY-MM-DD`, inclusive), oldest first. For the Audience tab. */
export async function listSnapshots(portal: string, from: string, to: string): Promise<SnapshotRow[]> {
  assertDay(from);
  assertDay(to);
  const rows = await prisma.subscriberDailySnapshot.findMany({
    where: { portal, day: { gte: asDate(from), lte: asDate(to) } },
    orderBy: { day: 'asc' },
  });
  return rows.map(toRow);
}

let running = false;

/** One run at a time: a boot catch-up that is still going when 00:05 comes, or the reverse, makes the second one skip. */
export async function runSingleFlight(label: string, work: () => Promise<string[]>): Promise<void> {
  if (running) {
    // eslint-disable-next-line no-console
    console.log(`[snapshot] ${label} skipped: a previous run is still going`);
    return;
  }
  running = true;
  try {
    await work();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[snapshot] ${label} failed`, safeErrorLog(err, { stack: true }));
  } finally {
    running = false;
  }
}

export type SnapshotHandle = { stop: () => void };

/**
 * Registers the 00:05 IST cron and the 60 s boot catch-up. Off (flag unset, or SUBSCRIBER_SNAPSHOT_FROM missing or not a
 * date): registers nothing, writes nothing, and says so in one boot line. Returns null when off.
 */
export function startSubscriberSnapshot(opts: {
  config?: SubscriberSnapshotConfig;
  portal?: string;
  now?: () => Date;
  bootDelayMs?: number;
} = {}): SnapshotHandle | null {
  const config = opts.config ?? env.subscriberSnapshot;
  if (!config.enabled || !config.from) {
    // eslint-disable-next-line no-console
    console.log(`[snapshot] off: ${config.off ?? 'not configured'}`);
    return null;
  }
  const from = config.from;
  const portal = opts.portal ?? env.rss.portal;
  const now = opts.now ?? (() => new Date());

  const task = scheduleCron(SNAPSHOT_CRON, () => runSingleFlight('nightly', () => runNightly(portal, from, now())), {
    timezone: env.rss.tz,
  });
  const boot = scheduleTimeout(() => runSingleFlight('boot catch-up', () => catchUp(portal, from, now())), opts.bootDelayMs ?? BOOT_CATCH_UP_DELAY_MS);
  boot.unref();
  // eslint-disable-next-line no-console
  console.log(`[snapshot] on (from ${from}, portal ${portal}, nightly 00:05 IST, catch-up of the last ${CATCH_UP_DAYS} days)`);
  return {
    stop: () => {
      task.stop();
      clearTimeout(boot);
    },
  };
}
